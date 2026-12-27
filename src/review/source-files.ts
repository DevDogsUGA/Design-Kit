/** Reads the files that the items can depend on, and finds what they import. */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import {
  dirname,
  join,
  relative,
  resolve as resolvePath,
  sep,
} from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { DesignKitConfig } from "../core/config";
import {
  besideStyle,
  fileSpecifiers,
  MDX_FILE,
  SCRIPT_FILE,
  STYLE_FILE,
  STYLE_SUFFIXES,
  withoutQuery,
} from "../core/imports";
import {
  readComponentsConfig,
  type ResolvedProjectPaths,
  resolveProjectPaths,
} from "../core/paths";
import {
  createProjectImports,
  type FileExports,
  fileExports,
  findImportedFile,
  type ModuleSpecifier,
  type ProjectImports,
  storyComponentImport,
  toPosixPath,
} from "../core/stories";
import { runCommand } from "../core/transaction";
import { createPageNames, listAppFiles, type PageNames } from "./app-files";
import { hashSource } from "./approval-file";
import { type CodeNames, codeNames, plainNames } from "./code-names";
import { isPlainPackage } from "./package-names";
import { createPackageFinder } from "./packages";
import {
  findRepository,
  isPackageFile,
  type MissingFile,
  type Repository,
} from "./repository";
import { stampOf } from "./stamp";
import { namesIn, type TagNames, tagsIn } from "./theme-names";

export const STORY_SUFFIX = /\.stories\.[cm]?[jt]sx?$/;
/** How long a first read may keep the server from other requests. */
const MAX_TURN_MS = 25;

/** One file as it was at `stamp`. */
export interface SourceFile {
  stamp: string;
  hash: string;
  imports: ModuleSpecifier[];
  exports: FileExports;
  /** For a story, the import of the component that its meta names. */
  component: { specifier: string; name: string | null } | null;
  /**
   * Every name in the file, for the theme. The paths of its imports are left
   * out, because a promotion changes them.
   */
  names: ReadonlySet<string>;
  /** The names that can do something when the file runs. */
  inCode: CodeNames;
  tags: TagNames;
  /** True when it imports files that only a run of the code can tell. */
  hasOpenImports: boolean;
  /** For a style sheet. */
  css: string | null;
}

/** What an import leads to. */
export type Target =
  /**
   * A file of the app, or of another package in the repository. `manifest` is
   * the package.json that chose it, through `imports` or `exports`.
   */
  | { kind: "file"; file: string; manifest?: string }
  /** The repository has the package, and the package does not have the file. */
  | { kind: "missing"; missing: MissingFile }
  /** A package in node_modules. */
  | { kind: "package" }
  /** A file of the app that Git ignores. An approval does not cover it. */
  | { kind: "ignored"; file: string }
  /**
   * Nothing that an approval covers. `isUnread` is true for code that can name
   * something of the theme, such as a file that is not there.
   */
  | { kind: "none"; isUnread: boolean };

export interface OpenFiles {
  load: (file: string) => SourceFile | null;
  resolve: (specifier: string, from: string) => Target;
  /** False for a file of the app that an approval does not cover. */
  isFollowed: (file: string) => boolean;
}

export interface SourceFiles {
  paths: ResolvedProjectPaths;
  /**
   * Loads what the entries, the theme and `.storybook` lead to, and asks Git
   * about new files. `state` stays the same while no file and no import target
   * changes.
   */
  open: (
    entries: readonly string[],
    /** Also lists the app's other source files, when there is a theme. */
    options?: { withPages: boolean },
  ) => Promise<{
    state: string;
    files: OpenFiles;
    storybook: string[];
    pages: OtherFiles;
  }>;
  /** The path of a file in the hash of another file. */
  pathInHash: (file: string) => string;
  /** The path of a file in an approval. */
  keyOf: (file: string) => string;
}

/** The app's source files, as `listAppFiles` finds them, without those that Git ignores. */
export interface OtherFiles {
  scripts: readonly string[];
  docs: readonly string[];
  isNamedIn: PageNames["isNamedIn"];
  isOnPageIn: PageNames["isOnPageIn"];
}

/** Settings that decide where an import leads. */
interface Settings {
  stamp: string;
  repository: Repository | null;
  imports: ProjectImports;
  /** Whether Git ignores a file of the app. */
  ignored: Map<string, boolean>;
}

