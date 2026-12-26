/** The app's files behind each item: what it uses, and a hash of each file. */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, sep } from "node:path";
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
import { readComponentsConfig, resolveProjectPaths } from "../core/paths";
import {
  createProjectImports,
  type FileExports,
  fileExports,
  findImportedFile,
  loadTs,
  type ModuleSpecifier,
  type ProjectImports,
  storyComponentImport,
  toPosixPath,
} from "../core/stories";
import { runCommand, sha256 } from "../core/transaction";
import { hashSource } from "./approval-file";
import type { ReviewItem } from "./items";

export interface ItemSources {
  /** As in `ApprovalFile.files`. */
  files: Record<string, string>;
  /** Ids of the nearest other items whose files this one imports. */
  uses: string[];
}

export type SourceItem = Pick<ReviewItem, "id" | "kind" | "file">;

export interface SourceReader {
  /** By item id. Unchanged files come from a cache. */
  read: (items: readonly SourceItem[]) => Promise<Record<string, ItemSources>>;
}

const STORY_SUFFIX = /\.stories\.[cm]?[jt]sx?$/;
/** How long a first read may keep the server from other requests. */
const MAX_TURN_MS = 25;

/** One file as it was at `stamp`. */
interface SourceFile {
  stamp: string;
  hash: string;
  imports: ModuleSpecifier[];
  exports: FileExports;
  /** For a story, the import of the component that its meta names. */
  component: { specifier: string; name: string | null } | null;
}

/** What the imports of one file lead to. */
interface Reached {
  files: string[];
  /**
   * How each name goes through an index file: the name there, the name in the
   * next file, and that file.
   */
  links: [index: string, line: string][];
}

/** Settings that decide where an import leads. */
interface Settings {
  stamp: string;
  imports: ProjectImports;
  /** Files behind imports such as "#lib/date". */
  packageImports: Map<string, string>;
  /** Whether Git ignores a file. */
  ignored: Map<string, boolean>;
}

/**
 * Follows imports from each item's story through the app. It stops at packages,
 * at files outside the app, at files that Git ignores, and at `.storybook`,
 * whose preview file belongs to no component. The preview loads the theme for
 * every item, so each one also gets `paths.theme` and what that file imports.
 */
