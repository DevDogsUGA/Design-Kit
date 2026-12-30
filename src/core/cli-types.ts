import type { Decision, DecisionLine } from "../gate/decide";

export type CommandName =
  | "init"
  | "add"
  | "promote"
  | "update"
  | "doctor"
  | "skill"
  | "review"
  | "gate"
  | "bundle"
  | "mcp";

/**
 * 0: finished, or nothing to do.
 * 1: a check failed.
 * 2: bad flag, bad config, unsupported project, or a missing value in a
 *    non-interactive run.
 * 3: an upstream command or download failed.
 * 4: a file the command must write already has different content.
 */
export type ExitCode = 0 | 1 | 2 | 3 | 4;

/**
 * Process exit code when the user cancels a prompt. The command stops without a
 * `CommandResult`, so this is not an `ExitCode`.
 */
export const CANCELLED_EXIT_CODE = 130;

export interface Diagnostic {
  /** Stable ID such as "promote.no-story". Renaming one is a breaking change. */
  id: string;
  /** "info" is no problem, and changes no exit code. */
  severity: "error" | "warning" | "info";
  message: string;
  file?: string;
  fix?: string;
}

/**
 * What `--json` prints. Paths are relative to the app directory and use forward
 * slashes.
 */
export interface CommandResult {
  command: CommandName;
  ok: boolean;
  exitCode: ExitCode;
  created: string[];
  updated: string[];
  moved: { from: string; to: string }[];
  deleted: string[];
  skipped: { path: string; reason: string }[];
  themeTokensAdded: string[];
  diagnostics: Diagnostic[];
  nextSteps: string[];
  /** Only from `gate`, when it compared two commits. */
  gate?: GateReport;
}

/** Exit code 1 without an error in `diagnostics` means that the review waits. */
export interface GateReport extends Pick<
  Decision,
  "state" | "text" | "problems" | "notes"
> {
  /** The commits that it compared. */
  base: string;
  head: string;
  /** The folders of the apps, from the root. "." is an app at the root. */
  apps: string[];
  /**
   * The components that the change adds or changes. An approval needs the hash.
   * It is null for one that nobody can approve.
   */
  items: (DecisionLine & { hash: string | null })[];
}

/** Flags that every command accepts, after the CLI has filled in defaults. */
export interface SharedCliOptions {
  /** Absolute app directory. */
  cwd: string;
  /** Accept defaults and never prompt. */
  yes: boolean;
  /** The CLI prints the result as JSON. Commands send every log to stderr. */
  json: boolean;
  /** Plan the changes and write nothing. False for commands without the flag. */
  dryRun: boolean;
}

export interface AddOptions extends SharedCliOptions {
  /**
   * shadcn names, namespaced names such as "@acme/button", addresses, or JSON
   * files such as "./button.json", which start at the app.
   */
  components: readonly string[];
  /** Also install the components that a registry story imports, as drafts. */
  withStoryDeps: boolean;
  /** False when the user passed --no-stories. */
  stories: boolean;
}

/**
 * Signature of `runAdd` in src/cli/add.ts. `init` takes one as an argument, so
 * init.ts never imports add.ts.
 *
 * It resolves for every outcome that has an exit code, including a failure it
 * rolled back, and it prints no result. The caller prints or merges it.
 */
export type RunAddFn = (options: AddOptions) => Promise<CommandResult>;
