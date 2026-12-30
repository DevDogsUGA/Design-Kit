import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";
import { parse, type ParseError } from "jsonc-parser";
import type * as TsMorph from "ts-morph";
import { readBase, type ShadcnBase } from "./bases";
import {
  CONFIG_FILE_NAME,
  type DesignKitConfig,
  type DesignKitPaths,
} from "./config";
import { resolveImportsEntry } from "./theme-files";
import {
  type DetectionHost,
  findPackageManager,
  findPackageManagerMetadata,
  findProjectFolders,
  findYarnClassic,
  localExecPrefix,
} from "./version";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export { localExecPrefix };

/** Absolute locations of everything a command reads or writes. */
export interface ResolvedProjectPaths extends DesignKitPaths {
  appDir: string;
  configFile: string;
  componentsFile: string;
  packageFile: string;
}

/** Resolves every path in `config` against `appDir`. Reads nothing from disk. */
export function resolveProjectPaths(
  appDir: string,
  config: Pick<DesignKitConfig, "paths">,
): ResolvedProjectPaths {
  const root = resolve(appDir);
  const { paths } = config;
  return {
    appDir: root,
    configFile: join(root, CONFIG_FILE_NAME),
    componentsFile: join(root, "components.json"),
    packageFile: join(root, "package.json"),
    draft: resolve(root, paths.draft),
    ui: resolve(root, paths.ui),
    components: resolve(root, paths.components),
    routes: resolve(root, paths.routes),
    hooks: resolve(root, paths.hooks),
    theme: resolve(root, paths.theme),
    foundations: resolve(root, paths.foundations),
  };
}

/**
 * Where to look for the files behind an import. `src/review/commit-files.ts` has
 * another one, which sees only the files of a commit.
 */
export interface FileHost {
  isFile: (path: string) => boolean;
  isFolder: (path: string) => boolean;
  /** Undefined when there is no such file. */
  readText: (path: string) => string | undefined;
  /** The path behind a link in node_modules. */
  realPath: (path: string) => string;
  /** Throws when a config file may not refer to this path. */
  checkReference: (path: string, from: string) => void;
}

const isFileOnDisk = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const isFolderOnDisk = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** The table that `cn build` writes. `init` adds it to .gitignore. */
export const CN_TABLES = "src/lib/cn-tables.ts";

/** Package manager detection reads files through these functions. */
const HOST: DetectionHost = {
  fs: { existsSync, readFileSync, realpathSync },
  path: { dirname, join, resolve },
};

/**
 * Finds the package manager of the project that contains `appDir`. It looks in
 * the folders that `projectFolders` lists. A `packageManager` field in any of
 * them wins over every lockfile. Without both, the `packageManager` key of
 * design-kit.json in `appDir` decides, and then npm.
 */
export function detectPackageManager(appDir: string): PackageManager {
  return findPackageManager(HOST, projectFolders(appDir));
}

/**
 * The package manager that a `packageManager` field or a lockfile names, or
 * null when the project has neither. design-kit.json does not count.
 */
export function detectPackageManagerMetadata(
  appDir: string,
): PackageManager | null {
  return findPackageManagerMetadata(HOST, projectFolders(appDir));
}

/**
 * Reports whether the Yarn of the project that contains `appDir` is Yarn 1.
 * A `packageManager` field in any folder that `projectFolders` lists decides
 * first, then a `.yarnrc.yml` file, then the format of `yarn.lock`. Without
 * any of these it returns false.
 */
export function isYarnClassic(appDir: string): boolean {
  return findYarnClassic(HOST, projectFolders(appDir));
}

/**
 * The command line that runs `tool` from the project's own dependencies, such
 * as `pnpm exec eslint`. `packageManager` defaults to the detected one. Array
 * arguments are joined with spaces and not quoted.
 */
export function formatLocalCommand(
  appDir: string,
  tool: string,
  args: string | readonly string[] = [],
  packageManager: PackageManager = detectPackageManager(appDir),
): string {
  const prefix = localExecPrefix(packageManager, {
    yarnClassic: packageManager === "yarn" && isYarnClassic(appDir),
  });
  const rest = typeof args === "string" ? args : args.join(" ");
  return [prefix, tool, rest].filter(Boolean).join(" ");
}

/** The command line that runs the installed `design-kit` with `args`. */
export function formatDesignKitCommand(
  appDir: string,
  args: string,
  packageManager?: PackageManager,
): string {
  return formatLocalCommand(appDir, "design-kit", args, packageManager);
}

/** Every package in `dependencies` and `devDependencies` of the app. */
export function listPackages(appDir: string): Record<string, unknown> {
  const manifest = readJson(join(appDir, "package.json"));
  return Object.assign(
    {},
    ...[manifest?.dependencies, manifest?.devDependencies].filter(isObject),
  );
}

