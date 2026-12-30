/** Reads the files that the items can depend on, and finds what they import. */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import {
  basename,
  dirname,
  extname,
  join,
  relative,
  resolve as resolvePath,
  sep,
} from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { readComponentFile } from "../core/component-files";
import { listNames, pickComponent } from "../core/find-component";
import { CONFIG_FILE_NAME, type DesignKitConfig } from "../core/config";
import {
  besideStyle,
  COMPONENT_FILE,
  CSS_FILE,
  fileSpecifiers,
  findLoadedFile,
  type Loader,
  loaderOf,
  loadersOf,
  MDX_FILE,
  SCRIPT_FILE,
  SHEET_FILE,
  withoutQuery,
  withoutTilde,
} from "../core/imports";
import {
  CN_TABLES,
  chooseAliasTarget,
  createAliasFinder,
  readComponentsConfig,
  type ResolvedProjectPaths,
  resolveProjectPaths,
  withoutScriptExtension,
} from "../core/paths";
import {
  createProjectImports,
  type FileExports,
  fileExports,
  hasDecorators,
  type ModuleSpecifier,
  type ProjectImports,
  storyComponentImport,
  toPosixPath,
} from "../core/stories";
import { splitPackageSpecifier } from "../core/theme-files";
import { runCommand, sha256 } from "../core/transaction";
import { hashSource } from "./approval-file";
import { type CommitFiles, isInside, readCommitFiles } from "./commit-files";
import { APPROVALS_FOLDER } from "./contract";
import { isPlainPackage } from "./package-names";
import {
  findPackageSources,
  type PackageSource,
  type PackageSources,
} from "./package-sources";
import { createPackageFinder, type FoundPackage } from "./packages";
import {
  findRepository,
  isPackageFile,
  type MissingFile,
  type Repository,
} from "./repository";
import { stampOf } from "./stamp";
import { readsTags, withSameStatus } from "./status-tag";
import { findTagReceivers } from "./tag-receivers";
import { namesIn } from "./theme-names";
import { createTypeSettings } from "./type-imports";
import { isRecord } from "./values";

export const STORY_SUFFIX = /\.stories\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/;
/** How long a first read may keep the server from other requests. */
const MAX_TURN_MS = 25;

/** One file as it was at `stamp`. */
export interface SourceFile {
  stamp: string;
  hash: string;
  /**
   * From `OpenFiles.load`, `isType` is set here and in `exports` for everything
   * that a build of the app leaves out. `inlineTypes` is then set only for an
   * import that the settings of the app keep, so its file runs.
   */
  imports: ModuleSpecifier[];
  exports: FileExports;
  hasDecorators: boolean;
  /** For a story, the import of the component that its meta names. */
  component: { specifier: string; name: string | null } | null;
  /**
   * Every name in the file, for the theme. The paths of its imports are left
   * out, because a promotion changes them.
   */
  names: ReadonlySet<string>;
  /** For a style sheet. */
  css: string | null;
  /** Problems found while reading the file itself, such as an unknown block language. */
  problems?: readonly Problem[];
  /** Only in a commit. True when code in the file takes `tags` from an object. */
  readsTags?: boolean;
  /**
   * Only in a commit, for a story and a script in `.storybook`. The imports that
   * can get the tags from Storybook, or null when the file can show them itself.
   */
  tagReceivers?: readonly string[] | null;
  /**
   * Only in a commit, for a story with a status tag that it does not read. Its
   * hash with one fixed status tag.
   */
  sameStatus?: string;
}

/** What an import leads to. */
export type Target =
  /**
   * A file of the app, or of another package in the repository. `manifest` is
   * the package.json that chose it, through `imports` or `exports`. `builtAs` is
   * the built file that the import asks for, when `file` is its source. Two built
   * files can have the same source.
   */
  | { kind: "file"; file: string; manifest?: string; builtAs?: string }
  /** The repository has the package, and the package does not have the file. */
  | { kind: "missing"; missing: MissingFile }
  /** A package in node_modules. */
  | { kind: "package"; problem?: Problem; chosen?: Choice }
  /**
   * Only in a commit. It does not have the file, so a build of the package
   * writes it. `files` and `quiet` are everything that the commit has of the
   * package, or what `review.packageSources` names for the file. The files in
   * `quiet` count, and what they import does not.
   */
  | {
      kind: "built";
      package: string;
      files: string[];
      quiet: string[];
      problems: Problem[];
      chosen?: Choice;
    }
  /** Without a commit, only for an import in Sass or Less that leads nowhere. */
  | { kind: "unknown"; problem: Problem; chosen?: Choice }
  /** Nothing that an approval covers. */
  | { kind: "none"; chosen?: Choice };

/**
 * Only in a commit. The settings file that says what an alias stands for, and
 * what it says. The importing file stays the same when the settings change.
 */
export interface Choice {
  by: string;
  /** A package, or a path from the folder of `by`. */
  path: string;
}

/** Why the files of an item do not say everything about it. */
export interface Problem {
  /** Without a full stop. */
  text: string;
  /**
   * True when the commit can change something that no hash shows. With false,
   * only a package in node_modules can be another one.
   */
  isHidden: boolean;
}

/** Details of one import needed to pick its loader and resolution rules. */
export type ImportInfo = Pick<
  ModuleSpecifier,
  "loader" | "rule" | "isUnclear" | "isOptional" | "isUrl" | "isWorker"
>;

/** `about` is the file that the note names, when it is about only one. */
export type OnNote = (note: string, about?: string) => void;

/** Everything that the repository has of one package. */
export type BuiltTarget = Extract<Target, { kind: "built" }>;

export interface OpenFiles {
  /** The files beside a story that can be its component. */
  componentFiles: (story: string) => readonly string[];
  /**
   * For a file whose imports nobody can read: every file of its package, and of
   * the packages that this one needs from the repository. Empty for other files.
   */
  packagesBehind: (file: string) => BuiltTarget[];
  load: (file: string) => SourceFile | null;
  /**
   * The same files with every import of a type as an import of its code. An
   * import that only runs its file still does.
   */
  withTypes: () => OpenFiles;
  /** True when a build writes types that the file imports into its code. */
  writesTypes: (file: string) => boolean;
  /**
   * `isType` is true for an import that a build leaves out. A second target is
   * what a build loads, when a package.json has another one for it. Both count,
   * because the studio shows one and a built Storybook the other. Without a
   * commit, only a file of the app that its own `imports` name is a second
   * target. A package often names its source for the dev server and its built file
   * for a build, and a review must not wait for that file.
   */
  resolveAll: (
    specifier: string,
    from: string,
    isType?: boolean,
    info?: ImportInfo,
  ) => Target[];
  /** False for a file of the app that an approval does not cover. */
  isFollowed: (file: string) => boolean;
  /** Where a path of the config leads, such as `paths.theme`. */
  resolvePath: (path: string) => Target;
}

export interface SourceFiles {
  paths: ResolvedProjectPaths;
  /**
   * Loads what the entries, the theme and `.storybook` lead to, and asks Git
   * about new files. `state` stays the same while no file and no import target
   * changes. `differs` is true when an approval from 0.5.0 can have other files
   * or hashes: a build leaves an import out, or keeps one without its names.
   */
  open: (entries: readonly string[]) => Promise<{
    state: string;
    files: OpenFiles;
    storybook: string[];
    differs: boolean;
  }>;
  /** The path of a file in the hash of another file. */
  pathInHash: (file: string) => string;
  /** The path of a file in an approval. */
  keyOf: (file: string) => string;
}

/** Settings that decide where an import leads. */
interface Settings {
  stamp: string;
  repository: Repository | null;
  imports: ProjectImports;
  /** Whether Git ignores a file of the app. */
  ignored: Map<string, boolean>;
}