const NO_TARGET: Target = { kind: "none", isUnread: false };
const UNREAD: Target = { kind: "none", isUnread: true };
const NODE_MODULES = `${sep}node_modules${sep}`;

export function createSourceFiles(
  {
    appDir,
    config,
  }: {
    appDir: string;
    config: DesignKitConfig;
  },
  finder = createPackageFinder(),
): SourceFiles {
  // The path of a package is a real path, so the path of the app is one too.
  const paths = resolveProjectPaths(realpathSync.native(appDir), config);
  const root = paths.appDir + sep;
  const storybookFolder = join(paths.appDir, ".storybook");
  const cache = new Map<string, SourceFile>();
  const pageNames = createPageNames();
  let settings: Settings | null = null;

  const isInApp = (file: string) =>
    file.startsWith(root) && !file.includes(NODE_MODULES);

  const isInStorybook = (file: string) =>
    file.startsWith(storybookFolder + sep);

  const keyOf = (file: string) => toPosixPath(relative(paths.appDir, file));

  /**
   * A draft gets the path that `promote` will give it, so that the promotion
   * ends no approval. `promote` refuses a draft when there is a component at
   * that path. Then both files keep their own paths, because an item can use
   * both.
   */
  function pathInHash(file: string): string {
    const isDraft = file.startsWith(paths.draft + sep);
    const target = join(paths.ui, relative(paths.draft, file));
    return keyOf(isDraft && !existsSync(target) ? target : file);
  }

  function readSettings(): Settings {
    const repository = findRepository(paths.appDir);
    const stamp = [
      repository?.root,
      ...readdirSync(paths.appDir)
        .filter((name) =>
          /^(tsconfig.*\.json|components\.json|package\.json|\.gitignore)$/.test(
            name,
          ),
        )
        .map((name) => `${name} ${stampOf(join(paths.appDir, name))}`),
    ].join("\n");
    if (settings?.stamp !== stamp) {
      const components = readComponentsConfig(paths.appDir);
      settings = {
        stamp,
        repository,
        imports: createProjectImports(
          paths,
          components.ok ? components.config : { aliases: {}, resolved: NONE },
        ),
        ignored: new Map(),
      };
    }
    return settings;
  }

  function readSource(file: string): SourceFile | null {
    const stamp = stampOf(file);
    if (stamp === null) return null;
    const known = cache.get(file);
    if (known?.stamp === stamp) return known;
    let content: Buffer;
    try {
      content = readFileSync(file);
    } catch {
      // The file went away after the check above.
      return null;
    }
    const source = {
      stamp,
      hash: hashSource(content),
      ...parse(content, file),
    };
    cache.set(file, source);
    return source;
  }

  /** Each file is read once, so every item sees the same version of it. */
  function openFiles({ repository, imports, ignored }: Settings): OpenFiles {
    const sources = new Map<string, SourceFile | null>();
    const found = new Map<string, string | null>();
    const outside = new Map<string, Target>();

    function load(file: string): SourceFile | null {
      let source = sources.get(file);
      if (source === undefined) {
        source = readSource(file);
        sources.set(file, source);
      }
      return source;
    }

    function resolve(specifier: string, from: string): Target {
      const path = withoutQuery(specifier);
      const isStyle = STYLE_FILE.test(from);
      // Vite looks in package.json first. An alias in tsconfig.json with the same
      // name can be there for the types.
      const mapped = path.startsWith("#")
        ? finder.findImport(path, from, isStyle)
        : null;
      if (mapped) return resolveMapped(mapped, isStyle);
      const wanted = findWanted(path, from);
      const file = wanted && findFile(wanted, isStyle);
      if (file !== null) return follow(file);
      if (/^[./#]/.test(path))
        return wanted === null ? UNREAD : describeMissing(wanted);
      return resolveInPackage(path, from, isStyle, wanted);
    }

    /**
     * An import through `imports` in package.json. TypeScript would answer with
     * the types of a compiled file, and Vite loads the file itself.
     */
    function resolveMapped(
      { target, from }: { target: string; from: string },
      isStyle: boolean,
    ): Target {
      if (!/^\.{1,2}\//.test(target))
        return chosenBy(from, resolveInPackage(target, from, isStyle, null));
      const wanted = join(dirname(from), target);
      const file = findFile(wanted, isStyle);
      return file === null
        ? describeMissing(wanted)
        : chosenBy(from, follow(file));
    }

    function chosenBy(manifest: string, target: Target): Target {
      return target.kind === "file" && isFollowed(manifest)
        ? { ...target, manifest }
        : target;
    }

    function resolveInPackage(
      path: string,
      from: string,
      isStyle: boolean,
      wanted: string | null,
    ): Target {
      const entry = finder.find(path, from, isStyle);
      if (!entry) {
        if (wanted) return describeMissing(wanted);
        return isBuiltin(path) || isPlainPackage(path) ? NO_TARGET : UNREAD;
      }
      const manifest = join(entry.folder, "package.json");
      const target = entry.target && findFile(entry.target, isStyle);
      if (target) return chosenBy(manifest, follow(target));
      const isSource =
        repository !== null && isPackageFile(manifest, repository);
      if (!isSource)
        return isInApp(entry.folder + sep) ? UNREAD : { kind: "package" };
      return entry.isType
        ? NO_TARGET
        : {
            kind: "missing",
            missing: {
              file: entry.target
                ? toPosixPath(relative(repository.root, entry.target))
                : path,
              package: entry.name,
            },
          };
    }

    /** The path behind an import, which may still lack its extension. */
    function findWanted(path: string, from: string): string | null {
      // An alias or a path from the root is about the app's own files.
      if (!isInApp(from))
        return /^\.{1,2}(\/|$)/.test(path)
          ? resolvePath(dirname(from), path)
          : besideStyle(path, from);
      return (
        imports.resolve(path, dirname(from)) ??
        besideStyle(path, from) ??
        findRootFile(path)
      );
    }

    /** In Vite, "/src/a.ts" starts at the app folder, and "/a.png" at `public`. */
    function findRootFile(path: string): string | null {
      if (!path.startsWith("/")) return null;
      const inApp = join(paths.appDir, path);
      return findFile(inApp, false)
        ? inApp
        : join(paths.appDir, "public", path);
    }

    function findFile(path: string, isStyle: boolean): string | null {
      const key = `${isStyle ? "css" : ""} ${path}`;
      let file = found.get(key);
      if (file === undefined) {
        file = findImportedFile(path, isStyle ? STYLE_SUFFIXES : undefined);
        found.set(key, file);
      }
      return file;
    }

    function follow(file: string): Target {
      if (isInApp(file)) {
        if (isFollowed(file)) return { kind: "file", file };
        // `.storybook` counts for every item anyway.
        return isInStorybook(file) ? NO_TARGET : { kind: "ignored", file };
      }
      let target = outside.get(file);
      if (!target) {
        // A package of the repository is a link in node_modules.
        const real = realpathSync.native(file);
        if (isInApp(real)) return follow(real);
        target =
          repository && isPackageFile(real, repository)
            ? { kind: "file", file: real }
            : real.includes(NODE_MODULES)
              ? { kind: "package" }
              : UNREAD;
        outside.set(file, target);
      }
      return target;
    }

    /** For a path to a file that is not there. */
    function describeMissing(wanted: string): Target {
      // A path to types leads to nothing in Vite, and nothing is missing.
      if (existsSync(`${wanted}.d.ts`)) return NO_TARGET;
      if (!repository || !isPackageFile(wanted, repository)) return UNREAD;
      const owner = finder.packageOf(wanted);
      return owner
        ? {
            kind: "missing",
            missing: {
              file: toPosixPath(relative(repository.root, wanted)),
              package: owner.name,
            },
          }
        : UNREAD;
    }

    function isFollowed(file: string): boolean {
      if (!isInApp(file))
        return repository !== null && isPackageFile(file, repository);
      return !isInStorybook(file) && ignored.get(file) !== true;
    }
    return { load, resolve, isFollowed };
  }

  /** Git answers once about each file, also when it is new. */
  async function askGit(
    { ignored }: Settings,
    files: Iterable<string>,
  ): Promise<void> {
    const asked = [...files].filter(
      (file) => isInApp(file) && !ignored.has(file),
    );
    if (asked.length === 0) return;
    const found = await findIgnored(paths.appDir, asked);
    for (const file of asked) ignored.set(file, found.has(file));
  }

  async function listPages(
    current: Settings,
  ): Promise<Pick<OtherFiles, "scripts" | "docs">> {
    const { ignored } = current;
    const { all, scripts, docs } = listAppFiles(
      paths.appDir,
      (folder) => ignored.get(folder) === true,
    );
    await askGit(current, all);
    const isKept = (file: string) => ignored.get(file) === false;
    return { scripts: scripts.filter(isKept), docs: docs.filter(isKept) };
  }

  return {
    paths,
    pathInHash,
    keyOf,
    async open(entries, { withPages } = { withPages: false }) {
      finder.refresh();
      const current = readSettings();
      const storybook = listStorybookFiles(storybookFolder);
      const files = openFiles(current);
      const { scripts, docs } =
        withPages && existsSync(paths.theme)
          ? await listPages(current)
          : { scripts: [], docs: [] };
      const found = new Set([...entries, paths.theme, ...storybook, ...docs]);
      const state = [current.stamp, String(finder.version())];
      let turn = performance.now();
      const rest = async () => {
        if (performance.now() - turn <= MAX_TURN_MS) return;
        await nextTurn();
        turn = performance.now();
      };
      for (const file of scripts) {
        state.push(file, pageNames.stampOf(file) ?? "");
        await rest();
      }
      for (const file of found) {
        const source = files.load(file);
        state.push(file, source?.stamp ?? "");
        for (const { text, isSearched } of source?.imports ?? []) {
          const target = files.resolve(text, file);
          switch (target.kind) {
            case "file":
              if (!isSearched) found.add(target.file);
              state.push(target.file, pathInHash(target.file));
              break;
            case "missing":
              state.push(target.missing.file, target.missing.package);
              break;
            case "ignored":
              state.push(target.file, files.load(target.file)?.stamp ?? "");
              break;
            case "package":
            case "none":
              state.push(target.kind);
              break;
            default: {
              const _exhaustive: never = target;
              return _exhaustive;
            }
          }
        }
        await rest();
      }
      await askGit(current, found);
      return {
        state: state.join("\n"),
        files,
        storybook,
        pages: { scripts, docs, ...pageNames },
      };
    },
  };
}

const NONE = { ui: null, components: null, hooks: null, utils: null } as const;
/** `import.meta.glob()`, `require.context()` and an `import()` of a variable. */
const OPEN_IMPORT =
  /\bimport\.meta\.glob|\brequire\.context\b|\b(?:import|require)\s*\(\s*(?!["'`][^"'`$]*["'`]\s*[,)])/;
const NO_NAMES: ReadonlySet<string> = new Set();

function parse(
  content: Buffer,
  file: string,
): Omit<SourceFile, "stamp" | "hash"> {
  // An image or a font names nothing.
  const text = content.includes(0) ? null : content.toString("utf8");
  const isScript = SCRIPT_FILE.test(file);
  const isStyle = STYLE_FILE.test(file);
  const imports =
    text !== null && (isScript || isStyle || MDX_FILE.test(file))
      ? fileSpecifiers(text, file)
      : [];
  const names =
    text === null
      ? NO_NAMES
      : namesIn(replaceSpecifiers(text, imports, () => ""));
  return {
    imports,
    exports:
      text !== null && isScript
        ? fileExports(text, file)
        : { names: new Set(), reExports: [], isIndex: false },
    component:
      text !== null && STORY_SUFFIX.test(file)
        ? storyComponentImport(text, file)
        : null,
    names,
    inCode:
      text !== null && isScript ? codeNames(text, file) : plainNames(names),
    tags: tagsIn(text ?? ""),
    hasOpenImports: text !== null && isScript && OPEN_IMPORT.test(text),
    css: isStyle ? text : null,
  };
}

export function replaceSpecifiers(
  text: string,
  specifiers: readonly ModuleSpecifier[],
  replace: (specifier: ModuleSpecifier) => string,
): string {
  let end = 0;
  const parts: string[] = [];
  for (const specifier of [...specifiers].sort((a, b) => a.start - b.start)) {
    parts.push(text.slice(end, specifier.start), replace(specifier));
    end = specifier.end;
  }
  return parts.join("") + text.slice(end);
}

/** Its decorators and its setup can apply to every story. */
function listStorybookFiles(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter((name) => /\.([cm]?[jt]sx?|mdx|css|json|html)$/.test(name))
    .sort()
    .map((name) => join(folder, name));
}

/** Outside a repository, Git ignores nothing. */
async function findIgnored(
  appDir: string,
  files: readonly string[],
): Promise<Set<string>> {
  const names = files.map((file) => toPosixPath(file.slice(appDir.length + 1)));
  const { stdout } = await runCommand(
    "git",
    ["check-ignore", "-z", "--stdin"],
    { cwd: appDir, input: names.join("\0") },
  );
  return new Set(
    stdout
      .split("\0")
      .filter(Boolean)
      .map((name) => join(appDir, name)),
  );
}