/** The name in package.json, or else the name of the folder. */
export function readAppName(appDir: string): string {
  const name = readJson(join(appDir, "package.json"))?.name;
  return typeof name === "string" && name !== "" ? name : basename(appDir);
}

/**
 * Returns the closest folder at or above `startDir` that has a `.git` entry, or
 * null outside a repository. In a git worktree `.git` is a file.
 */
export function findGitRoot(startDir: string): string | null {
  let folder = resolve(startDir);
  while (!existsSync(join(folder, ".git"))) {
    const parent = dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
  return folder;
}

/**
 * Resolves an import alias such as `~/components/ui` through
 * `compilerOptions.paths`, including paths that tsconfig.json gets from
 * `extends` or `references`. Returns an absolute path without adding a file
 * extension, or null when no pattern matches. `chooseAliasTarget` picks one of
 * several targets.
 */
export function resolveTsconfigAlias(
  appDir: string,
  alias: string,
  host?: FileHost,
): string | null {
  return chooseAliasTarget(createAliasFinder(appDir, host)(alias), host);
}

/**
 * As in TypeScript, the first target with a file behind it wins. The file may
 * have an extension that the import leaves out. Without any file, the first
 * folder wins, and then the first target.
 */
export function chooseAliasTarget(
  targets: readonly string[],
  host?: FileHost,
): string | null {
  if (targets.length < 2) return targets[0] ?? null;
  const exists = host?.isFolder ?? existsSync;
  return (
    targets.find(
      (target) => findImportedFile(target, undefined, host?.isFile) !== null,
    ) ??
    targets.find((target) => exists(target)) ??
    targets[0]!
  );
}

/** Every path that `alias` can mean, in the order of tsconfig.json. */
export function findAliasTargets(appDir: string, alias: string): string[] {
  return createAliasFinder(appDir)(alias);
}

/** As `findAliasTargets`. It reads tsconfig.json once, for the first alias. */
export function createAliasFinder(
  appDir: string,
  host?: FileHost,
): (alias: string) => string[] {
  let entries: TsconfigPaths[] | null = null;
  return (alias) => {
    entries ??= readTsconfigPaths(join(resolve(appDir), "tsconfig.json"), host);
    for (const { base, paths } of entries) {
      const targets = matchPathPattern(alias, paths)?.map((target) =>
        resolve(base, target),
      );
      if (targets?.length) return targets;
    }
    return [];
  };
}

/**
 * The alias of the source folder, such as "~" for `"~/*": ["./src/*"]`. As in
 * shadcn, the first alias of `src`, `app` or the project folder wins. Returns
 * null when tsconfig.json has none of them.
 */
export function findAliasPrefix(appDir: string): string | null {
  const root = resolve(appDir);
  const folders = [root, join(root, "src"), join(root, "app")];
  for (const { base, paths } of readTsconfigPaths(
    join(root, "tsconfig.json"),
  )) {
    for (const [key, targets] of Object.entries(paths)) {
      const isFolder = targets.some(
        (target) =>
          target.endsWith("/*") &&
          folders.includes(resolve(base, target, "..")),
      );
      if (key.endsWith("/*") && isFolder) return key.slice(0, -2);
    }
  }
  return null;
}

/**
 * The alias that `shadcn init` 4.24.1 picks. It compares the text of each target,
 * so it does not see `"app/*"` as the folder of `"./app/*"`. Without a match it
 * takes the first alias.
 */
export function findShadcnPrefix(appDir: string): string | null {
  const [first] = readTsconfigPaths(join(resolve(appDir), "tsconfig.json"));
  if (first === undefined) return null;
  const entries = Object.entries(first.paths);
  const [key] =
    entries.find(([, targets]) =>
      targets.some((target) =>
        ["./*", "./src/*", "./app/*", "./resources/js/*"].includes(target),
      ),
    ) ??
    entries[0] ??
    [];
  return key?.replace(/\/\*$/, "") ?? null;
}

export const SCRIPT_EXTENSION = /\.[cm]?[jt]sx?$/;

export function withoutScriptExtension(path: string): string {
  return path.replace(SCRIPT_EXTENSION, "");
}

/** Vite's default for `resolve.extensions`, in its order. */
const VITE_EXTENSIONS = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"];
const SUFFIXES = [
  "",
  ...VITE_EXTENSIONS,
  ...VITE_EXTENSIONS.map((extension) => `/index${extension}`),
];

/** What a JavaScript path can stand for when it has no file. */
const COMPILED_FROM: Record<string, string[]> = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".ts", ".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/**
 * Finds the file that Vite loads for a resolved import path. `./button.js` can
 * stand for `button.ts` or `button.tsx`. Nothing reads `resolve.extensions` from
 * the app's Vite config. Returns null when no file exists. With `isLoose`, it also
 * finds `button.tsx` for `./button.ts`, as TypeScript does and Vite does not.
 */
export function findImportedFile(
  path: string,
  suffixes: readonly string[] = SUFFIXES,
  isFile: FileHost["isFile"] = isFileOnDisk,
  isLoose = true,
): string | null {
  const compiled = COMPILED_FROM[extname(path)] ?? [];
  const stem = withoutScriptExtension(path);
  const found = [
    path,
    ...compiled.map((extension) => stem + extension),
    ...suffixes.map((suffix) => path + suffix),
    // TypeScript also accepts `./button.ts` for a file that is now a TSX file.
    ...(stem === path || !isLoose
      ? []
      : suffixes.map((suffix) => stem + suffix)),
  ].find(isFile);
  return found === undefined ? null : resolve(found);
}

interface TsconfigPaths {
  /** Folder that the targets are relative to. */
  base: string;
  paths: Record<string, string[]>;
}

/**
 * ts-morph carries its own TypeScript, so this works in a project that has not
 * installed one. It loads on first use, because it is slow and most callers of
 * this module never need it.
 */
function loadTs(): typeof TsMorph.ts {
  return (createRequire(import.meta.url)("ts-morph") as typeof TsMorph).ts;
}

/**
 * As `ts.readConfigFile`. For a damaged file, TypeScript compares the path with
 * its own form of it, and throws when the path has the separator of Windows.
 */
export function readConfigFile(
  ts: typeof TsMorph.ts,
  file: string,
  readFile: (path: string) => string | undefined,
): ReturnType<typeof TsMorph.ts.readConfigFile> {
  return ts.readConfigFile(file.split(sep).join("/"), readFile);
}

/** Lists the `paths` of a tsconfig file, then those of the projects it references. */
function readTsconfigPaths(
  file: string,
  host?: FileHost,
  seen = new Set<string>(),
): TsconfigPaths[] {
  if (seen.has(file) || !(host?.isFile ?? existsSync)(file)) return [];
  seen.add(file);

  const ts = loadTs();
  const folder = dirname(file);
  const references: [path: string, from: string][] = [];
  const sys = {
    ...ts.sys,
    ...(host && {
      fileExists: host.isFile,
      directoryExists: host.isFolder,
      readFile(path: string) {
        const text = host.readText(path);
        if (text !== undefined && basename(path) !== "package.json")
          for (const reference of configReferences(ts, path, text))
            references.push([reference, path]);
        return text;
      },
      realpath: host.realPath,
    }),
    // Only compilerOptions matter here, so skip the search for source files.
    readDirectory: () => [],
  };
  const parsed = ts.parseJsonConfigFileContent(
    readConfigFile(ts, file, sys.readFile).config ?? {},
    sys,
    folder,
    undefined,
    file,
  );
  // TypeScript catches an error of `readFile`, so this comes after it.
  for (const [path, from] of references) host?.checkReference(path, from);
  const { baseUrl, paths, pathsBasePath } = parsed.options;
  const own: TsconfigPaths[] = paths
    ? [
        {
          base: baseUrl ?? (pathsBasePath as string | undefined) ?? folder,
          paths,
        },
      ]
    : [];
  return [
    ...own,
    ...(parsed.projectReferences ?? []).flatMap((reference) =>
      readTsconfigPaths(
        resolve(ts.resolveProjectReferencePath(reference)),
        host,
        seen,
      ),
    ),
  ];
}

/** The paths in `extends` and `references`. The name of a package is no path. */
function configReferences(
  ts: typeof TsMorph.ts,
  file: string,
  text: string,
): string[] {
  const config: unknown = readConfigFile(ts, file, () => text).config;
  if (typeof config !== "object" || config === null) return [];
  const bases: unknown[] = "extends" in config ? [config.extends].flat() : [];
  const projects: unknown[] =
    "references" in config && Array.isArray(config.references)
      ? config.references.map((entry: unknown) =>
          typeof entry === "object" && entry !== null && "path" in entry
            ? entry.path
            : null,
        )
      : [];
  return [
    ...bases.filter(
      (path) =>
        typeof path === "string" &&
        (isAbsolute(path) || /^\.{1,2}([\\/]|$)/.test(path)),
    ),
    ...projects,
  ]
    .filter((path) => typeof path === "string")
    .map((path) => resolve(dirname(file), path));
}

/** Applies TypeScript's rule: an exact key wins, then the longest prefix. */
function matchPathPattern(
  alias: string,
  paths: Record<string, string[]>,
): string[] | undefined {
  if (paths[alias]) return paths[alias];
  let best: { prefix: string; matched: string; targets: string[] } | undefined;
  for (const [pattern, targets] of Object.entries(paths)) {
    const star = pattern.indexOf("*");
    if (star === -1) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (
      alias.length >= prefix.length + suffix.length &&
      alias.startsWith(prefix) &&
      alias.endsWith(suffix) &&
      (!best || prefix.length > best.prefix.length)
    ) {
      best = {
        prefix,
        matched: alias.slice(prefix.length, alias.length - suffix.length),
        targets,
      };
    }
  }
  return best?.targets.map((target) => target.replace("*", () => best.matched));
}

export interface ComponentsJsonAliases {
  components?: string;
  ui?: string;
  lib?: string;
  utils?: string;
  hooks?: string;
}

export interface ComponentsConfig {
  file: string;
  style: string;
  /** The library below the components, from the name of the style. */
  base: ShadcnBase;
  /** Relative path to the theme CSS file from appDir, with forward slashes. */
  theme: string;
  aliases: ComponentsJsonAliases;
  /**
   * Paths relative to appDir, with forward slashes, from tsconfig.json or from
   * `imports` in package.json. Null for an alias that leads to no path in the app.
   */
  resolved: {
    ui: string | null;
    components: string | null;
    hooks: string | null;
    utils: string | null;
  };
  /**
   * The aliases in components.json that have no path in `resolved`, and `lib`
   * when shadcn cannot find it.
   */
  unresolvedAliases: (keyof ComponentsJsonAliases)[];
}

export type ComponentsConfigResult =
  | { ok: true; config: ComponentsConfig }
  | {
      ok: false;
      file: string;
      reason: "missing" | "invalid-json" | "missing-theme" | "missing-ui-alias";
      message: string;
    };

/**
 * Shared reader for shadcn's `components.json` so ESLint, init, add, and doctor
 * agree on missing files, missing `tailwind.css`, missing `aliases.ui`, and
 * unresolved tsconfig aliases. Without `host` it reads from the disk.
 */
export function readComponentsConfig(
  appDir: string,
  host?: FileHost,
): ComponentsConfigResult {
  const root = resolve(appDir);
  const file = join(root, "components.json");
  if (!(host?.isFile ?? existsSync)(file)) {
    return {
      ok: false,
      file,
      reason: "missing",
      message: `${file} does not exist. Run "${formatDesignKitCommand(root, "init")}" or "npx shadcn init".`,
    };
  }

  const text = host ? (host.readText(file) ?? "") : readFileSync(file, "utf8");
  return parseComponentsConfig(root, text, host);
}

/** As `readComponentsConfig`, for the text of a file that may not exist yet. */
export function parseComponentsConfig(
  appDir: string,
  text: string,
  host?: FileHost,
): ComponentsConfigResult {
  const root = resolve(appDir);
  const file = join(root, "components.json");
  const parseErrors: ParseError[] = [];
  const raw: unknown = parse(text, parseErrors, { allowTrailingComma: true });
  if (
    parseErrors.length > 0 ||
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw)
  ) {
    return {
      ok: false,
      file,
      reason: "invalid-json",
      message: `${file} is not a valid JSON object.`,
    };
  }

  const data = raw as Record<string, unknown>;
  const tailwind =
    typeof data.tailwind === "object" && data.tailwind !== null
      ? (data.tailwind as Record<string, unknown>)
      : undefined;
  const theme =
    typeof tailwind?.css === "string" && tailwind.css.trim().length > 0
      ? tailwind.css.trim().replaceAll("\\", "/")
      : null;
  if (!theme) {
    return {
      ok: false,
      file,
      reason: "missing-theme",
      message: `${file} is missing tailwind.css.`,
    };
  }

  const rawAliases =
    typeof data.aliases === "object" && data.aliases !== null
      ? (data.aliases as Record<string, unknown>)
      : undefined;
  const aliases: ComponentsJsonAliases = {
    components:
      typeof rawAliases?.components === "string"
        ? rawAliases.components
        : undefined,
    ui: typeof rawAliases?.ui === "string" ? rawAliases.ui : undefined,
    lib: typeof rawAliases?.lib === "string" ? rawAliases.lib : undefined,
    utils: typeof rawAliases?.utils === "string" ? rawAliases.utils : undefined,
    hooks: typeof rawAliases?.hooks === "string" ? rawAliases.hooks : undefined,
  };
  if (!aliases.ui) {
    return {
      ok: false,
      file,
      reason: "missing-ui-alias",
      message: `${file} is missing aliases.ui.`,
    };
  }

  const unresolvedAliases: (keyof ComponentsJsonAliases)[] = [];
  const resolveAliasRel = (key: keyof ComponentsJsonAliases): string | null => {
    const specifier = aliases[key];
    if (!specifier) return null;
    const target = resolveAlias(root, key, specifier, host);
    if (target.kind !== "path") {
      unresolvedAliases.push(key);
      return null;
    }
    return relative(root, target.path).replaceAll("\\", "/");
  };

  const style = typeof data.style === "string" ? data.style : "default";
  const base = readBase(style);
  const resolved = {
    ui: resolveAliasRel("ui"),
    components: resolveAliasRel("components"),
    hooks: resolveAliasRel("hooks"),
    utils: resolveAliasRel("utils"),
  };
  // Design-Kit does not use this folder, but shadcn needs to find it.
  if (
    aliases.lib &&
    resolveAlias(root, "lib", aliases.lib, host).kind === "hidden"
  )
    unresolvedAliases.push("lib");

  return {
    ok: true,
    config: {
      ...{ file, style, base, theme, aliases },
      resolved,
      unresolvedAliases,
    },
  };
}

