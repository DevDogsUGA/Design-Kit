import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { parse, type ParseError } from "jsonc-parser";
import semver from "semver";
import { CONFIG_FILE_NAME } from "./config";
import {
  detectPackageManager,
  formatDesignKitCommand,
  type PackageManager,
} from "./paths";
import { KIT_VERSION, kitDriftNotice } from "./version";

/**
 * Update notices for the CLI. Nothing here writes to stdout, because stdout
 * belongs to the command result. Nothing here throws on a network or disk
 * error, because a missing notice must not stop a command.
 */

const PACKAGE_NAME = "@devdogsuga/design-kit";
const LATEST_URL = `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;
const CACHE_LIFETIME_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 1500;

/** Process state that decides whether a command may prompt. Tests replace it. */
export interface TerminalState {
  env?: NodeJS.ProcessEnv;
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
}

/** The user pressed Ctrl+C in a prompt. The CLI exits 130. */
export class PromptCancelledError extends Error {
  override name = "PromptCancelledError";

  constructor() {
    super("Cancelled.");
  }
}

/** Reports whether a command may ask a question. */
export function isInteractive(
  options: { yes: boolean; json: boolean },
  terminal: TerminalState = {},
): boolean {
  const { env = process.env } = terminal;
  return (
    !options.yes &&
    !options.json &&
    !env.CI &&
    (terminal.stdinIsTTY ?? Boolean(process.stdin.isTTY)) &&
    (terminal.stdoutIsTTY ?? Boolean(process.stdout.isTTY))
  );
}

export interface LocalDrift {
  /** True when `recordedVersion` is older than `installedVersion`. */
  drifted: boolean;
  /** `kitVersion` in design-kit.json, or null when it cannot be read. */
  recordedVersion: string | null;
  installedVersion: string;
  notice: string | null;
}

/**
 * Compares `kitVersion` in design-kit.json with the installed package. It uses
 * no network. It reads the package manager files only when the version is
 * behind, for the command in the notice. With DESIGN_KIT_NO_UPDATE_CHECK=1 it
 * reads nothing and reports no drift.
 */
export function checkLocalDrift(
  appDir: string,
  options: { env?: NodeJS.ProcessEnv; installedVersion?: string } = {},
): LocalDrift {
  const { env = process.env, installedVersion = KIT_VERSION } = options;
  const recordedVersion =
    env.DESIGN_KIT_NO_UPDATE_CHECK === "1" ? null : readKitVersion(appDir);
  let notice =
    recordedVersion === null
      ? null
      : kitDriftNotice(recordedVersion, installedVersion);
  if (recordedVersion !== null && notice !== null) {
    try {
      notice = kitDriftNotice(
        recordedVersion,
        installedVersion,
        formatDesignKitCommand(appDir, "update"),
      );
    } catch {
      // Keep the notice with the npm command.
    }
  }
  return {
    drifted: notice !== null,
    recordedVersion,
    installedVersion,
    notice,
  };
}

function readKitVersion(appDir: string): string | null {
  try {
    const errors: ParseError[] = [];
    const parsed: unknown = parse(
      readFileSync(join(appDir, CONFIG_FILE_NAME), "utf8"),
      errors,
      { allowTrailingComma: true },
    );
    if (errors.length > 0 || typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const { kitVersion } = parsed as { kitVersion?: unknown };
    return typeof kitVersion === "string" ? kitVersion : null;
  } catch {
    return null;
  }
}

export interface NpmLatestOptions {
  /** App directory. It decides which package manager the notice names. */
  appDir?: string;
  packageManager?: PackageManager;
  /** Folder that holds update-check.json. */
  cacheDir?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  installedVersion?: string;
  env?: NodeJS.ProcessEnv;
  stdinIsTTY?: boolean;
  now?: () => number;
}

/**
 * Returns a one-line notice when npm has a newer Design-Kit, or null. It asks
 * the registry at most once in 24 hours. It skips the check in CI, when stdin
 * is not a terminal, and with DESIGN_KIT_NO_UPDATE_CHECK=1.
 */
export async function checkNpmLatest(
  options: NpmLatestOptions = {},
): Promise<string | null> {
  const {
    env = process.env,
    appDir = process.cwd(),
    installedVersion = KIT_VERSION,
    now = Date.now,
  } = options;
  const stdinIsTTY = options.stdinIsTTY ?? Boolean(process.stdin.isTTY);
  if (env.CI || env.DESIGN_KIT_NO_UPDATE_CHECK === "1" || !stdinIsTTY) {
    return null;
  }

  try {
    const cacheFile = join(
      options.cacheDir ?? defaultCacheDir(env),
      "update-check.json",
    );
    let latest = readCache(cacheFile, now());
    if (latest === undefined) {
      latest = await fetchLatest(
        options.fetchImpl ?? fetch,
        options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      );
      writeCache(cacheFile, { checkedAt: now(), latest });
    }
    if (!latest || !semver.gt(latest, installedVersion)) return null;
    const command = upgradeCommand(
      options.packageManager ?? detectPackageManager(appDir),
    );
    return `Design-Kit ${latest} is available, and ${installedVersion} is installed. Run "${command}".`;
  } catch {
    return null;
  }
}

/** The command that installs the newest Design-Kit. */
export function upgradeCommand(packageManager: PackageManager): string {
  const install = {
    npm: "npm install -D",
    pnpm: "pnpm add -D",
    yarn: "yarn add -D",
    bun: "bun add -d",
  }[packageManager];
  return `${install} ${PACKAGE_NAME}@latest`;
}

function defaultCacheDir(env: NodeJS.ProcessEnv): string {
  // The XDG specification says to ignore a relative path.
  const base =
    env.XDG_CACHE_HOME && isAbsolute(env.XDG_CACHE_HOME)
      ? env.XDG_CACHE_HOME
      : join(homedir(), ".cache");
  return join(base, "design-kit");
}

interface UpdateCache {
  /** Milliseconds since the epoch. */
  checkedAt: number;
  /** Null when npm has no release of the package. */
  latest: string | null;
}

/** Returns undefined when the registry must be asked again. */
function readCache(file: string, now: number): string | null | undefined {
  try {
    const { checkedAt, latest } = JSON.parse(
      readFileSync(file, "utf8"),
    ) as Partial<UpdateCache>;
    const age = now - (checkedAt ?? NaN);
    // A timestamp in the future comes from a clock change.
    if (!(age >= 0 && age < CACHE_LIFETIME_MS)) return undefined;
    return latest === null || semver.valid(latest) ? latest : undefined;
  } catch {
    return undefined;
  }
}

function writeCache(file: string, cache: UpdateCache): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(cache)}\n`);
  } catch {
    // The next run asks the registry again.
  }
}

