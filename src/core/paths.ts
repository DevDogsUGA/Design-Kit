import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { parse, type ParseError } from "jsonc-parser";
import type * as TsMorph from "ts-morph";
import {
  CONFIG_FILE_NAME,
  type DesignKitConfig,
  type DesignKitPaths,
  type Framework,
} from "./config";
import { localExecPrefix } from "./version";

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

const LOCKFILES: readonly (readonly [string, PackageManager])[] = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
];

/**
 * Finds the package manager of the project that contains `appDir`. It looks in
 * `appDir` and each parent up to the git root. A `packageManager` field in any
 * of those folders wins over every lockfile. Returns "npm" when neither exists.
 */
export function detectPackageManager(appDir: string): PackageManager {
  const folders = foldersUpToGitRoot(appDir);
  for (const folder of folders) {
    const field = readJson(join(folder, "package.json"))?.packageManager;
    const name = typeof field === "string" ? field.split("@", 1)[0] : undefined;
    if (
      name === "npm" ||
      name === "pnpm" ||
      name === "yarn" ||
      name === "bun"
    ) {
      return name;
    }
  }
  for (const folder of folders) {
    const match = LOCKFILES.find(([file]) => existsSync(join(folder, file)));
    if (match) return match[1];
  }
  return "npm";
}

/**
 * Reports whether the Yarn of the project that contains `appDir` is Yarn 1. It
 * looks in `appDir` and each parent up to the git root. In each folder, a
 * `.yarnrc.yml` file means Yarn 2 or later, a `packageManager` field names the
 * version, and a `yarn.lock` file tells by its format. Without any of these it
 * returns false, so a project counts as Yarn 1 only when a file says so.
 */
export function isYarnClassic(appDir: string): boolean {
  for (const folder of foldersUpToGitRoot(appDir)) {
    if (existsSync(join(folder, ".yarnrc.yml"))) return false;
    const field = readJson(join(folder, "package.json"))?.packageManager;
    if (typeof field === "string" && field.startsWith("yarn@")) {
      return field.slice("yarn@".length).split(".", 1)[0] === "1";
    }
    const lockfile = join(folder, "yarn.lock");
    if (existsSync(lockfile)) {
      const text = readFileSync(lockfile, "utf8");
      if (text.includes("# yarn lockfile v1")) return true;
      if (text.includes("__metadata:")) return false;
    }
  }
  return false;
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
 * extension, or null when no pattern matches. When a pattern has several
 * targets, the first one that exists wins, then the first one listed.
 */
export function resolveTsconfigAlias(
  appDir: string,
  alias: string,
): string | null {
  for (const { base, paths } of readTsconfigPaths(
    join(resolve(appDir), "tsconfig.json"),
  )) {
    const targets = matchPathPattern(alias, paths)?.map((target) =>
      resolve(base, target),
    );
    if (targets?.length) {
      return targets.find((target) => existsSync(target)) ?? targets[0]!;
    }
  }
  return null;
}

interface TsconfigPaths {
  /** Folder that the targets are relative to. */
  base: string;
  paths: Record<string, string[]>;
}

/** Lists the `paths` of a tsconfig file, then those of the projects it references. */
function readTsconfigPaths(
  file: string,
  seen = new Set<string>(),
): TsconfigPaths[] {
  if (seen.has(file) || !existsSync(file)) return [];
  seen.add(file);

  // ts-morph carries its own TypeScript, so this works in a project that has
  // not installed one. It loads here because it is slow and most callers of
  // this module never need it.
  const { ts } = createRequire(import.meta.url)("ts-morph") as typeof TsMorph;
  const folder = dirname(file);
  const parsed = ts.parseJsonConfigFileContent(
    ts.readConfigFile(file, ts.sys.readFile).config ?? {},
    // Only compilerOptions matter here, so skip the search for source files.
    { ...ts.sys, readDirectory: () => [] },
    folder,
    undefined,
    file,
  );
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
        seen,
      ),
    ),
  ];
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
  /** Resolved relative paths (forward slashes) from appDir when tsconfig resolves them. */
  resolved: {
    ui: string | null;
    components: string | null;
    hooks: string | null;
    utils: string | null;
  };
  /** Alias keys present in components.json that tsconfig.json did not resolve. */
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
 * unresolved tsconfig aliases.
 */
export function readComponentsConfig(appDir: string): ComponentsConfigResult {
  const root = resolve(appDir);
  const file = join(root, "components.json");
  if (!existsSync(file)) {
    return {
      ok: false,
      file,
      reason: "missing",
      message: `${file} does not exist. Run "${formatDesignKitCommand(root, "init")}" or "npx shadcn init".`,
    };
  }

  const parseErrors: ParseError[] = [];
  const raw: unknown = parse(readFileSync(file, "utf8"), parseErrors, {
    allowTrailingComma: true,
  });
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
    const absolute = resolveTsconfigAlias(root, specifier);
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

/** `startDir` and every folder above it, up to the git root. */
export function foldersUpToGitRoot(startDir: string): string[] {
  const start = resolve(startDir);
  const root = findGitRoot(start);
  const folders = [start];
  let folder = start;
  while (root !== null && folder !== root) {
    folder = dirname(folder);
    folders.push(folder);
  }
  return folders;
}

function readJson(file: string): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined;
  const value: unknown = parse(readFileSync(file, "utf8"));
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}