/** What Storybook adds to the conditions of Vite. */
export const STORYBOOK_CONDITIONS = ["storybook", "stories", "test"];

/** The conditions of Vite for a script, in the dev server or in a build. */
const conditionsIn = (mode: "development" | "production") => [
  "browser",
  "module",
  "import",
  mode,
  "default",
];
const IMPORT_CONDITIONS = conditionsIn("development");
/** The dev server and a build, of the app and then of its Storybook. */
const ALL_CONDITIONS = [[], STORYBOOK_CONDITIONS].flatMap((added) => [
  [...added, ...IMPORT_CONDITIONS],
  [...added, ...conditionsIn("production")],
]);

/** A file name that stands for any file of a folder. */
const ANY_FILE = "design-kit-any-file";

/** What an alias of components.json leads to. */
type AliasTarget =
  /** An absolute path. For a key other than `utils` it is a folder. */
  | { kind: "path"; path: string }
  | { kind: "package" }
  | { kind: "missing" }
  /** An entry matches, but it gives no folder that holds the components. */
  | { kind: "unusable"; reason: string }
  /** Only an entry with text after the `*` matches. shadcn stops at these. */
  | { kind: "hidden"; reason: string };

/** The source files of shadcn: hooks and helpers have no JSX. */
const sourceExtension = (key: keyof ComponentsJsonAliases): string =>
  key === "ui" || key === "components" ? ".tsx" : ".ts";

