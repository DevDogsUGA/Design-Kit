/**
 * This module must stay free of static `node:` imports. The /storybook entry
 * imports it, and Storybook loads that entry in the browser. Both jsonc-parser
 * and semver are browser-safe.
 */
import { parse, type ParseError } from "jsonc-parser";
import semver from "semver";
import { version } from "../../package.json";
import type { PackageManager } from "./paths";

/** Version of the installed @devdogsuga/design-kit. */
export const KIT_VERSION: string = version;

/**
 * The command that runs a binary that the project has installed. With npm, the
 * `--` stops npx from reading flags such as `--json` that belong to the binary.
 * Yarn 1 needs `exec --` for the same reason, and `--silent` keeps its banner
 * and timing lines out of stdout. Without `exec`, `yarn storybook` would run
 * the "storybook" script instead of the binary.
 */
export function localExecPrefix(
  packageManager: PackageManager,
  options: { yarnClassic?: boolean } = {},
): string {
  switch (packageManager) {
    case "npm":
      return "npx --no --";
    case "pnpm":
      return "pnpm exec";
    case "yarn":
      return options.yarnClassic ? "yarn --silent exec --" : "yarn exec";
    case "bun":
      return "bunx --no-install";
  }
}

const DEFAULT_UPDATE_COMMAND = `${localExecPrefix("npm")} design-kit update`;

/**
 * Returns the notice for a project whose `kitVersion` is behind the installed
 * package, or null when there is nothing to say. Callers print it to stderr.
 */
export function kitDriftNotice(
  recordedVersion: string,
  installedVersion: string = KIT_VERSION,
  updateCommand: string = DEFAULT_UPDATE_COMMAND,
): string | null {
  const recorded = semver.valid(recordedVersion);
  const installed = semver.valid(installedVersion);
  if (!recorded || !installed || !semver.lt(recorded, installed)) return null;
  return `design-kit.json was written by Design-Kit ${recordedVersion}, but ${installedVersion} is installed. Run "${updateCommand}".`;
}

/**
 * Reads `kitVersion` from design-kit.json in `appDir` and returns the drift
 * notice. Returns null in a browser, when the file cannot be read, and when
 * DESIGN_KIT_NO_UPDATE_CHECK is "1". It never throws, because a missing notice
 * must not stop Storybook or a test run.
 */
export function readKitDriftNotice(appDir: string): string | null {
  if (typeof process === "undefined" || !process.getBuiltinModule) return null;
  if (process.env.DESIGN_KIT_NO_UPDATE_CHECK === "1") return null;
  try {
    const host: DetectionHost = {
      fs: process.getBuiltinModule("node:fs"),
      path: process.getBuiltinModule("node:path"),
    };
    const root = host.path.resolve(appDir);
    const parsed = readJsonObject(
      host,
      host.path.join(root, "design-kit.json"),
      {
        strict: true,
      },
    );
    const recorded = parsed?.kitVersion;
    // Look for the package manager only when there is a notice to print.
    if (typeof recorded !== "string" || !kitDriftNotice(recorded)) return null;
    return kitDriftNotice(
      recorded,
      KIT_VERSION,
      `${findRunner(host, root)} design-kit update`,
    );
  } catch {
    return null;
  }
}

/** The start of a command in the project of `appDir`, such as `pnpm exec`. */
export function findRunner(host: DetectionHost, appDir: string): string {
  const folders = findProjectFolders(host, appDir);
  const packageManager = findPackageManager(host, folders);
  return localExecPrefix(packageManager, {
    yarnClassic: packageManager === "yarn" && findYarnClassic(host, folders),
  });
}

/**
 * The parts of `node:fs` and `node:path` that package manager detection uses.
 * paths.ts passes the modules that it imports. This module gets them from
 * `process.getBuiltinModule`, so both run the same rules.
 */
export interface DetectionHost {
  fs: {
    existsSync(path: string): boolean;
    readFileSync(path: string, encoding: "utf8"): string;
    realpathSync(path: string): string;
  };
  path: {
    dirname(path: string): string;
    join(...paths: string[]): string;
    resolve(...paths: string[]): string;
  };
}

const PACKAGE_MANAGERS: readonly PackageManager[] = [
  "npm",
  "pnpm",
  "yarn",
  "bun",
];

const LOCKFILES: readonly (readonly [string, PackageManager])[] = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
];

/**
 * The folders that can hold the package manager files of the project in
 * `startDir`. The list starts with the physical path of `startDir`, so a
 * symlink to an app in a workspace finds the files of that workspace.
 *
 * Inside a git repository, the list goes up to the git root. Without a `.git`
 * entry, as in an archive or a Docker build, it goes up to the closest
 * workspace root: a folder with `pnpm-workspace.yaml`, or with a
 * `package.json` that has `workspaces`. Without either, it holds only
 * `startDir`, so files outside the project do not count.
 */