const NO_TARGET: Target = { kind: "none" };
const NODE_MODULES = `${sep}node_modules${sep}`;
/** Files that Node or Storybook loads for the path of a folder. */
const FOLDER_ENTRIES = [
  "package.json",
  ...["index", "preset", "preview"].flatMap((name) =>
    ["js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx"].map(
      (ending) => `${name}.${ending}`,
    ),
  ),
];
/** What a path in `review.packageSources` can leave out. */
const SOURCE_ENDINGS = ".ts .tsx .mts .cts .js .jsx .mjs .cjs .json .mdx".split(
  " ",
);
/** Everything else is an alias or a module that a Vite plugin makes. */
const PACKAGE_NAME = /^(@[a-z\d][\w.-]*\/)?[a-z\d][\w.-]*$/i;
/** Tests, Markdown and the settings of tools that write nothing into a build. */
const QUIET_FILE =
  /(^|\/)(eslint|prettier|stylelint|vitest|jest|playwright|knip|commitlint|lint-staged)\.config\.[cm]?[jt]s$|\.(test|spec)\.[cm]?[jt]sx?$|\.md$/;

/**
 * A build of a package does not read these. When a file that counts names one of
 * them, as in `import text from "../README.md?raw"`, it counts too.
 */
const UNUSED_FILE =
  /(^|\/)(readme|changelog|contributing|licen[cs]e)(\.(md|txt))?$|\.(test|spec)\.[cm]?[jt]sx?$/i;

/**
 * A font or an image as text. It names nothing, and by chance it has the short
 * words of many classes. A name of that length has none of the two signs, and a
 * path has others too.
 */
const EMBEDDED_FILE =
  /(?<![\w-])(?=[A-Za-z\d]*[+/])[A-Za-z\d+/]{200,}={0,2}(?![\w-])/g;

/**
 * Files of `.storybook` that no preview loads, unless another one imports them:
 * Storybook's record of its own commands, and the page around the previews. A
 * toolbar there can change a story, and only in that page. No review shows it.
 */
const NO_PREVIEW_FILE = /\.lock$|^manager(-head|-body)?\.\w+$/;

/** The types whose imports Design-Kit finds. */
const HAS_READER = [
  SCRIPT_FILE,
  COMPONENT_FILE,
  MDX_FILE,
  CSS_FILE,
  SHEET_FILE,
];

/** Images, fonts, sound and video. */
const MEDIA_FILE =
  /\.(?:png|apng|jpe?g|jfif|gif|svg|webp|avifs?|ico|cur|bmp|tiff?|heic|psd|jxl|hdr|ktx2|woff2?|tt[fc]|otf|eot|mp[34]|webm|mov|wav|ogg|opus|m4a|aac|flac|vtt|pdf)$/i;
const DATA_FILE =
  /\.(?:json|jsonc|json5|jsonl|csv|tsv|txt|map|snap|lock|log|bak|orig|zip|gz)$/i;
/**
 * The types that cannot import anything. The list only avoids needless reviews.
 * For a type that is missing here, more files count, and that costs one review
 * too many. It never holds a pull request for ever, and it lets no change pass.
 */
const HAS_NO_IMPORTS = [MEDIA_FILE, DATA_FILE];

/** Assets that can name other files, such as the textures of a model. */
const LINKING_ASSET = /\.(?:glb|gltf|wasm|bin)$/i;
/** Vite builds these for `?url` too, and then it follows their imports. */
const BUILT_SHEET = /\.(?:css|less|sass|scss|styl|stylus|pcss|postcss|sss)$/i;

/**
 * True when an import takes only the bytes or the address of a file. Then nothing
 * behind the file counts. A build follows the imports of a worker, and those of a
 * style sheet with `?url`. `tests/unit/vite-files.test.ts` compares this with
 * Vite.
 */
export function readsOnlyBytes(
  file: string,
  specifier: string,
  {
    isUrl,
    isWorker,
    rule,
  }: Pick<ImportInfo, "isUrl" | "isWorker" | "rule"> = {},
): boolean {
  if (isWorker) return false;
  if (isUrl || rule === "asset") return true;
  const query = specifier.slice(withoutQuery(specifier).length);
  const params = query.startsWith("?")
    ? (query.slice(1).split("#")[0]?.split("&") ?? [])
    : [];
  if (params.some((part) => /^(?:worker|sharedworker)(?:=|$)/.test(part)))
    return false;
  if (params.includes("url")) return !BUILT_SHEET.test(file);
  if (params.includes("raw")) return true;
  const isAsset = MEDIA_FILE.test(file) || LINKING_ASSET.test(file);
  return isAsset && (params.includes("inline") || params.includes("no-inline"));
}

/** True for a file that can have imports, and that nobody can read here. */
export const needsPackageFiles = (file: string): boolean =>
  ![...HAS_READER, ...HAS_NO_IMPORTS].some((type) => type.test(file));

/** Approvals and designs in the folder of an app, which is the first group. */
const REVIEW_FILE =
  /^(.*\/)?(?:design-approvals\/[^/]+\.json|design-review\.json)$/;
/** The studio writes these too. A commit counts them, so it can hide nothing. */
const STUDIO_FILE = /^(.*?\/)?(?:\.design-kit\/.+|design-kit\.json)$/;
/** A path inside a quoted string, or a relative path without quotes. */
const SOURCE_PATH =
  /"([^"\r\n]+)"|'([^'\r\n]+)'|`([^`\r\n]+)`|(?:^|[\s(<])((?:\.{1,2}[/\\])+[^\s)>;,]+)/gm;
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