/**
 * Resolves an alias of components.json through tsconfig.json, and then through
 * `imports` in package.json. `utils` names a file, and the other keys a folder.
 */
function resolveAlias(
  appDir: string,
  key: keyof ComponentsJsonAliases,
  alias: string,
  host?: FileHost,
): AliasTarget {
  const target = resolveTsconfigAlias(appDir, alias, host);
  if (target !== null) {
    if (key === "utils" || !namesFile(target, host))
      return { kind: "path", path: target };
    const pattern = resolveTsconfigAlias(appDir, `${alias}/${ANY_FILE}`, host);
    const folder =
      pattern && basename(pattern).startsWith(ANY_FILE)
        ? dirname(pattern)
        : findIndexFolder(target);
    if (folder !== null) return { kind: "path", path: folder };
    const file = relative(appDir, target).replaceAll("\\", "/");
    return {
      kind: "unusable",
      reason: `tsconfig.json leads it to the file ${file}. Design-Kit needs a folder, or the index file of a folder, such as index.ts. Add the entry "${alias}/*": ["./${withoutScriptExtension(file)}/*"], with the folder that holds the files.`,
    };
  }
  if (!alias.startsWith("#")) return { kind: "missing" };
  const imports = readJson(join(appDir, "package.json"), host)?.imports;
  if (!isObject(imports)) return { kind: "missing" };
  return key === "utils"
    ? resolveImportsFile(appDir, alias, imports)
    : resolveImportsFolder(appDir, key, alias, imports, host);
}