async function fetchLatest(
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<string | null> {
  const response = await fetchImpl(LATEST_URL, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`npm answered ${response.status}.`);
  const { version } = (await response.json()) as { version?: unknown };
  const latest = semver.valid(typeof version === "string" ? version : null);
  if (!latest) throw new Error("npm sent no version.");
  return latest;
}

export type ConfirmFn = (options: {
  message: string;
  initialValue: boolean;
}) => Promise<boolean | symbol>;

export interface PromptUpgradeOptions extends TerminalState {
  notice: string;
  yes: boolean;
  json: boolean;
  confirm?: ConfirmFn;
  stderr?: (text: string) => void;
}

/**
 * Prints the notice to stderr. On an interactive terminal it then asks once
 * whether to run the update, and returns the answer. Cancelling means No. In
 * every other case it returns false without reading stdin.
 */
export async function maybePromptUpgrade(
  options: PromptUpgradeOptions,
): Promise<boolean> {
  const { notice, confirm = confirmOnStderr } = options;
  const stderr =
    options.stderr ?? ((text: string) => void process.stderr.write(text));
  stderr(`${notice}\n`);
  if (!isInteractive(options, options)) return false;
  return (
    (await confirm({
      message: 'Run "design-kit update" now?',
      initialValue: false,
    })) === true
  );
}

const confirmOnStderr: ConfirmFn = async (options) => {
  const { confirm } = await import("@clack/prompts");
  return confirm({ ...options, output: promptOutput() });
};

/** Prompts go to stderr, unless the user redirected it and could not see them. */
export function promptOutput(): NodeJS.WriteStream {
  return process.stderr.isTTY ? process.stderr : process.stdout;
}