export function createSourceFiles(
  {
    appDir,
    config,
    commit,
    packageSources = {},
    onNote = () => {},
  }: {
    appDir: string;
    config: DesignKitConfig;
    /** Reads only the files of this commit. */
    commit?: CommitFiles;
    /** Only with `commit`, and never from a commit that nobody trusts. */
    packageSources?: PackageSources;
    /** Gets a whole sentence for each source that is not there. */
    onNote?: OnNote;
  },
  finder = createPackageFinder(commit),
): SourceFiles {
  // The path of a package is a real path, so the path of the app is one too.
  const paths = resolveProjectPaths(realpathSync.native(appDir), config);
  const root = paths.appDir + sep;
  const storybookFolder = join(paths.appDir, ".storybook");
  const cache = new Map<string, SourceFile>();
  let settings: Settings | null = null;
  const foldersInCommit = new Map<string, BuiltTarget>();
  const announced = new Set<string>();

  const isInApp = (file: string) =>
    file.startsWith(root) && !file.includes(NODE_MODULES);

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
    const exists = commit?.isFile ?? existsSync;
    return keyOf(isDraft && !exists(target) ? target : file);
  }

  function readSettings(): Settings {
    const repository = commit
      ? {
          root: commit.root,
          app: paths.appDir,
          place: commit.nameOf(paths.appDir),
        }
      : findRepository(paths.appDir);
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
      const components = readComponentsConfig(paths.appDir, commit);
      settings = {
        stamp,
        repository,
        imports: createProjectImports(
          paths,
          components.ok ? components.config : { aliases: {}, resolved: NONE },
          commit,
        ),
        ignored: new Map(),
      };
    }
    return settings;
  }

  /** An approval covers nothing in `.storybook`, so this is only for a commit. */
  const isBesidePreviews = (file: string): boolean =>
    commit !== undefined &&
    isInside(storybookFolder, file) &&
    NO_PREVIEW_FILE.test(file.slice(storybookFolder.length + 1));

  function readSource(file: string): SourceFile | null {
    if (commit) {
      if (!commit.isSource(file) || !commit.isFile(file)) return null;
      // Only the files of a built package have links. Git's id stands for one.
      const id = commit.idOf(file);
      if (id !== null)
        return { stamp: id, hash: sha256(id), ...parse(NO_CONTENT, file) };
    }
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
    const place = commit ? commit.nameOf(file) : keyOf(file);
    const parsed = parse(content, file, commit !== undefined, place);
    const source = {
      stamp,
      hash: hashSource(content),
      ...parsed,
      ...(commit &&
        parseTags(
          content,
          file,
          isInside(storybookFolder, file),
          parsed.imports,
        )),
    };
    cache.set(file, source);
    return source;
  }

  /** Each file is read once, so every item sees the same version of it. */
  function openFiles({
    repository,
    imports,
    ignored,
  }: Settings): OpenFiles & { prepareFallback: () => Promise<void> } {
    let inventory = commit;
    let triedInventory = commit !== undefined;
    const fallbackByFile = new Map<string, BuiltTarget[]>();
    const leadingOut = new Map<string, boolean>();
    const withoutReviewFiles = new Map<string, BuiltTarget>();
    let workspace: Map<string, string[]> | undefined;
    const manifests = new Map<string, Record<string, unknown>>();
    const neighbors = new Map<string, readonly string[]>();
    const fallbackFolders = commit
      ? foldersInCommit
      : new Map<string, BuiltTarget>();

    const sources = new Map<string, SourceFile | null>();
    const found = new Map<string, string | null>();
    const outside = new Map<string, Target>();
    const built = new Map<string, Target>();
    /** Packages with a note about a built file without an entry. */
    const withoutEntry = new Set<string>();
    const aliases = new Map<string, (alias: string) => string[]>();
    const approvals = join(paths.appDir, APPROVALS_FOLDER);
    const settingsFor = createTypeSettings(
      repository?.root ?? paths.appDir,
      commit,
    );

    const isStorybookMain = (file: string) =>
      dirname(file) === storybookFolder &&
      /^main\.[cm]?[jt]sx?$/.test(basename(file));

    /**
     * True for `new URL("../src", import.meta.url)`. In the config of Storybook
     * it is the target of an alias or a public folder, and no file that a build
     * still has to write. A folder with an entry is an addon, unless it is the
     * one around the config.
     */
    const isOnlyFolder = (commit: CommitFiles, text: string, from: string) => {
      const path = resolvePath(dirname(from), text);
      return (
        commit.isFolder(path) &&
        (isInside(path, from) ||
          !FOLDER_ENTRIES.some((name) => commit.isFile(join(path, name))))
      );
    };

    function load(file: string): SourceFile | null {
      let source = sources.get(file);
      if (source === undefined) {
        source = readSource(file);
        if (source && commit && isStorybookMain(file)) {
          const imports = source.imports.filter(
            ({ text, isUrl }) => !isUrl || !isOnlyFolder(commit, text, file),
          );
          source = { ...source, imports };
        }
        // The settings can change without the file, so they are not in its cache.
        // Compilers for Vue, Svelte and Astro treat inline `type` imports in
        // braces differently, so those always count.
        source &&= markTypes(
          source,
          () => COMPONENT_FILE.test(file) || settingsFor(file).keepsInline,
        );
        sources.set(file, source);
      }
      return source;
    }

    function withTypes(): OpenFiles {
      const known = new Map<string, SourceFile | null>();
      return {
        ...opened,
        load(file) {
          let source = known.get(file);
          if (source === undefined) {
            source = load(file);
            source &&= unmarkTypes(source);
            known.set(file, source);
          }
          return source;
        },
      };
    }

    function resolveAll(
      specifier: string,
      from: string,
      isType = false,
      info?: ImportInfo,
    ): Target[] {
      const sheet = SHEET_FILE.test(from) ? sheetImport(specifier, from) : null;
      const primary: Loader = info?.loader ?? loaderOf(from);
      const meta: SheetMeta | undefined =
        sheet ??
        (info &&
        (info.loader !== undefined ||
          info.rule !== undefined ||
          info.isUnclear ||
          info.isOptional)
          ? {
              isUnclear: info.isUnclear === true,
              isOptional: info.isOptional === true,
              isGuess: info.rule === "guess",
            }
          : undefined);
      if (!meta) return resolveModes(specifier, from, isType);
      if (!isSheetLoader(primary) && meta.isGuess) {
        return resolveModes(specifier, from, isType, primary, meta).filter(
          (target) =>
            target.kind === "file" ||
            (target.kind === "unknown" && target.problem.isHidden) ||
            (target.kind === "package" && target.chosen !== undefined),
        );
      }
      const loaders =
        sheet?.loaders ??
        (isSheetLoader(primary) ? loadersOf(from, info) : [primary]);
      const others = isSheetLoader(primary)
        ? findOthers(specifier, from, loaders, primary, meta)
        : [];
      const isOnlyThere =
        others.length > 0 &&
        resolveAny(specifier, from, false, primary, meta) === null;
      const all = isOnlyThere
        ? []
        : resolveModes(specifier, from, isType, primary, meta);
      appendUnique(all, others);
      // A guess with nothing behind it is no path. A hidden file is something.
      return meta.isGuess
        ? all.filter(({ kind }) => kind !== "missing" && kind !== "built")
        : all;
    }

    /** What Vite loads, for the studio and for a build. */
    function resolveModes(
      specifier: string,
      from: string,
      isType: boolean,
      loader = loaderOf(from),
      meta?: SheetMeta,
    ): Target[] {
      const target = resolve(specifier, from, isType, false, loader, meta);
      // Only a package.json has another answer for a build.
      if (/^[./]/.test(specifier)) return [target];
      if (!commit && !(specifier.startsWith("#") && isInApp(from)))
        return [target];
      const inBuild = resolve(specifier, from, isType, true, loader, meta);
      const counts =
        !isSameTarget(target, inBuild) &&
        (commit !== undefined ||
          (inBuild.kind === "file" && isInApp(inBuild.file)));
      const alias = commit
        ? findBuiltAlias(commit, specifier, from, loader)
        : [];
      return counts ? [target, inBuild, ...alias] : [target, ...alias];
    }

    /**
     * An alias in tsconfig.json with the name of an installed package can lead to
     * a built file, which the commit lacks. The import then counts the files of
     * the package, and this adds where the alias leads. When that is another file
     * of the same package, the whole package counts. An alias to another place can
     * be there only for the types, so nothing behind it counts. An alias can have
     * several places, and a build takes the first one that it has written.
     */
    function findBuiltAlias(
      commit: CommitFiles,
      specifier: string,
      from: string,
      loader = loaderOf(from),
    ): Target[] {
      const path = withoutQuery(specifier);
      if (loader !== "script" || /^[#/]/.test(path)) return [];
      const folder = findSettingsFolder(commit, from);
      const listed = findAliases(commit, folder)(path);
      const single = listed.length > 0 ? null : findWanted(path, from, loader);
      const all = (single === null ? listed : [single]).map((file) => {
        // A path through node_modules leads to the package's folder in the commit.
        const [, installed, rest] =
          /^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)([\\/].*)$/.exec(
            file,
          ) ?? [];
        return installed ? commit.locate(installed) + rest : file;
      });
      const first = all.findIndex((file) => findFile(file, loader) !== null);
      const missing = (first < 0 ? all : all.slice(0, first)).filter(
        // Vite loads no types.
        (file) => commit.isSource(file) && !/\.d\.[cm]?ts$/.test(file),
      );
      const entry = missing.length > 0 && finder.find(path, from, loader);
      if (!entry) return [];
      // Only the same path is surely the same file: `index` can be `index.mjs`.
      // The import counts what `entry` gives only when the commit has no place.
      const isOther =
        commit.isSource(entry.folder) &&
        missing.some(
          (file) =>
            isInside(entry.folder, file) &&
            (first >= 0 || file !== entry.target),
        );
      const chosen = missing
        .map((file) => `./${toPosixPath(relative(folder, file))}`)
        .join(" ");
      const target = isOther ? everythingIn(entry) : NO_TARGET;
      return [withChoice(join(folder, "tsconfig.json"), chosen, target)];
    }

    /**
     * What someone else than Vite loads for an import in Sass. A link in a commit
     * can hide such a file, and then the item is unknown.
     */
    const findOthers = (
      specifier: string,
      from: string,
      loaders: readonly Loader[],
      primary = loaderOf(from),
      meta?: SheetMeta,
    ): Target[] =>
      loaders.flatMap((loader): Target[] => {
        if (loader === primary) return [];
        if (resolveAny(specifier, from, false, loader, meta) === null)
          return [];
        const target = resolve(specifier, from, false, false, loader, meta);
        if (target.kind === "file")
          return [{ kind: "file", file: target.file }];
        return target.kind === "unknown" ? [target] : [];
      });

    function resolve(
      specifier: string,
      from: string,
      isType = false,
      isProduction = false,
      loader = loaderOf(from),
      meta?: SheetMeta,
    ): Target {
      const target = resolveAny(specifier, from, isProduction, loader, meta);
      if (target === null) return describeNowhere(specifier, from, meta);
      if (!commit) return target;
      // A build leaves the import of a type out, so its version is no problem.
      if (isType && target.kind !== "file") return NO_TARGET;
      if (target.kind !== "unknown" || !target.problem.isHidden) return target;
      return hidden(
        `${target.problem.text}, and ${commit.nameOf(from)} imports it`,
      );
    }

    /** Null for an import in Sass or Less that leads nowhere. */
    function resolveAny(
      specifier: string,
      from: string,
      isProduction: boolean,
      loader = loaderOf(from),
      meta?: SheetMeta,
    ): Target | null {
      if ((meta ?? sheetImport(specifier, from))?.isUnclear) return null;
      const path = withoutQuery(specifier);
      // Vite looks in package.json first. An alias in tsconfig.json with the same
      // name can be there for the types.
      const mapped = path.startsWith("#")
        ? finder.findImport(path, from, loader, isProduction)
        : null;
      if (mapped) return resolveMapped(mapped, loader, isProduction);
      const wanted = findWanted(path, from, loader);
      const file = wanted && findFile(wanted, loader);
      if (wanted !== null && file !== null) {
        const target = followPath(wanted, file, from, loader);
        if (!commit || target.kind !== "package" || /^[./]/.test(path))
          return target;
        const folder = findSettingsFolder(commit, from);
        const place = placeInCommit(commit, wanted);
        const chosen = `./${toPosixPath(relative(folder, place))}`;
        return withChoice(join(folder, "tsconfig.json"), chosen, target);
      }
      if (isSheetLoader(loader))
        return resolveFromSheet(path, from, loader, isProduction, wanted);
      if (/^[./#]/.test(path)) {
        if (wanted !== null) return describeMissing(wanted);
        // In a style sheet, `url(#x)` is an element of the page.
        return commit && loader === "script" ? builtBeside(from) : NO_TARGET;
      }
      const entry = finder.find(path, from, loader, isProduction);
      return resolveInPackage(entry, path, from, loader, wanted);
    }

    /**
     * What the reader of Sass and Less says about a path. The same path can stand
     * in an `@use` and in a `url()`.
     */
    function sheetImport(specifier: string, from: string) {
      if (!SHEET_FILE.test(from)) return null;
      const all = (load(from)?.imports ?? []).filter(
        ({ text }) => text === specifier,
      );
      if (all.length === 0) return null;
      return {
        isUnclear: all.some((entry) => entry.isUnclear),
        isOptional: all.every((entry) => entry.isOptional),
        isGuess: all.every(({ rule }) => rule === "guess"),
        loaders: all.flatMap((entry) => loadersOf(from, entry)),
      };
    }

    /**
     * An import in Sass or Less that is no file of the app. Null when it leads
     * nowhere. A package without a style sheet there is no answer, because
     * `@use "colors"` can mean a file, through `loadPaths` in the Vite config.
     */
    function resolveFromSheet(
      path: string,
      from: string,
      loader: Loader,
      isProduction: boolean,
      wanted: string | null,
    ): Target | null {
      if (wanted !== null && !isInApp(wanted)) {
        const target = describeMissing(wanted);
        if (target.kind !== "none") return target;
      }
      if (/^[./#]/.test(path)) return null;
      const specifier = withoutTilde(path, loader);
      const { name, subpath } = splitPackageSpecifier(specifier) ?? {};
      if (name === undefined || subpath === undefined) return null;
      const entry = finder.find(specifier, from, loader, isProduction);
      if (!entry && !finder.versions?.isAsked(name, from)) return null;
      const manifest = entry && join(entry.folder, "package.json");
      const isSource =
        entry &&
        (commit?.isSource(entry.folder) ??
          (repository !== null && isPackageFile(manifest!, repository)));
      const hasSheet = [entry?.target, entry && join(entry.folder, subpath)]
        .map((at) => at && findLoadedFile(at, loader, commit?.isFile))
        .some((file) => file && loaderOf(file) !== "script");
      return entry && !isSource && !hasSheet
        ? null
        : resolveInPackage(entry, specifier, from, loader, null);
    }

    /** Nobody may approve an item by accident while a file of it is unknown. */
    function describeNowhere(
      specifier: string,
      from: string,
      meta?: SheetMeta,
    ): Target {
      const { isUnclear, isOptional } =
        meta ?? sheetImport(specifier, from) ?? {};
      if (isOptional && !isUnclear) return NO_TARGET;
      const place = commit ? commit.nameOf(from) : keyOf(from);
      return hidden(
        isUnclear
          ? `${place} imports ${quote(specifier)}, and Design-Kit cannot tell which file that is. Write the whole path as one text, without a variable`
          : `${place} imports ${quote(specifier)}, and Design-Kit finds no file for it. Write the path from ${place}, such as "../styles/colors", or use an alias from tsconfig.json. Design-Kit does not read loadPaths, includePaths, paths or aliases in the Vite config`,
      );
    }

    /**
     * An import through `imports` in package.json. TypeScript would answer with
     * the types of a compiled file, and Vite loads the file itself.
     */
    function resolveMapped(
      { target, from }: { target: string; from: string },
      loader: Loader,
      isProduction: boolean,
    ): Target {
      if (!/^\.{1,2}\//.test(target)) {
        const entry = finder.find(target, from, loader, isProduction);
        const found = resolveInPackage(entry, target, from, loader, null);
        return withChoice(from, target, found);
      }
      const wanted = join(dirname(from), target);
      const file = findFile(wanted, loader);
      const found =
        file === null
          ? describeMissing(wanted)
          : followPath(wanted, file, from, loader);
      return withChoice(from, target, found);
    }

    function withChoice(by: string, path: string, target: Target): Target {
      if (target.kind === "file") return chosenBy(by, target);
      return commit && target.kind !== "missing"
        ? { ...target, chosen: { by, path } }
        : target;
    }

    function chosenBy(manifest: string, target: Target): Target {
      return target.kind === "file" && isFollowed(manifest)
        ? { ...target, manifest }
        : target;
    }

    /**
     * `file` is what `wanted` leads to. For a commit, `wanted` can be a path into
     * node_modules, in an import or behind an alias. Then what holds for the
     * package holds here too, also when the package is a link to a folder of the
     * repository.
     */
    function followPath(
      wanted: string,
      file: string,
      from: string,
      loader: Loader,
    ): Target {
      const target = follow(file);
      if (!commit) return target;
      const place = placeInCommit(commit, wanted);
      // A path can lead through the packages of a package.
      const steps = [
        ...place.matchAll(
          /[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/gi,
        ),
      ].map(({ index, 1: entry = "" }) => ({
        name: toPosixPath(entry),
        owner: join(place.slice(0, index), "package.json"),
      }));
      const { name } = steps.at(-1) ?? { name: "" };
      for (const step of steps) {
        if (commit.hasOwnCopy(step.name, step.owner)) return ownCopy(step.name);
        const isLink = target.kind === "file" || step.name !== name;
        const reason = isLink && describeLink(step.name, step.owner);
        if (reason) return hidden(reason);
      }
      return target.kind === "package"
        ? describeInstalled(name, from, loader)
        : target;
    }

    /** The same path in every checkout. The reader finds the package from it. */
    const placeInCommit = ({ root, installed }: CommitFiles, path: string) =>
      isInside(installed, path) ? join(root, relative(installed, path)) : path;

    /**
     * Why an install of the pull request can take a package of the repository
     * from another folder than the link in the trusted checkout names.
     */
    function describeLink(name: string, from: string): string | null {
      const folders = finder.versions?.foldersOf(name, from, true) ?? [];
      return folders.length > 1
        ? severalFolders(folders, name)
        : (finder.versions?.problemOf(name, from, true) ?? null);
    }

    const severalFolders = (folders: readonly string[], name: string) =>
      `${folders.length} folders have a package with the name ${name}`;

    const ownCopy = (name: string) =>
      hidden(`The commit has its own copy of ${name} in node_modules`);

    function describeInstalled(
      name: string,
      from: string,
      loader: Loader,
    ): Target {
      if (commit!.hasOwnCopy(name, from)) return ownCopy(name);
      const isPlain = isPlainPackage(name, loader);
      const folders = isPlain ? null : finder.versions?.foldersOf(name, from);
      if (folders)
        return hidden(
          folders.length > 1
            ? severalFolders(folders, name)
            : `No folder of the pull request has a package with the name ${name}`,
        );
      const text = isPlain ? null : finder.versions?.problemOf(name, from);
      return {
        kind: "package",
        ...(text && { problem: { text, isHidden: false } }),
      };
    }

    /** `entry` is null when the package is not installed. */
    function resolveInPackage(
      entry: FoundPackage | null,
      path: string,
      from: string,
      loader: Loader,
      wanted: string | null,
    ): Target {
      if (commit)
        return resolveInCommit(commit, entry, path, from, loader, wanted);
      if (!entry) return wanted ? describeMissing(wanted) : NO_TARGET;
      const manifest = join(entry.folder, "package.json");
      const target = entry.target && findFile(entry.target, loader);
      if (target) return chosenBy(manifest, follow(target));
      const isSource =
        repository !== null && isPackageFile(manifest, repository);
      if (!isSource)
        return isInApp(entry.folder + sep) ? NO_TARGET : { kind: "package" };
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

    function resolveInCommit(
      { isSource, isFile, hiddenBy, hasOwnCopy, nameOf }: CommitFiles,
      entry: FoundPackage | null,
      path: string,
      from: string,
      loader: Loader,
      wanted: string | null,
    ): Target {
      const name = splitPackageSpecifier(path)?.name ?? path;
      const isPlain = isPlainPackage(name, loader);
      if (hasOwnCopy(name, from)) return ownCopy(name);
      if (!entry) {
        const isAsked = finder.versions?.isAsked(name, from) ?? false;
        if (wanted !== null && !isAsked) return describeMissing(wanted);
        if (isPlain || isBuiltin(path)) return NO_TARGET;
        if (!PACKAGE_NAME.test(name)) return builtBeside(from);
        const types = `@types/${name.replace(/^@/, "").replace("/", "__")}`;
        if (finder.find(types, from, "script")) return NO_TARGET;
        // Nobody asks for such a package, so it is an alias in the Vite config.
        if (!isAsked) return builtBeside(from);
        // Nobody has to install it, so the code works without it.
        const optional = finder.versions?.optionalOf(name, from);
        if (optional)
          return withChoice(
            optional.manifest,
            `${name} ${optional.range}`,
            NO_TARGET,
          );
        return {
          kind: "unknown",
          problem: {
            text: `${name} is not installed on the default branch`,
            // The files of a package of the repository belong into the hash.
            isHidden: finder.versions?.foldersOf(name, from) != null,
          },
        };
      }
      if (!isSource(entry.folder)) return describeInstalled(name, from, loader);
      const manifest = join(entry.folder, "package.json");
      if (!isFile(manifest))
        return hidden(
          `${nameOf(entry.folder)} has ${name} on the default branch, and not in the pull request`,
        );
      const reason = hiddenBy(manifest);
      if (reason) return hidden(reason);
      const change = describeLink(name, from);
      if (change) return hidden(change);
      if (entry.target !== null && !isInside(commit!.root, entry.target))
        return hidden(
          `${nameOf(manifest)} names a file outside the repository`,
        );
      const target = entry.target && findFile(entry.target, loader);
      if (target) return chosenBy(manifest, follow(target));
      if (entry.isType) return NO_TARGET;
      const { target: built } = entry;
      if (built === null) return builtIn(entry);
      const chosen = `./${toPosixPath(relative(entry.folder, built))}`;
      return withChoice(manifest, chosen, builtFile(entry, built, loader));
    }

    const hidden = (text: string): Target => ({
      kind: "unknown",
      problem: { text, isHidden: true },
    });

    /**
     * What `review.packageSources` names for a file that the package builds. A
     * script behind a script counts as its source, so an import of a name from an
     * index file leads only to the file with the name. When anything about an
     * entry is unclear, everything in the package counts.
     */
    function builtFile(
      owner: { name: string; folder: string },
      wanted: string,
      loader: Loader,
    ): Target {
      // Many files can import the same one, and each search looks at every path.
      // One folder can be installed under two names, each with its own sources.
      const key = `${loader} ${owner.name} ${owner.folder} ${wanted}`;
      let target = built.get(key);
      if (!target) {
        target = findBuiltFile(owner, wanted, loader);
        built.set(key, target);
      }
      return target;
    }

    function findBuiltFile(
      owner: { name: string; folder: string },
      wanted: string,
      loader: Loader,
    ): Target {
      const path = toPosixPath(relative(owner.folder, wanted));
      const sources = findPackageSources(packageSources, owner.name, path);
      if (sources === null) {
        // Only a package without any entry leaves its README out.
        if (!Object.hasOwn(packageSources, owner.name)) return builtIn(owner);
        // One file is enough, because a build can write hundreds of them.
        if (!withoutEntry.has(owner.name))
          onNote(
            `review.packageSources has entries for ${owner.name}, and none for ${path}. So every file of the package counts for each component that uses ${path}. Other built files of the package can lack an entry too.`,
          );
        withoutEntry.add(owner.name);
        return everythingIn(owner);
      }
      const all = sources.map((source) => {
        const files = sourcesAt(owner.folder, source);
        const problem =
          files.length === 0
            ? "there is no such file"
            : files.some((file) => commit!.hiddenBy(file))
              ? "a link is on that path or in that folder"
              : null;
        if (problem)
          onNote(
            `review.packageSources names ${source.path} as the source of ${path} in ${owner.name}, and ${problem}. So every file of the package counts.`,
          );
        return { files, problem };
      });
      if (all.some(({ problem }) => problem)) return everythingIn(owner);
      const counted = withoutApprovals(all.flatMap(({ files }) => files));
      const [only] = counted;
      const isModule =
        counted.length === 1 &&
        loader === "script" &&
        loaderOf(only!) === "script";
      if (!isModule) return asBuilt(owner.name, counted, []);
      const target = follow(only!);
      return target.kind === "file" ? { ...target, builtAs: path } : target;
    }

    /**
     * What the commit has at a path in a package: the file, or everything in the
     * folder. A path that lacks its extension also stands for each file that only
     * adds one. An index file or a neighbor with another extension never stands
     * for the rest. A link above the path is in the answer.
     */
    function sourcesAt(
      folder: string,
      { path, lacksExtension }: PackageSource,
    ): string[] {
      const at = join(folder, path);
      const found = ["", ...(lacksExtension ? SOURCE_ENDINGS : [])]
        .map((ending) => at + ending)
        .filter((one) => isInside(folder, one) && commit!.isSource(one));
      return found.flatMap((one) =>
        commit!.hiddenBy(one) ? [one] : commit!.list(one),
      );
    }

    /** An approval of an item would otherwise change its own hash. */
    const withoutApprovals = (files: readonly string[]): string[] =>
      [...new Set(files)].filter(
        (file) => dirname(file) !== approvals || !file.endsWith(".json"),
      );

    /**
     * Every file that the commit has of a package, also a README. A setting can
     * name each of them, so this is never less than what it names.
     */
    function everythingIn({ name, folder }: { name: string; folder: string }) {
      const key = `everything ${folder}`;
      let target = built.get(key);
      if (!target) {
        const { files, outside } = commit!.listAll(folder);
        target = asBuilt(name, withoutApprovals(files), outside);
        built.set(key, target);
      }
      return target;
    }

    /** Stands for a file that the package builds. */
    function builtIn({ name, folder }: { name: string; folder: string }) {
      return packageFiles(commit!, name, folder);
    }

    function packageFiles(index: CommitFiles, name: string, folder: string) {
      const known = fallbackFolders.get(folder);
      if (known) return known;
      const { files, outside } = index.listAll(folder);
      const counted = withoutUnused(
        index,
        withoutApprovals(
          files.filter(
            (file) =>
              index.isSource(file) && (commit || index.hiddenBy(file) === null),
          ),
        ),
      );
      const target = asBuilt(name, counted, outside);
      fallbackFolders.set(folder, target);
      return target;
    }

    function componentFiles(story: string): readonly string[] {
      const folder = dirname(story);
      let names = neighbors.get(folder);
      if (!names) {
        names = commit?.namesIn(folder) ?? listNames(folder);
        neighbors.set(folder, names);
      }
      const selected = pickComponent(
        names,
        basename(story).replace(STORY_SUFFIX, ""),
      );
      return (
        selected.kind === "none"
          ? []
          : selected.kind === "file"
            ? [selected.name]
            : selected.names
      ).map((name) => join(folder, name));
    }

    function packagesBehind(file: string): BuiltTarget[] {
      if (!inventory?.isSource(file) || !needsPackageFiles(file)) return [];
      const known = fallbackByFile.get(file);
      if (known) return known;
      const index = inventory;
      let own = dirname(file);
      while (own !== index.root && !index.isFile(join(own, "package.json")))
        own = dirname(own);
      const packages = new Set([own]);
      if (own !== index.root) {
        workspace ??= workspaceFolders(index);
        // A set also visits what the loop adds.
        for (const folder of packages)
          for (const other of dependenciesOf(index, folder, workspace))
            packages.add(other);
      }
      // Nobody can say which files of this type the first one imports.
      const type = extname(file);
      const folders = [...packages].some((folder) =>
        leadsOut(index, folder, type),
      )
        ? [index.root]
        : [...packages];
      const targets = folders.map((folder) => {
        const { name } = manifestOf(index, folder);
        const label =
          typeof name === "string"
            ? name
            : index.nameOf(folder) || "the repository";
        return withoutReviews(
          index,
          packageFiles(index, label, folder),
          folder,
        );
      });
      if (commit && !announced.has(file)) {
        announced.add(file);
        const owners = targets.map(({ package: name }) => name);
        const scope =
          folders[0] === index.root ? "the repository" : owners.join(", ");
        onNote(
          `Design-Kit cannot read what ${index.nameOf(file)} imports. So every file of ${scope} counts for each component that uses it.`,
          file,
        );
      }
      fallbackByFile.set(file, targets);
      return targets;
    }

    /**
     * The studio writes these files itself, and an approval would otherwise end
     * the approvals of the other items.
     */
    function withoutReviews(
      index: CommitFiles,
      target: BuiltTarget,
      folder: string,
    ): BuiltTarget {
      let counted = withoutReviewFiles.get(folder);
      if (!counted) {
        const isInApp = (file: string, type: RegExp) => {
          const [found, app = ""] = type.exec(index.nameOf(file)) ?? [];
          return (
            found !== undefined &&
            index.isFile(join(index.root, app, CONFIG_FILE_NAME))
          );
        };
        const isCounted = (file: string) =>
          !isInApp(file, REVIEW_FILE) &&
          (commit !== undefined || !isInApp(file, STUDIO_FILE));
        counted = {
          ...target,
          files: target.files.filter(isCounted),
          quiet: target.quiet.filter(isCounted),
        };
        withoutReviewFiles.set(folder, counted);
      }
      return counted;
    }

    /** True when a file of this type names a path outside its package. */
    function leadsOut(
      index: CommitFiles,
      folder: string,
      type: string,
    ): boolean {
      const key = `${type} ${folder}`;
      let leads = leadingOut.get(key);
      if (leads === undefined) {
        leads = index
          .list(folder)
          .filter((file) => extname(file) === type && index.isSource(file))
          .some((file) =>
            [...(index.readText(file) ?? "").matchAll(SOURCE_PATH)]
              .map(([, ...found]) => found.find((text) => text) ?? "")
              .map((text) => text.replaceAll("\\", "/"))
              .some(
                (path) =>
                  /(?:^|\/)\.\.\//.test(path) &&
                  !isInside(folder, resolvePath(dirname(file), path)),
              ),
          );
        leadingOut.set(key, leads);
      }
      return leads;
    }

    function manifestOf(
      index: CommitFiles,
      folder: string,
    ): Record<string, unknown> {
      let manifest = manifests.get(folder);
      if (!manifest) {
        const text = index.readText(join(folder, "package.json"));
        try {
          const parsed: unknown = text === undefined ? null : JSON.parse(text);
          manifest = isRecord(parsed) ? parsed : {};
        } catch {
          manifest = {};
        }
        manifests.set(folder, manifest);
      }
      return manifest;
    }

    function workspaceFolders(index: CommitFiles): Map<string, string[]> {
      const byName = new Map<string, string[]>();
      for (const file of index.list(index.root)) {
        if (basename(file) !== "package.json" || !index.isSource(file))
          continue;
        const dir = dirname(file);
        const { name } = manifestOf(index, dir);
        if (typeof name !== "string") continue;
        const folders = byName.get(name) ?? [];
        folders.push(dir);
        byName.set(name, folders);
      }
      return byName;
    }

    function dependenciesOf(
      index: CommitFiles,
      folder: string,
      byName: ReadonlyMap<string, readonly string[]>,
    ): Set<string> {
      const manifest = manifestOf(index, folder);
      const found = new Set<string>();
      for (const field of DEPENDENCY_FIELDS) {
        const asked = manifest[field];
        if (!isRecord(asked)) continue;
        for (const [name, range] of Object.entries(asked)) {
          if (typeof range !== "string") continue;
          const path =
            /^(?:file:|link:|portal:|workspace:)?(\.{1,2}[/\\].+)$/.exec(
              range,
            )?.[1];
          if (path) {
            const dir = resolvePath(folder, path);
            if (index.isSource(dir) && index.isFile(join(dir, "package.json")))
              found.add(dir);
          }
          const alias = /^workspace:((?:@[^/]+\/)?[^@]+)@/.exec(range)?.[1];
          for (const dir of byName.get(alias ?? name) ?? []) found.add(dir);
        }
      }
      return found;
    }

    function asBuilt(
      name: string,
      files: readonly string[],
      outside: readonly string[],
    ): BuiltTarget {
      const isQuiet = (file: string) => QUIET_FILE.test(toPosixPath(file));
      return {
        kind: "built",
        package: name,
        files: files.filter((file) => !isQuiet(file)),
        quiet: files.filter(isQuiet),
        problems: outside.map((file) => ({
          text: `${toPosixPath(relative(repository?.root ?? paths.appDir, file))} is a link that leads out of the repository`,
          isHidden: true,
        })),
      };
    }

    function withoutUnused(index: CommitFiles, all: string[]): string[] {
      /** Several folders can have a README. */
      const unused = new Map<string, string[]>();
      const counted = new Set(all);
      for (const file of all) {
        if (!UNUSED_FILE.test(toPosixPath(file))) continue;
        counted.delete(file);
        const name = basename(file);
        // An import of a script can leave the extension out.
        for (const text of [name, withoutScriptExtension(name)])
          unused.set(text, [...(unused.get(text) ?? []), file]);
      }
      if (unused.size === 0) return all;
      const named = new Set(
        [...counted].flatMap((file) => {
          const text = index.readText(file) ?? "";
          const read =
            basename(file) === "package.json" ? withoutPublished(text) : text;
          return read.match(/[\w.-]+/g) ?? [];
        }),
      );
      for (const [text, paths] of unused)
        if (named.has(text)) for (const file of paths) counted.add(file);
      return all.filter((file) => counted.has(file));
    }

    /**
     * For an import that leads nowhere, such as an alias in the Vite config.
     * `wanted` is the file, when its path is known.
     */
    function builtBeside(from: string, wanted?: string): Target {
      const stand = (owner: { name: string; folder: string }): Target => {
        if (wanted === undefined) return builtIn(owner);
        const target = builtFile(owner, wanted, loaderOf(wanted));
        // The files stay the same when an alias leads to another built file.
        const manifest = join(owner.folder, "package.json");
        return withChoice(manifest, pathInHash(wanted), target);
      };
      const owner = isInApp(from) ? null : finder.packageOf(from);
      if (owner) return stand(owner);
      const folder = isInApp(from) ? paths.appDir : commit!.root;
      const { name = commit!.nameOf(folder) || "the repository" } =
        finder.packageOf(join(folder, "package.json")) ?? {};
      return stand({ name, folder });
    }

    /** The path behind an import, which may still lack its extension. */
    function findWanted(
      path: string,
      from: string,
      loader: Loader,
    ): string | null {
      const beside = besideStyle(path, from, commit?.isFile, loader);
      // Sass and Less look there first, and Vite does it for them.
      if (beside !== null && isSheetLoader(loader)) return beside;
      // An alias or a path from the root is about the app's own files.
      if (!isInApp(from))
        return /^\.{1,2}(\/|$)/.test(path)
          ? resolvePath(dirname(from), path)
          : ((commit && findOutsideAlias(commit, path, from)) ??
              beside ??
              (commit ? findRootFile(path, from, loader) : null));
      return (
        imports.resolve(path, dirname(from)) ??
        beside ??
        findRootFile(path, from, loader)
      );
    }

    /** The folder of the tsconfig.json whose aliases a file can use. */
    function findSettingsFolder(commit: CommitFiles, from: string): string {
      if (isInApp(from)) return paths.appDir;
      let folder = dirname(from);
      while (
        folder !== commit.root &&
        !commit.isFile(join(folder, "tsconfig.json"))
      )
        folder = dirname(folder);
      return folder;
    }

    /** An alias in another package of the repository. */
    function findOutsideAlias(
      commit: CommitFiles,
      path: string,
      from: string,
    ): string | null {
      if (path.startsWith("/")) return null;
      const find = findAliases(commit, findSettingsFolder(commit, from));
      return chooseAliasTarget(find(path), commit);
    }

    /** Gives every place of an alias in the tsconfig.json of a folder. */
    function findAliases(commit: CommitFiles, folder: string) {
      let find = aliases.get(folder);
      if (!find) {
        find = createAliasFinder(folder, commit);
        aliases.set(folder, find);
      }
      return find;
    }

    /** In Vite, "/src/a.ts" starts at the app folder, and "/a.png" at `public`. */
    function findRootFile(
      path: string,
      from: string,
      loader: Loader,
    ): string | null {
      if (!path.startsWith("/")) return null;
      const inApp = join(paths.appDir, path);
      return findFile(inApp, isSheetLoader(loader) ? loader : "script")
        ? inApp
        : join(paths.appDir, "public", path);
    }

    function findFile(wanted: string, loader: Loader): string | null {
      // The settings of a trusted package can name a path in its own checkout.
      const path =
        commit && !isInside(commit.root, wanted)
          ? commit.locate(wanted)
          : wanted;
      const key = `${loader} ${path}`;
      let file = found.get(key);
      if (file === undefined) {
        file =
          commit && !isInside(commit.root, path)
            ? null
            : findLoadedFile(path, loader, commit?.isFile);
        found.set(key, file);
      }
      return file;
    }

    function follow(file: string): Target {
      if (commit) {
        const at = commit.locate(file);
        if (!commit.isSource(at)) return { kind: "package" };
        // Everything else there counts for every item already.
        if (isInside(storybookFolder, at) && !isBesidePreviews(at))
          return NO_TARGET;
        const reason = commit.hiddenBy(at);
        return reason ? hidden(reason) : { kind: "file", file: at };
      }
      if (isInApp(file))
        return isFollowed(file) ? { kind: "file", file } : NO_TARGET;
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
              : NO_TARGET;
        outside.set(file, target);
      }
      return target;
    }

    /** For a path to a file that is not there. */
    function describeMissing(wanted: string): Target {
      if (commit) {
        if (!isInside(commit.root, wanted))
          return hidden("A file is outside the repository");
        if (!commit.isSource(wanted))
          return hidden(
            `${commit.nameOf(wanted)} is not installed on the default branch`,
          );
        const reason = commit.hiddenBy(wanted);
        if (reason) return hidden(reason);
        const isTable =
          withoutScriptExtension(wanted) ===
          withoutScriptExtension(join(paths.appDir, CN_TABLES));
        // The classes in the table come from the components, and `cn` needs it
        // only to know which of them exclude each other.
        return isTable || isInside(storybookFolder, wanted)
          ? NO_TARGET
          : builtBeside(wanted, wanted);
      }
      if (!repository || !isPackageFile(wanted, repository)) return NO_TARGET;
      // A path to types leads to nothing in Vite, and nothing is missing.
      const owner = existsSync(`${wanted}.d.ts`)
        ? null
        : finder.packageOf(wanted);
      return owner
        ? {
            kind: "missing",
            missing: {
              file: toPosixPath(relative(repository.root, wanted)),
              package: owner.name,
            },
          }
        : NO_TARGET;
    }

    function isFollowed(file: string): boolean {
      if (!isInApp(file))
        return repository !== null && isPackageFile(file, repository);
      return (
        !file.startsWith(storybookFolder + sep) && ignored.get(file) !== true
      );
    }

    function resolveConfigPath(path: string): Target {
      if (commit)
        return commit.isFile(path) ? follow(path) : describeMissing(path);
      return isFollowed(path) ? { kind: "file", file: path } : NO_TARGET;
    }
    const opened = {
      ...{
        load,
        withTypes,
        resolveAll,
        isFollowed,
        componentFiles,
        packagesBehind,
      },
      async prepareFallback() {
        if (triedInventory || !repository) return;
        triedInventory = true;
        const { root } = repository;
        try {
          inventory = await readCommitFiles({
            ...{ root, installed: root, withNew: true },
          });
        } catch {
          // Without a list, the studio counts the file and nothing behind it.
        }
      },
      resolvePath: resolveConfigPath,
      writesTypes: (file: string) =>
        load(file)?.hasDecorators === true && settingsFor(file).writesMetadata,
    };
    return opened;
  }

  return {
    paths,
    pathInHash,
    keyOf,
    async open(entries) {
      finder.refresh();
      const current = readSettings();
      const storybook = commit
        ? commit.list(storybookFolder).filter((file) => !isBesidePreviews(file))
        : listStorybookFiles(storybookFolder);
      const files = openFiles(current);
      const candidates = entries.flatMap((entry) => {
        if (!STORY_SUFFIX.test(entry)) return [];
        const all = files.componentFiles(entry);
        return all.length > 1 ? all : all.filter(needsPackageFiles);
      });
      const found = new Set([
        ...entries,
        paths.theme,
        ...storybook,
        ...candidates,
      ]);
      const unreadable = new Set(
        [...entries, ...candidates].filter(needsPackageFiles),
      );
      const quiet = new Set<string>();
      const state = [current.stamp, String(finder.version())];
      let differs = false;
      let turn = performance.now();
      for (const file of found) {
        const source = files.load(file);
        state.push(file, source?.stamp ?? "");
        if (source?.problems) {
          for (const problem of source.problems) state.push(problem.text);
        }
        if (files.writesTypes(file)) state.push("writes types");
        // The files behind a type are often in no item. This reads them because
        // their names decide which export of an index file counts, and because an
        // approval from 0.5.0 has them.
        const targets = (source?.imports ?? []).flatMap((entry) => {
          const { text, names, isSearched, isType, inlineTypes } = entry;
          state.push(isType ? "type" : (inlineTypes ?? ""));
          if (inlineTypes !== undefined) differs = true;
          return files.resolveAll(text, file, isType, entry).map((target) => ({
            ...{ target, isSearched, isType, entry },
            isWhole: !names && !isSearched && !isType,
          }));
        });
        for (const { target, isSearched, isType, isWhole, entry } of targets) {
          if (isWhole && target.kind === "file")
            differs ||= files.load(target.file)?.exports.isIndex === true;
          if (isType && target.kind !== "package" && target.kind !== "none")
            differs = true;
          switch (target.kind) {
            case "built":
              if (!isSearched)
                for (const entry of target.files) found.add(entry);
              for (const entry of target.quiet) quiet.add(entry);
              state.push(target.kind, target.package);
              break;
            case "unknown":
              state.push(target.problem.text);
              break;
            case "file":
              if (!isSearched) {
                found.add(target.file);
                if (
                  !isType &&
                  needsPackageFiles(target.file) &&
                  !readsOnlyBytes(target.file, entry.text, entry)
                )
                  unreadable.add(target.file);
              }
              state.push(target.file, pathInHash(target.file));
              break;
            case "missing":
              state.push(target.missing.file, target.missing.package);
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
        if (performance.now() - turn > MAX_TURN_MS) {
          await nextTurn();
          turn = performance.now();
        }
      }
      if (!commit && unreadable.size > 0) {
        await files.prepareFallback();
        for (const file of unreadable)
          for (const target of files.packagesBehind(file)) {
            for (const entry of target.files) quiet.add(entry);
            for (const entry of target.quiet) quiet.add(entry);
          }
      }
      for (const file of quiet) state.push(file, files.load(file)?.stamp ?? "");
      // A commit has no ignored files. Git's index says what is in it.
      const asked = [...found].filter(
        (file) => !commit && isInApp(file) && !current.ignored.has(file),
      );
      if (asked.length > 0) {
        const ignored = await findIgnored(paths.appDir, asked);
        for (const file of asked) current.ignored.set(file, ignored.has(file));
      }
      return { state: state.join("\n"), files, storybook, differs };
    },
  };
}

/** The path can be code with quotes of its own. */
const quote = (text: string): string =>
  text.includes('"') ? text : `"${text}"`;

/** The target of a whole built package is always the same object. */
const isSameTarget = (a: Target, b: Target): boolean =>
  a === b || (a.kind === b.kind && JSON.stringify(a) === JSON.stringify(b));

const NONE = { ui: null, components: null, hooks: null, utils: null } as const;
const NO_NAMES: ReadonlySet<string> = new Set();
const NO_CONTENT = Buffer.alloc(0);

/**
 * Decides about each import and export that has only types. `keepsInline` says
 * whether a build keeps `import { type T }`.
 */
function markTypes(source: SourceFile, keepsInline: () => boolean): SourceFile {
  return changeMarks(source, ({ isType, inlineTypes }) => {
    if (isType) return { isType };
    if (inlineTypes === undefined) return {};
    // Vite keeps `import {} from` with every setting.
    if (inlineTypes === "none") return { inlineTypes };
    if (!keepsInline()) return { isType: true };
    // Vite 8 leaves out the export, and TypeScript keeps it. So the file that
    // has the type counts, and not everything that would run with it.
    return inlineTypes === "export" ? {} : { inlineTypes };
  });
}

/** Makes every import of a type an import of its code. */
const unmarkTypes = (source: SourceFile): SourceFile =>
  changeMarks(source, ({ inlineTypes }) =>
    inlineTypes ? { inlineTypes } : {},
  );

type TypeMarks = Pick<ModuleSpecifier, "isType" | "inlineTypes">;

function changeMarks(
  source: SourceFile,
  change: (marks: TypeMarks) => TypeMarks,
): SourceFile {
  const { imports } = source;
  if (!imports.some((entry) => entry.isType || entry.inlineTypes))
    return source;
  function mark<Entry extends TypeMarks>(entry: Entry) {
    const { isType: _type, inlineTypes: _inline, ...rest } = entry;
    return { ...rest, ...change(entry) };
  }
  return {
    ...source,
    imports: imports.map(mark),
    exports: {
      ...source.exports,
      reExports: source.exports.reExports.map(mark),
    },
  };
}

/** A package.json without `files`, which only says what npm publishes. */
function withoutPublished(text: string): string {
  try {
    const value: unknown = JSON.parse(text);
    return JSON.stringify(isRecord(value) ? { ...value, files: null } : value);
  } catch {
    return text;
  }
}

interface SheetMeta {
  isUnclear: boolean;
  isOptional: boolean;
  isGuess: boolean;
}

const isSheetLoader = (loader: Loader): boolean =>
  loader === "less" ||
  loader === "sass" ||
  loader === "sass-use" ||
  loader === "sass-import";

function appendUnique(all: Target[], others: readonly Target[]): void {
  for (const other of others) {
    const isKnown = all.some((target) =>
      target.kind === "file" && other.kind === "file"
        ? target.file === other.file
        : target.kind === other.kind,
    );
    if (!isKnown) all.push(other);
  }
}

/**
 * Approvals from 0.5.0 have the names of an embedded file too, so only the check
 * of a commit leaves them out.
 */
function parse(
  content: Buffer,
  file: string,
  isCommit = false,
  place = file,
): Omit<SourceFile, "stamp" | "hash"> {
  // An image or a font names nothing.
  const text = content.includes(0) ? null : content.toString("utf8");
  const isScript = SCRIPT_FILE.test(file);
  const isStyle = CSS_FILE.test(file);
  const isComponent = COMPONENT_FILE.test(file);
  let imports: ModuleSpecifier[] = [];
  let problems: Problem[] = [];
  if (text !== null) {
    if (isComponent) {
      const scan = readComponentFile(text, file, place);
      imports = scan.imports;
      problems = scan.problems;
    } else if (
      isScript ||
      isStyle ||
      SHEET_FILE.test(file) ||
      MDX_FILE.test(file)
    ) {
      imports = fileSpecifiers(text, file);
    }
  }
  // A guess can be the name of a token, and a promotion does not change it.
  const paths = imports.filter(({ rule }) => rule !== "guess");
  return {
    imports,
    exports:
      text !== null && isScript
        ? fileExports(text, file)
        : { names: new Set(), reExports: [], isIndex: false },
    hasDecorators: text !== null && isScript && hasDecorators(text, file),
    component:
      text !== null && isScript && STORY_SUFFIX.test(file)
        ? storyComponentImport(text, file)
        : null,
    names:
      text === null
        ? NO_NAMES
        : namesIn(
            replaceSpecifiers(text, paths, () => "").replace(
              isCommit ? EMBEDDED_FILE : /$^/,
              " ",
            ),
          ),
    css: isStyle ? text : null,
    ...(problems.length > 0 && { problems }),
  };
}

/** Approvals of the studio have the hash of a story as it is. */
function parseTags(
  content: Buffer,
  file: string,
  isSetup: boolean,
  imports: readonly ModuleSpecifier[] = [],
): Pick<SourceFile, "readsTags" | "tagReceivers" | "sameStatus"> {
  if (content.includes(0)) return { readsTags: false };
  const text = content.toString("utf8");
  const isStory = STORY_SUFFIX.test(file);
  const same =
    isStory && SCRIPT_FILE.test(file) ? withSameStatus(content, file) : null;
  const setupComponentReceivers =
    isSetup && COMPONENT_FILE.test(file)
      ? [
          ...new Set(
            imports
              .filter((entry) => !entry.isType && !entry.isSearched)
              .map((entry) => entry.text),
          ),
        ]
      : undefined;
  return {
    readsTags: readsTags(text, file),
    ...((same || (isSetup && SCRIPT_FILE.test(file))) && {
      tagReceivers: findTagReceivers(text, file, isStory),
    }),
    ...(setupComponentReceivers !== undefined && {
      tagReceivers: setupComponentReceivers,
    }),
    ...(same && { sameStatus: hashSource(same) }),
  };
}

export function replaceSpecifiers(
  text: string,
  specifiers: readonly ModuleSpecifier[],
  replace: (specifier: ModuleSpecifier) => string,
): string {
  let end = 0;
  const parts: string[] = [];
  for (const specifier of [...specifiers].sort(
    (a, b) => a.start - b.start || b.end - a.end,
  )) {
    if (specifier.start < end) {
      end = Math.max(end, specifier.end);
      continue;
    }
    parts.push(text.slice(end, specifier.start), replace(specifier));
    end = specifier.end;
  }
  return parts.join("") + text.slice(end);
}

/** Its decorators and its setup can apply to every story. */
const isStorybookFile = (name: string): boolean =>
  /\.([cm]?[jt]sx?|mdx|vue|svelte|astro|css|json|html)$/.test(name);

function listStorybookFiles(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { recursive: true, encoding: "utf8" })
    .filter(isStorybookFile)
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