/** The entry of the dev server. The folders of an app come from it. */
const findImportsEntry = (
  imports: Record<string, unknown>,
  name: string,
): string | null => resolveImportsEntry(imports, name, IMPORT_CONDITIONS);

/** A target that does not start with "./" is in another package. */
const toAliasTarget = (appDir: string, target: string): AliasTarget =>
  target.startsWith("./")
    ? { kind: "path", path: resolve(appDir, target) }
    : { kind: "package" };

/**
 * The entry `"#ui/*"` counts before `"#ui"`, because the components are
 * imported as "#ui/button". As in shadcn, an entry for the index file of a
 * folder stands for the folder.
 */
function resolveImportsFolder(
  appDir: string,
  key: Exclude<keyof ComponentsJsonAliases, "utils">,
  alias: string,
  imports: Record<string, unknown>,
  host?: FileHost,
): AliasTarget {
  const file = findImportsEntry(imports, `${alias}/${ANY_FILE}`);
  if (file !== null && basename(file).startsWith(ANY_FILE))
    return toAliasTarget(appDir, file.slice(0, file.lastIndexOf("/") + 1));

  const exact = Object.hasOwn(imports, alias)
    ? findImportsEntry(imports, alias)
    : null;
  if (exact !== null) {
    const target = toAliasTarget(appDir, exact);
    if (target.kind !== "path" || !namesFile(target.path, host)) return target;
    const folder = findIndexFolder(target.path);
    if (folder !== null) return { kind: "path", path: folder };
    return {
      kind: "unusable",
      reason: `The entry "${alias}" in package.json names the file ${exact.slice(2)}. Design-Kit needs a folder, or the index file of a folder, such as index.ts. Add the entry "${alias}/*": "${withoutScriptExtension(exact)}/*${sourceExtension(key)}", with the folder that holds the files.`,
    };
  }

  if (file !== null) {
    if (!file.startsWith("./")) return { kind: "package" };
    const folder = posix.dirname(file.slice(0, file.indexOf(ANY_FILE) + 1));
    return {
      kind: "unusable",
      reason: `Its entry in package.json gives each file a folder of its own, and Design-Kit needs one folder for all of them. Use the entry "${alias}/*": "${folder}/*${sourceExtension(key)}".`,
    };
  }

  const hidden = findHiddenEntry(
    imports,
    `${alias}/${ANY_FILE}`,
    ({ target }) => basename(target).startsWith(ANY_FILE),
  );
  if (hidden === null) return { kind: "missing" };
  const pattern = hidden.target.replace(ANY_FILE, () => "*");
  const extension =
    pattern.startsWith("./") && extname(pattern) === ""
      ? sourceExtension(key)
      : "";
  return {
    kind: "hidden",
    reason: `Only the entry "${hidden.key}" in package.json matches it, and shadcn ignores an entry with text after the "*". Add the entry "${alias}/*": "${pattern}${extension}".`,
  };
}

