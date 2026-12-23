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
 * Yarn 1 reads `--json` and `--yes` itself in `yarn exec`, but passes them on
 * in `yarn <bin>`.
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
      return options.yarnClassic ? "yarn" : "yarn exec";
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
    const fs = process.getBuiltinModule("node:fs");
    const path = process.getBuiltinModule("node:path");
    const root = path.resolve(appDir);
    const parsed = readJsonObject(fs, path.join(root, "design-kit.json"), {
      strict: true,
    });
    const recorded = parsed?.kitVersion;
    // Look for the package manager only when there is a notice to print.
    if (typeof recorded !== "string" || !kitDriftNotice(recorded)) return null;
    const prefix = localExecPrefix(...detectRunner(fs, path, root));
    return kitDriftNotice(recorded, KIT_VERSION, `${prefix} design-kit update`);
  } catch {
    return null;
  }
}

type Fs = ReturnType<typeof process.getBuiltinModule<"node:fs">>;
type Path = ReturnType<typeof process.getBuiltinModule<"node:path">>;

const LOCKFILES: readonly (readonly [string, PackageManager])[] = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
  ["npm-shrinkwrap.json", "npm"],
];

/**
 * The same rules as `detectPackageManager` and `isYarnClassic` in paths.ts,
 * which this module cannot import. tests/unit/package-manager.test.ts checks
 * that both give the same command.
 */
function detectRunner(
  fs: Fs,
  path: Path,
  appDir: string,
): [PackageManager, { yarnClassic: boolean }] {
  const folders = [appDir];
  let gitRoot: string | null = appDir;
  while (!fs.existsSync(path.join(gitRoot, ".git"))) {
    const parent = path.dirname(gitRoot);
    if (parent === gitRoot) {
      gitRoot = null;
      break;
    }
    gitRoot = parent;
  }
  while (gitRoot !== null && folders.at(-1) !== gitRoot) {
    folders.push(path.dirname(folders.at(-1)!));
  }

  const manifests = folders.map((folder) =>
    readJsonObject(fs, path.join(folder, "package.json")),
  );
  let packageManager: PackageManager | undefined;
  for (const manifest of manifests) {
    const field = manifest?.packageManager;
    const name = typeof field === "string" ? field.split("@", 1)[0] : undefined;
    if (
      name === "npm" ||
      name === "pnpm" ||
      name === "yarn" ||
      name === "bun"
    ) {
      packageManager = name;
      break;
    }
  }
  packageManager ??=
    folders
      .map(
        (folder) =>
          LOCKFILES.find(([file]) =>
            fs.existsSync(path.join(folder, file)),
          )?.[1],
      )
      .find((match) => match !== undefined) ?? "npm";
  if (packageManager !== "yarn")
    return [packageManager, { yarnClassic: false }];

  for (const [index, folder] of folders.entries()) {
    if (fs.existsSync(path.join(folder, ".yarnrc.yml"))) {
      return ["yarn", { yarnClassic: false }];
    }
    const field = manifests[index]?.packageManager;
    if (typeof field === "string" && field.startsWith("yarn@")) {
      return ["yarn", { yarnClassic: field.slice(5).split(".", 1)[0] === "1" }];
    }
    const lockfile = path.join(folder, "yarn.lock");
    if (fs.existsSync(lockfile)) {
      const text = fs.readFileSync(lockfile, "utf8");
      if (text.includes("# yarn lockfile v1")) {
        return ["yarn", { yarnClassic: true }];
      }
      if (text.includes("__metadata:")) return ["yarn", { yarnClassic: false }];
    }
  }
  return ["yarn", { yarnClassic: false }];
}

/** Like `readJson` in paths.ts. With `strict`, a syntax error gives undefined. */
function readJsonObject(
  fs: Fs,
  file: string,
  options: { strict?: boolean } = {},
): Record<string, unknown> | undefined {
  if (!fs.existsSync(file)) return undefined;
  const errors: ParseError[] = [];
  const parsed: unknown = parse(fs.readFileSync(file, "utf8"), errors, {
    allowTrailingComma: true,
  });
  return (!options.strict || errors.length === 0) &&
    typeof parsed === "object" &&
    parsed !== null &&
    !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
}
