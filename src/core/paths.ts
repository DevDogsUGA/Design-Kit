import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { parse, type ParseError } from "jsonc-parser";
import type * as TsMorph from "ts-morph";
import {
  CONFIG_FILE_NAME,
  type DesignKitConfig,
  type DesignKitPaths,
  type Framework,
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

/**
 * Reads the framework from `package.json` in `appDir`. `vinext` wins over
 * `vite`, because a vinext project depends on both. Returns null for a project
 * that Design-Kit does not support.
 */
export function detectFramework(appDir: string): Framework | null {
  const manifest = readJson(join(appDir, "package.json"));
  const packages = {
    ...(manifest?.dependencies as Record<string, string> | undefined),
    ...(manifest?.devDependencies as Record<string, string> | undefined),
  };
  if ("vinext" in packages) return "vinext";
  if ("vite" in packages) return "vite";
  return null;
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
 * the app's Vite config. Returns null when no file exists.
 */
export function findImportedFile(
  path: string,
  suffixes: readonly string[] = SUFFIXES,
  isFile: FileHost["isFile"] = isFileOnDisk,
): string | null {
  const compiled = COMPILED_FROM[extname(path)] ?? [];
  const stem = withoutScriptExtension(path);
  const found = [
    path,
    ...compiled.map((extension) => stem + extension),
    ...suffixes.map((suffix) => path + suffix),
    // TypeScript also accepts `./button.ts` for a file that is now a TSX file.
    ...(stem === path ? [] : suffixes.map((suffix) => stem + suffix)),
  ].find(isFile);
  return found === undefined ? null : resolve(found);
}

interface TsconfigPaths {
  /** Folder that the targets are relative to. */
  base: string;
  paths: Record<string, string[]>;
}

/** Lists the `paths` of a tsconfig file, then those of the projects it references. */
function readTsconfigPaths(
  file: string,
  host?: FileHost,
  seen = new Set<string>(),
): TsconfigPaths[] {
  if (seen.has(file) || !(host?.isFile ?? existsSync)(file)) return [];
  seen.add(file);

  // ts-morph carries its own TypeScript, so this works in a project that has
  // not installed one. It loads here because it is slow and most callers of
  // this module never need it.
  const { ts } = createRequire(import.meta.url)("ts-morph") as typeof TsMorph;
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
    ts.readConfigFile(file, sys.readFile).config ?? {},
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
  const config: unknown = ts.parseConfigFileTextToJson(file, text).config;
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
  isRadixBase: boolean;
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
  /** The aliases in components.json that have no path in `resolved`. */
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
    const target = findImportsTarget(root, key, specifier, host);
    const absolute =
      resolveTsconfigAlias(root, specifier, host) ??
      (target?.startsWith("./") ? resolve(root, target) : null);
    if (!absolute) {
      unresolvedAliases.push(key);
      return null;
    }
    return relative(root, absolute).replaceAll("\\", "/");
  };

  const style = typeof data.style === "string" ? data.style : "default";
  const isRadixBase = !style.toLowerCase().startsWith("base-");

  return {
    ok: true,
    config: {
      file,
      style,
      isRadixBase,
      theme,
      aliases,
      resolved: {
        ui: resolveAliasRel("ui"),
        components: resolveAliasRel("components"),
        hooks: resolveAliasRel("hooks"),
        utils: resolveAliasRel("utils"),
      },
      unresolvedAliases,
    },
  };
}

/** The conditions of Vite for a script. */
const IMPORT_CONDITIONS = [
  "browser",
  "module",
  "import",
  "development",
  "default",
];

/** A file name that stands for any file of a folder. */
const ANY_FILE = "design-kit-any-file";

/**
 * Resolves an alias such as "#ui" through `imports` in the package.json of the
 * app. The result starts with "./", or names a file or folder of another
 * package. Null when no entry matches. For a folder, `"#ui/*"` counts before
 * `"#ui"`, because the components are imported as "#ui/button".
 */
function findImportsTarget(
  appDir: string,
  key: keyof ComponentsJsonAliases,
  alias: string,
  host?: FileHost,
): string | null {
  if (!alias.startsWith("#")) return null;
  const imports = readJson(join(appDir, "package.json"), host)?.imports;
  if (!isObject(imports)) return null;
  const find = (name: string) =>
    resolveImportsEntry(imports, name, IMPORT_CONDITIONS);
  if (key !== "utils") {
    const file = find(`${alias}/${ANY_FILE}`);
    if (file !== null) {
      // In "./src/ui/*/index.ts" each file has its own folder.
      return basename(file).startsWith(ANY_FILE)
        ? file.slice(0, file.lastIndexOf("/"))
        : null;
    }
  }
  return find(alias);
}

export interface MissingAlias {
  key: keyof ComponentsJsonAliases;
  message: string;
}

/**
 * Lists the aliases of components.json that neither tsconfig.json nor `imports`
 * in package.json resolves. Design-Kit reads the folders behind `ui` and
 * `hooks`, so they have to be in the app. `components` and `utils` may also be
 * in another package.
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
  const isPackage = (key: keyof ComponentsJsonAliases, alias: string) => {
    if (alias.startsWith("#"))
      return findImportsTarget(appDir, key, alias) !== null;
    const name = alias
      .split("/")
      .slice(0, alias.startsWith("@") ? 2 : 1)
      .join("/");
    return isIn("dependencies", name) || isIn("devDependencies", name);
  };
  return unresolvedAliases.flatMap((key) => {
    const alias = aliases[key];
    if (alias === undefined) return [];
    if (key !== "ui" && key !== "hooks" && isPackage(key, alias)) return [];
    const reason = alias.startsWith("#")
      ? `neither compilerOptions.paths in tsconfig.json nor imports in package.json gives it a ${key === "utils" ? "file" : "folder"} of the app`
      : "no entry of compilerOptions.paths in tsconfig.json matches it";
    return [
      {
        key,
        message: `components.json has the ${key} alias "${alias}", but ${reason}.`,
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