/** The file of the `utils` alias. */
function resolveImportsFile(
  appDir: string,
  alias: string,
  imports: Record<string, unknown>,
): AliasTarget {
  const target = findImportsEntry(imports, alias);
  if (target !== null) return toAliasTarget(appDir, target);
  const hidden = findHiddenEntry(imports, alias);
  return hidden === null
    ? { kind: "missing" }
    : {
        kind: "hidden",
        reason: `Only the entry "${hidden.key}" in package.json matches it, and that entry needs its ending in the import. Write the alias as "${alias}${hidden.ending}".`,
      };
}

interface HiddenEntry {
  key: string;
  /** The text after the `*`, such as ".js". */
  ending: string;
  target: string;
}

/** Finds the entry that would match `name` if `name` had the entry's ending. */
function findHiddenEntry(
  imports: Record<string, unknown>,
  name: string,
  accepts: (entry: HiddenEntry) => boolean = () => true,
): HiddenEntry | null {
  const entries = Object.keys(imports).flatMap((key) => {
    const star = key.indexOf("*");
    const ending = key.slice(star + 1);
    if (star === -1 || ending === "" || !name.startsWith(key.slice(0, star)))
      return [];
    const target = findImportsEntry(imports, name + ending);
    return target === null ? [] : [{ key, ending, target }];
  });
  // As in Node, the entry with the longest text before the `*` wins.
  entries.sort((a, b) => b.key.indexOf("*") - a.key.indexOf("*"));
  return entries.find(accepts) ?? null;
}

/** Reports whether a path names a file. The file may not exist yet. */
export function namesFile(path: string, host?: FileHost): boolean {
  return (
    (host?.isFile ?? isFileOnDisk)(path) ||
    (SCRIPT_EXTENSION.test(path) && !(host?.isFolder ?? isFolderOnDisk)(path))
  );
}

/** The folder of an index file, or null for another file. */
export const findIndexFolder = (file: string): string | null =>
  withoutScriptExtension(basename(file)) === "index" ? dirname(file) : null;

/** What an import leads to, compared with the file that it should lead to. */
export type ImportMatch =
  /**
   * TypeScript finds the file, and so do the dev server and a build of the app
   * and of its Storybook.
   */
  | "same"
  /**
   * For one of them, an entry names another file, which may not exist, or a
   * package.
   */
  | "other"
  /** An entry covers the import or its alias, but one of them finds no file. */
  | "none"
  /** No entry covers it. The alias may come from the Vite config. */
  | "unknown";