export function findProjectFolders(
  host: DetectionHost,
  startDir: string,
): string[] {
  const { fs, path } = host;
  let start = path.resolve(startDir);
  try {
    start = fs.realpathSync(start);
  } catch {
    // The folder does not exist yet, or a parent cannot be read.
  }
  const ancestors = [start];
  for (let parent = path.dirname(start); parent !== ancestors.at(-1);) {
    ancestors.push(parent);
    parent = path.dirname(parent);
  }
  const gitRoot = ancestors.findIndex((folder) =>
    fs.existsSync(path.join(folder, ".git")),
  );
  if (gitRoot !== -1) return ancestors.slice(0, gitRoot + 1);
  const workspaceRoot = ancestors.findIndex((folder) =>
    isWorkspaceRoot(host, folder),
  );
  return workspaceRoot === -1 ? [start] : ancestors.slice(0, workspaceRoot + 1);
}

function isWorkspaceRoot(host: DetectionHost, folder: string): boolean {
  if (host.fs.existsSync(host.path.join(folder, "pnpm-workspace.yaml"))) {
    return true;
  }
  const workspaces = readJsonObject(
    host,
    host.path.join(folder, "package.json"),
  )?.workspaces;
  return (
    Array.isArray(workspaces) ||
    (typeof workspaces === "object" &&
      workspaces !== null &&
      "packages" in workspaces &&
      Boolean(workspaces.packages))
  );
}

/**
 * The package manager that a `packageManager` field or a lockfile in
 * `folders` names, or null when none does. A `packageManager` field in any
 * folder wins over every lockfile. In each step the first folder wins.
 */
export function findPackageManagerMetadata(
  host: DetectionHost,
  folders: readonly string[],
): PackageManager | null {
  for (const folder of folders) {
    const field = readJsonObject(
      host,
      host.path.join(folder, "package.json"),
    )?.packageManager;
    const name = typeof field === "string" ? field.split("@", 1)[0] : "";
    const manager = PACKAGE_MANAGERS.find((known) => known === name);
    if (manager) return manager;
  }
  for (const folder of folders) {
    const match = LOCKFILES.find(([file]) =>
      host.fs.existsSync(host.path.join(folder, file)),
    );
    if (match) return match[1];
  }
  return null;
}

/**
 * The package manager of the project. `folders` comes from
 * `findProjectFolders`, and its first entry is the app. The order is:
 *
 * 1. A `packageManager` field in `package.json` in any of `folders`.
 * 2. A lockfile in any of `folders`.
 * 3. The `packageManager` key in design-kit.json in the app, which
 *    `init --package-manager` writes when the project has neither.
 * 4. npm.
 */
export function findPackageManager(
  host: DetectionHost,
  folders: readonly string[],
): PackageManager {
  const recorded = readJsonObject(
    host,
    host.path.join(folders[0]!, "design-kit.json"),
  )?.packageManager;
  return (
    findPackageManagerMetadata(host, folders) ??
    PACKAGE_MANAGERS.find((known) => known === recorded) ??
    "npm"
  );
}

/**
 * Reports whether the Yarn in `folders` is Yarn 1, in the order Corepack
 * uses. In each step the first folder wins:
 *
 * 1. A `packageManager` field such as `yarn@1.22.22` or `yarn@^4.0.0` names
 *    the major version.
 * 2. A `.yarnrc.yml` file means Yarn 2 or later.
 * 3. A `yarn.lock` file tells by its format.
 *
 * Without any of these it returns false, so a project counts as Yarn 1 only
 * when a file says so.
 */
export function findYarnClassic(
  host: DetectionHost,
  folders: readonly string[],
): boolean {
  const { fs, path } = host;
  for (const folder of folders) {
    const field = readJsonObject(
      host,
      path.join(folder, "package.json"),
    )?.packageManager;
    const major =
      typeof field === "string" ? /^yarn@[^\d]*(\d+)/.exec(field)?.[1] : null;
    if (major) return major === "1";
  }
  if (
    folders.some((folder) => fs.existsSync(path.join(folder, ".yarnrc.yml")))
  ) {
    return false;
  }
  for (const folder of folders) {
    const text = readText(host, path.join(folder, "yarn.lock"));
    if (text?.includes("# yarn lockfile v1")) return true;
    if (text?.includes("__metadata:")) return false;
  }
  return false;
}

/** The text of `file`, or undefined when it is missing or cannot be read. */
function readText(host: DetectionHost, file: string): string | undefined {
  try {
    return host.fs.existsSync(file)
      ? host.fs.readFileSync(file, "utf8")
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads a JSON object and returns undefined when the file is missing or cannot
 * be read. A syntax error still gives the parts that parse, unless `strict` is
 * set.
 */
export function readJsonObject(
  host: DetectionHost,
  file: string,
  options: { strict?: boolean } = {},
): Record<string, unknown> | undefined {
  const text = readText(host, file);
  if (text === undefined) return undefined;
  const errors: ParseError[] = [];
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true });
  return (!options.strict || errors.length === 0) &&
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
}