export function createSourceReader({
  appDir,
  config,
}: {
  appDir: string;
  config: DesignKitConfig;
}): SourceReader {
  const paths = resolveProjectPaths(appDir, config);
  const root = paths.appDir + sep;
  const storybook = join(paths.appDir, ".storybook") + sep;
  const theme = paths.theme;
  const cache = new Map<string, SourceFile>();
  let settings: Settings | null = null;
  let last: {
    state: string;
    result: Record<string, ItemSources>;
  } | null = null;

  /**
   * The path of a file in the hash of an index file. A draft gets the path that
   * `promote` will give it, so that the promotion ends no approval. `promote`
   * refuses a draft when there is a component at that path. Then both files
   * keep their own paths, because an item can use both.
   */
  function pathInHash(file: string): string {
    const isDraft = file.startsWith(paths.draft + sep);
    const target = join(paths.ui, relative(paths.draft, file));
    return toPosixPath(
      relative(paths.appDir, isDraft && !existsSync(target) ? target : file),
    );
  }

  function readSettings(): Settings {
    const stamp = readdirSync(paths.appDir)
      .filter((name) =>
        /^(tsconfig.*\.json|components\.json|package\.json|\.gitignore)$/.test(
          name,
        ),
      )
      .map((name) => `${name} ${stampOf(join(paths.appDir, name))}`)
      .join("\n");
    if (settings?.stamp !== stamp) {
      const components = readComponentsConfig(paths.appDir);
      settings = {
        stamp,
        imports: createProjectImports(
          paths,
          components.ok ? components.config : { aliases: {}, resolved: NONE },
        ),
        packageImports: new Map(),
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
    const isScript = SCRIPT_FILE.test(file);
    const text =
      isScript || MDX_FILE.test(file) || STYLE_FILE.test(file)
        ? content.toString("utf8")
        : null;
    const source: SourceFile = {
      stamp,
      hash: hashSource(content),
      imports:
        text === null
          ? []
          : fileSpecifiers(text, file).filter(({ isSearched }) => !isSearched),
      exports:
        text !== null && isScript
          ? fileExports(text, file)
          : { names: new Set(), reExports: [], isIndex: false },
      component:
        text !== null && STORY_SUFFIX.test(file)
          ? storyComponentImport(text, file)
          : null,
    };
    cache.set(file, source);
    return source;
  }

  /** Each file is read once, so every item sees the same version of it. */
  function openFiles({ imports, packageImports, ignored }: Settings) {
    const sources = new Map<string, SourceFile | null>();
    const targets = new Map<string, string | null>();

    function load(file: string): SourceFile | null {
      let source = sources.get(file);
      if (source === undefined) {
        source = readSource(file);
        sources.set(file, source);
      }
      return source;
    }

    /** The app's file behind an import, or null for anything else. */
    function resolve(specifier: string, from: string): string | null {
      const path = withoutQuery(specifier);
      const target =
        imports.resolve(path, dirname(from)) ??
        besideStyle(path, from) ??
        findRootFile(path);
      const isStyle = STYLE_FILE.test(from);
      const key = `${isStyle ? "css" : ""} ${target ?? path}`;
      let file = targets.get(key);
      if (file === undefined) {
        file = target
          ? findImportedFile(target, isStyle ? STYLE_SUFFIXES : undefined)
          : path.startsWith("#")
            ? resolvePackageImport(path)
            : null;
        targets.set(key, file);
      }
      return file !== null && isFollowed(file) ? file : null;
    }

    /** In Vite, "/src/a.ts" starts at the app folder, and "/a.png" at `public`. */
    function findRootFile(path: string): string | null {
      if (!path.startsWith("/")) return null;
      const inApp = join(paths.appDir, path);
      return findImportedFile(inApp)
        ? inApp
        : join(paths.appDir, "public", path);
    }

    /** Package imports are slow to resolve, so they stay while the file exists. */
    function resolvePackageImport(specifier: string): string | null {
      const known = packageImports.get(specifier);
      if (known !== undefined && stampOf(known) !== null) return known;
      const file = findPackageImport(specifier, paths.packageFile);
      if (file !== null) packageImports.set(specifier, file);
      return file;
    }

    function isFollowed(file: string): boolean {
      return (
        file.startsWith(root) &&
        !file.startsWith(storybook) &&
        !file.includes(`${sep}node_modules${sep}`) &&
        ignored.get(file) !== true
      );
    }
    return { load, resolve, isFollowed };
  }

  /**
   * Loads every file that the items reach, and asks Git about the new ones.
   * Returns a text that stays the same while no file and no import target
   * changes.
   */
  async function loadAll(
    current: Settings,
    entries: readonly string[],
  ): Promise<string> {
    const { load, resolve } = openFiles(current);
    const found = new Set(entries);
    const state = [current.stamp];
    let turn = performance.now();
    for (const file of found) {
      const source = load(file);
      state.push(file, source?.stamp ?? "");
      for (const { text } of source?.imports ?? []) {
        const target = resolve(text, file);
        if (target) found.add(target);
        state.push(target ?? "", target ? pathInHash(target) : "");
      }
      if (performance.now() - turn > MAX_TURN_MS) {
        await nextTurn();
        turn = performance.now();
      }
    }
    const asked = [...found].filter(
      (file) => file.startsWith(root) && !current.ignored.has(file),
    );
    if (asked.length > 0) {
      const ignored = await findIgnored(paths.appDir, asked);
      for (const file of asked) current.ignored.set(file, ignored.has(file));
    }
    return state.join("\n");
  }

  return {
    async read(items) {
      const current = readSettings();
      const entries = items.map(({ file }) => join(paths.appDir, file));
      const state = [
        ...items.map(({ id, kind, file }) => `${id} ${kind} ${file}`),
        await loadAll(current, [...entries, theme]),
      ].join("\n");
      if (last?.state === state) return last.result;

      const { load, resolve, isFollowed } = openFiles(current);
      const owners = findOwners();
      const targets = new Map<string, Reached>();

      function findOwners() {
        const byFile = new Map<string, Set<string>>();
        const byStem = new Map<string, Set<string>>();
        const add = (map: typeof byFile, key: string, id: string) =>
          map.set(key, (map.get(key) ?? new Set()).add(id));
        const claims: { id: string; story: string }[] = [];
        items.forEach(({ id, kind }, index) => {
          const story = entries[index]!;
          add(byFile, story, id);
          if (kind === "docs") return;
          add(byStem, story.replace(STORY_SUFFIX, ""), id);
          claims.push({ id, story });
        });

        /** `card.css` belongs to the story `card.stories.tsx` beside it. */
        const neighbors = (file: string): Set<string> | undefined => {
          const parts = basename(file).split(".");
          for (let count = parts.length - 1; count > 0; count -= 1) {
            const stem = join(dirname(file), parts.slice(0, count).join("."));
            const ids = byStem.get(stem);
            if (ids) return ids;
          }
          return undefined;
        };
        const ownersOf = (file: string) => byFile.get(file) ?? neighbors(file);
        // A story may be in another folder than its component. The story beside
        // the component wins over it.
        const claimed = claims.flatMap(({ id, story }) => {
          const component = load(story)?.component;
          const target = component && resolve(component.specifier, story);
          if (!target) return [];
          const names = component.name === null ? undefined : [component.name];
          return behind(target, names, ownersOf)
            .files.filter((file) => !ownersOf(file))
            .map((file) => ({ id, file }));
        });
        for (const { id, file } of claimed) add(byFile, file, id);
        return ownersOf;
      }

      /**
       * The files that hold `names` of a module. An index file leads to the
       * files that it exports from, so an import of one component from it does
       * not reach the others.
       */
      function behind(
        start: string,
        names: readonly string[] | undefined,
        ownersOf: (file: string) => Set<string> | undefined,
      ): Reached {
        const files = new Set<string>();
        const links: Reached["links"] = [];
        const seen = new Set<string>();
        const visit = (file: string, wanted?: readonly string[]) => {
          const { isIndex = false, reExports = [] } = load(file)?.exports ?? {};
          if (!isIndex || ownersOf(file)) {
            files.add(file);
            return;
          }
          for (const name of wanted ?? [null]) {
            const key = `${file}\n${name ?? ""}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const found = name === null ? reExports : holdersOf(name);
            // A name that is gone needs a line too.
            if (found.length === 0) links.push([file, `${name}`]);
            for (const { specifier, name: exported, source } of found) {
              const target = resolve(specifier, file);
              // `export *` passes the name on.
              const next = exported === null ? name : source;
              const query = specifier.slice(withoutQuery(specifier).length);
              links.push([
                file,
                `${name ?? exported} ${next} ${target ? pathInHash(target) + query : specifier}`,
              ]);
              if (target) visit(target, next === null ? undefined : [next]);
            }
          }

          function holdersOf(name: string) {
            const named = reExports.find((entry) => entry.name === name);
            if (named) return [named];
            const stars = reExports.filter((entry) => entry.name === null);
            const holders = stars.filter(({ specifier }) => {
              const target = resolve(specifier, file);
              return target !== null && hasExport(target, name);
            });
            return holders.length > 0 ? holders : stars;
          }
        };
        visit(start, names);
        return { files: [...files], links };
      }

      function hasExport(
        file: string,
        name: string,
        seen = new Set<string>(),
      ): boolean {
        if (seen.has(file)) return false;
        seen.add(file);
        const source = load(file);
        if (!source) return false;
        if (source.exports.names.has(name)) return true;
        return source.exports.reExports.some((entry) => {
          if (entry.name !== null) return false;
          const target = resolve(entry.specifier, file);
          return target !== null && hasExport(target, name, seen);
        });
      }

      const importsOf = (file: string): Reached => {
        let found = targets.get(file);
        if (!found) {
          const each = (load(file)?.imports ?? []).flatMap(
            ({ text, names }) => {
              const target = resolve(text, file);
              return target ? [behind(target, names, owners)] : [];
            },
          );
          found = {
            files: [...new Set(each.flatMap(({ files }) => files))],
            links: each.flatMap(({ links }) => links),
          };
          targets.set(file, found);
        }
        return found;
      };

      /** Every file that the start files lead to. */
      const reach = (...starts: string[]): Set<string> => {
        const reached = new Set(starts);
        // A set also visits what the loop adds.
        for (const file of reached) {
          for (const target of importsOf(file).files) reached.add(target);
        }
        return reached;
      };
      const themeFiles = isFollowed(theme) ? reach(theme) : [];

      const result = Object.fromEntries(
        items.map(({ id }, index): [string, ItemSources] => {
          const entry = entries[index]!;
          const reached = reach(entry);
          for (const file of themeFiles) reached.add(file);

          const uses = new Set<string>();
          const own = new Set([entry]);
          for (const file of own) {
            for (const target of importsOf(file).files) {
              const ids = owners(target);
              if (!ids || ids.has(id)) own.add(target);
              else for (const other of ids) uses.add(other);
            }
          }
          return [id, { files: hashes(reached), uses: [...uses].sort() }];
        }),
      );
      last = { state, result };
      return result;

      function hashes(files: Iterable<string>): Record<string, string> {
        const found = new Map<string, string>();
        const lines = new Map<string, Set<string>>();
        for (const file of files) {
          const source = load(file);
          if (source && file.startsWith(root)) found.set(file, source.hash);
          for (const [index, line] of importsOf(file).links) {
            const known = lines.get(index);
            if (known) known.add(line);
            else lines.set(index, new Set([line]));
          }
        }
        for (const [index, used] of lines)
          found.set(index, sha256([...used].sort().join("\n")));
        return Object.fromEntries(
          [...found]
            .map(
              ([file, hash]) =>
                [toPosixPath(file.slice(root.length)), hash] as const,
            )
            .sort(([a], [b]) => (a < b ? -1 : 1)),
        );
      }
    },
  };
}

const NONE = { ui: null, components: null, hooks: null, utils: null } as const;

/**
 * Changes with every write. The time of a change is part of it, because a copy
 * can keep the size and the modification time. Null when there is no file.
 */
function stampOf(file: string): string | null {
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat?.isFile() ? `${stat.mtimeMs} ${stat.ctimeMs} ${stat.size}` : null;
}

/** Resolves an import such as "#lib/date" through `imports` in package.json. */
function findPackageImport(
  specifier: string,
  packageFile: string,
): string | null {
  const ts = loadTs();
  const found = ts.resolveModuleName(
    specifier,
    packageFile,
    {
      allowJs: true,
      jsx: ts.JsxEmit.Preserve,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      resolveJsonModule: true,
    },
    ts.sys,
  ).resolvedModule?.resolvedFileName;
  if (found) return join(found);
  try {
    // TypeScript finds no style sheets and no images.
    return createRequire(packageFile).resolve(specifier);
  } catch {
    return null;
  }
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