export interface ImportResolver {
  /**
   * The absolute path that an entry of tsconfig.json or of `imports` in
   * package.json gives an import in the dev server of the app. A build and
   * Storybook can have another one, and only `match` looks at all of them. The
   * path may lack a file extension, and the
   * file may not exist. Null for a package, and undefined without an entry.
   */
  resolve(specifier: string): string | null | undefined;
  /** `file` is absolute and has its extension. */
  match(specifier: string, file: string, fromFolder: string): ImportMatch;
}

/** What the entries of an app say about an import. */
type EntryAnswer =
  /** Absolute paths. The first one with a file counts. */
  { kind: "paths"; paths: string[] } | { kind: "package" } | { kind: "none" };

/**
 * Answers where the imports of an app lead. `moves` maps the old path of a file
 * to its new one, and `match` answers as if the files had moved already. `match`
 * asks TypeScript, and it follows the rules of Vite for the dev server and for a
 * build, of the app and of its Storybook, because an entry of `imports` can have
 * a file for each. TypeScript reads tsconfig.json first and knows no `production`.
 * It also adds no extension to an entry of `imports`, so
 * `"#ui/*": "./src/ui/*"` finds no "#ui/button". Vite reads `imports` first.
 */
export function createImportResolver(
  appDir: string,
  moves: ReadonlyMap<string, string> = new Map(),
): ImportResolver {
  const root = resolve(appDir);
  const added = new Set(moves.values());
  const isFile = (path: string): boolean => {
    const file = resolve(path);
    return added.has(file) || (!moves.has(file) && isFileOnDisk(file));
  };
  const findFile = (path: string) =>
    findImportedFile(path, undefined, isFile, false);
  const findAliases = createAliasFinder(root);
  let imports: Record<string, unknown> | null | undefined;
  /** Null when package.json has no `imports`. */
  const readImports = () =>
    imports === undefined ? (imports = readImportsMap(root)) : imports;
  const findEntry = (
    name: string,
    conditions: readonly string[] = IMPORT_CONDITIONS,
  ): string | null => {
    const map = name.startsWith("#") ? readImports() : null;
    return map && resolveImportsEntry(map, name, conditions);
  };

  /** Where Vite looks for a file. */
  const askEntries = (
    specifier: string,
    conditions: readonly string[],
  ): EntryAnswer => {
    if (specifier.startsWith("#") && readImports()) {
      // Vite then stops with an error, also when tsconfig.json has the alias.
      const entry = findEntry(specifier, conditions);
      if (entry === null) return { kind: "none" };
      return entry.startsWith("./")
        ? { kind: "paths", paths: [resolve(root, entry)] }
        : { kind: "package" };
    }
    const paths = findAliases(specifier);
    return paths.length > 0 ? { kind: "paths", paths } : { kind: "none" };
  };

  /** The file that TypeScript finds. It tries the entries of tsconfig.json first. */
  const findTyped = (specifier: string, fromFolder: string): string | null => {
    const ts = loadTs();
    const { resolvedModule } = ts.resolveModuleName(
      specifier.replaceAll("\\", "/"),
      join(fromFolder, "import.tsx").replaceAll("\\", "/"),
      {
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        paths: {
          [specifier]: findAliases(specifier).map((target) =>
            target.replaceAll("\\", "/"),
          ),
        },
      },
      {
        fileExists: isFile,
        readFile: ts.sys.readFile,
        realpath: ts.sys.realpath,
        getCurrentDirectory: () => root,
      },
    );
    return resolvedModule ? resolve(resolvedModule.resolvedFileName) : null;
  };

  /** An entry for "#ui" covers "#ui/button", although it does not match it. */
  const isCovered = (specifier: string): boolean => {
    if (findAliases(specifier).length > 0) return true;
    const map = specifier.startsWith("#") ? readImports() : null;
    if (map) {
      // An entry covers the import also when none of its conditions holds.
      const keys = Object.fromEntries(
        Object.keys(map).map((key) => [key, "./any"]),
      );
      if (findImportsEntry(keys, specifier) !== null) return true;
      if (findHiddenEntry(keys, specifier)) return true;
    }
    const parent = posix.dirname(specifier);
    return parent !== specifier && parent !== "." && isCovered(parent);
  };

  return {
    resolve(specifier) {
      const entry = findEntry(specifier);
      if (entry === null)
        return chooseAliasTarget(findAliases(specifier)) ?? undefined;
      return entry.startsWith("./") ? resolve(root, entry) : null;
    },
    match(specifier, file, fromFolder) {
      const stem = withoutScriptExtension(file);
      const typed = findTyped(specifier, fromFolder);
      // Null for a file that has no types, such as a style sheet.
      const wanted = findTyped(stem, fromFolder);
      const answers = ALL_CONDITIONS.map((conditions) =>
        askEntries(specifier, conditions),
      );
      const loadedBy = (paths: readonly string[]) =>
        paths.map(findFile).find((found) => found !== null);
      const isOther = (answer: EntryAnswer): boolean => {
        switch (answer.kind) {
          case "paths": {
            const loaded = loadedBy(answer.paths);
            return loaded
              ? !isSameFile(loaded, file)
              : !answer.paths.some(
                  (path) => withoutScriptExtension(path) === stem,
                );
          }
          case "package":
            return true;
          case "none":
            return false;
        }
      };
      if (
        answers.some(isOther) ||
        (typed !== null && !isSameFile(typed, wanted ?? file))
      )
        return "other";
      const isFound = answers.every(
        (answer) =>
          answer.kind === "paths" &&
          loadedBy(answer.paths) &&
          // TypeScript cannot judge a file without types, and `findImportedFile`
          // ignores a wrong extension that the entry adds.
          (wanted !== null ||
            answer.paths.some(
              (path) =>
                file.startsWith(path) &&
                SUFFIXES.includes(file.slice(path.length)),
            )),
      );
      // A path or the name of a package needs no entry.
      const needsNone =
        !specifier.startsWith("#") && findAliases(specifier).length === 0;
      if (typed === null ? wanted === null && isFound : isFound || needsNone)
        return "same";
      return isCovered(specifier) ? "none" : "unknown";
    },
  };
}

function readImportsMap(appDir: string): Record<string, unknown> | null {
  const imports = readJson(join(appDir, "package.json"))?.imports;
  return isObject(imports) ? imports : null;
}

/** One file can have two paths, because pnpm links packages. */
function isSameFile(a: string, b: string): boolean {
  const realPath = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  return a === b || realPath(a) === realPath(b);
}

export interface MissingAlias {
  key: keyof ComponentsJsonAliases;
  message: string;
  /** shadcn does not find the alias either, so it writes no component. */
  stopsShadcn: boolean;
}

/**
 * Lists the aliases of components.json that neither tsconfig.json nor `imports`
 * in package.json resolves. Design-Kit reads the folders behind `ui` and
 * `hooks`, so they have to be in the app. `components` and `utils` may also be
 * in another package. `lib` is in the list only when it stops shadcn.
 */
export function findMissingAliases(
  appDir: string,
  { aliases, unresolvedAliases }: ComponentsConfig,
): MissingAlias[] {
  const manifest = readJson(join(appDir, "package.json")) ?? {};
  const isIn = (field: string, name: string) => {
    const entries = manifest[field];
    return isObject(entries) && name in entries;
  };
  const isInstalled = (alias: string) => {
    const name = alias
      .split("/")
      .slice(0, alias.startsWith("@") ? 2 : 1)
      .join("/");
    return isIn("dependencies", name) || isIn("devDependencies", name);
  };
  return unresolvedAliases.flatMap((key) => {
    const alias = aliases[key];
    if (alias === undefined) return [];
    const target = resolveAlias(resolve(appDir), key, alias);
    if (target.kind === "unusable" || target.kind === "hidden") {
      return [
        {
          key,
          message: `components.json has the ${key} alias "${alias}". ${target.reason}`,
          stopsShadcn: target.kind === "hidden",
        },
      ];
    }
    const isPackage = target.kind === "package" || isInstalled(alias);
    if (key !== "ui" && key !== "hooks" && isPackage) return [];
    const reason = alias.startsWith("#")
      ? `neither compilerOptions.paths in tsconfig.json nor imports in package.json gives it a ${key === "utils" ? "file" : "folder"} of the app`
      : "no entry of compilerOptions.paths in tsconfig.json matches it";
    return [
      {
        key,
        message: `components.json has the ${key} alias "${alias}", but ${reason}.`,
        stopsShadcn: false,
      },
    ];
  });
}

/**
 * The physical path of `startDir` and the folders above it that belong to the
 * same project: up to the git root, or without git up to the closest
 * workspace root. See `findProjectFolders` in version.ts.
 */
export function projectFolders(startDir: string): string[] {
  return findProjectFolders(HOST, startDir);
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/** Returns undefined when the file is missing or cannot be read. */
function readJson(
  file: string,
  host?: FileHost,
): Record<string, unknown> | undefined {
  let text: string | undefined;
  try {
    if (host) text = host.readText(file);
    else if (existsSync(file)) text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const value: unknown = text === undefined ? undefined : parse(text);
  return isObject(value) ? value : undefined;
}
