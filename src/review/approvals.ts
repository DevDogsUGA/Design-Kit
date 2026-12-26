/** The approval files, and what Approve does to the app. */
import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  CommandFailure,
  displayPath,
  errorDiagnostic,
  isExcluded,
  loadProject,
  type Project,
} from "../cli/add";
import {
  findMissingTestSetup,
  type PromoteDeps,
  type PromotedChange,
  type PromoteStep,
  runPromote,
} from "../cli/promote";
import type { CommandResult } from "../core/cli-types";
import type { DesignKitConfig } from "../core/config";
import {
  type FileTransaction,
  type RunCommand,
  runCommand,
  withFileTransaction,
} from "../core/transaction";
import { LOADED_STORY } from "../vitest/story-coverage";
import {
  approvalPath,
  formatApproval,
  hashSource,
  parseApproval,
  readApprovalFiles,
} from "./approval-file";
import type { ApprovalFile, ApprovalPlan } from "./contract";
import type { ReviewItem } from "./items";
import { createSourceReader } from "./sources";

export interface ApprovalOptions {
  appDir: string;
  config: DesignKitConfig;
}

/** Everything in an approval file that the review knows before it runs. */
export type ApprovalRecord = Pick<
  ApprovalFile,
  "decisions" | "variations" | "waived"
>;

export type ApprovalOutcome =
  /** `item` is the id after the move. */
  | { ok: true; item: string; approval: ApprovalFile }
  | { ok: false; error: string; details?: string };

/** Replacements for child processes and waiting times in tests. */
export interface ApprovalDeps extends Pick<
  PromoteDeps,
  "runCommand" | "log" | "transaction"
> {
  /** How long Storybook may take to list a moved story. */
  indexTimeoutMs?: number;
}

const INDEX_TIMEOUT_MS = 30_000;
const INDEX_POLL_MS = 250;

const STEP_TEXTS = {
  move: "Moving the files",
  eslint: "Running ESLint",
  "story-tests": "Running the story tests",
  index: "Waiting for Storybook",
  write: "Writing the approval file",
} as const satisfies Record<PromoteStep | "index" | "write", string>;

/** Reads every approval file. A damaged one becomes a problem, not an error. */
export async function readApprovals(appDir: string): Promise<{
  /** By item id. */
  approvals: Record<string, ApprovalFile>;
  problems: string[];
}> {
  const { approvals, damaged } = await readApprovalFiles(appDir);
  return { approvals, problems: damaged.map(({ message }) => message) };
}

/** Changes nothing. */
export async function planApproval(
  { appDir }: ApprovalOptions,
  item: ReviewItem,
  deps: ApprovalDeps = {},
): Promise<ApprovalPlan> {
  const start = await prepare(appDir, item, deps.runCommand);
  if (!start.ok) return { files: [], problem: start.error };
  const { project, component } = start;

  const files: ApprovalPlan["files"] = [];
  let id = item.id;
  if (component !== null) {
    const result = await promote(appDir, component, { dryRun: true }, deps);
    if (!result.ok) return { files: [], problem: describe(result).error };
    // A dry run does not look for the test setup.
    const unavailable = findMissingTestSetup(project.paths);
    if (unavailable) {
      return {
        files: [],
        problem: [unavailable.message, unavailable.fix].join(" "),
      };
    }
    files.push(
      ...result.moved.map(({ from, to }) => ({
        path: from,
        change: "move" as const,
        to,
      })),
      ...result.updated.map((path) => ({ path, change: "update" as const })),
    );
    if (result.moved.length > 0) id = idAfterMove(item.id, project);
  }
  const path = approvalPath(id) ?? start.path;
  files.push({
    path,
    change: existsSync(join(appDir, path)) ? "update" : "create",
  });
  return { files, problem: null };
}

/**
 * Promotes a draft, and then writes the approval file. A failure restores every
 * file. The caller has checked that the review is complete.
 */
export async function runApproval(
  options: ApprovalOptions & {
    item: ReviewItem;
    record: ApprovalRecord;
    /** A short text for the reviewer, such as "Running the story tests". */
    onStep: (step: string) => void;
    /** The items after the move, from Storybook's new index. */
    listItems: () => Promise<ReviewItem[]>;
    /** Every item, because who owns a file depends on all of them. */
    items?: readonly ReviewItem[];
    /**
     * What the reviewer looked at: `ApprovalFile.files` of the item, and
     * `hashSource` of its story file. The approval stops when a file differs.
     */
    reviewed?: { files: Record<string, string>; story: string };
    /**
     * Runs after the checks and before anything is final. A sentence for the
     * reviewer stops the approval.
     */
    confirm?: () => Promise<string | null>;
  },
  deps: ApprovalDeps = {},
): Promise<ApprovalOutcome> {
  const { appDir, item, record, listItems } = options;
  const onStep = (step: keyof typeof STEP_TEXTS) =>
    options.onStep(STEP_TEXTS[step]);
  try {
    const start = await prepare(appDir, item, deps.runCommand);
    if (!start.ok) return start;
    const { component, approvedBy, project } = start;

    const reader = createSourceReader({ appDir, config: project.config });
    /** The item is at `file`, and every other item stays where it is. */
    const readVersion = async (file: string): Promise<Version> => {
      const moved = { ...item, file };
      const others = options.items?.filter(({ id }) => id !== item.id) ?? [];
      const sources = await reader.read([...others, moved]);
      return {
        files: sources[item.id]?.files ?? {},
        story: { path: file, hash: hashFile(appDir, file) },
      };
    };
    const createApproval = (
      id: string,
      { files, story }: Version,
    ): ApprovalFile => ({
      schemaVersion: 1,
      item: id,
      name: item.name,
      approvedBy,
      approvedAt: new Date().toISOString(),
      ...record,
      storyFile: story.path,
      files,
    });
    /**
     * Writes the approval of `version`. Nothing else runs between the last
     * check of the files and the write.
     */
    const finish = async (
      transaction: FileTransaction,
      id: string,
      version: Version,
    ): Promise<ApprovalFile> => {
      const problem = await options.confirm?.();
      if (problem) {
        throw new CommandFailure(
          1,
          errorDiagnostic("approve.stopped", problem),
        );
      }
      assertSame(version, rehash(appDir, version), "during the approval");
      const approval = createApproval(id, version);
      const path = approvalPath(id);
      if (path === null) throw new Error(badId(id));
      transaction.write(join(appDir, path), checkedText(approval));
      return approval;
    };

    const now = await readVersion(item.file);
    const reviewed: Version = options.reviewed
      ? {
          files: options.reviewed.files,
          story: { path: item.file, hash: options.reviewed.story },
        }
      : now;
    // A record that the reader would refuse must not cost the checks.
    checkedText(createApproval(item.id, reviewed));

    if (component === null) {
      onStep("write");
      assertSame(reviewed, now, "after the review");
      const approval = await withFileTransaction(
        [],
        (transaction) => finish(transaction, item.id, reviewed),
        {
          journal: { appDir: project.paths.appDir, command: "review" },
          ...deps.transaction,
        },
      );
      return { ok: true, item: item.id, approval };
    }

    let expected = reviewed;
    let approval: ApprovalFile | undefined;
    const result = await promote(
      appDir,
      component,
      {
        onStep,
        beforeMove: async () =>
          assertSame(
            reviewed,
            await readVersion(item.file),
            "after the review",
          ),
        afterMove: async (change) => {
          expected = afterMove(reviewed, change, appDir);
          assertSame(
            expected,
            await readVersion(expected.story.path),
            "during the approval",
          );
        },
        beforeCommit: async (change) => {
          const file = expected.story.path;
          let id = item.id;
          if (file !== item.file) {
            onStep("index");
            id = await findMovedItem(
              file,
              listItems,
              deps.indexTimeoutMs ?? INDEX_TIMEOUT_MS,
            );
          }
          onStep("write");
          // The checks take a while, and an agent may edit a file meanwhile.
          assertSame(expected, await readVersion(file), "during the approval");
          approval = await finish(change.transaction, id, expected);
        },
      },
      deps,
    );
    if (!result.ok) return { ok: false, ...describe(result) };
    if (!approval) {
      return {
        ok: false,
        error: `design-kit promote did not change ${component}, so nothing was approved. Reload the studio and try again.`,
      };
    }
    return { ok: true, item: approval.item, approval };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}

/** The files behind an approval at one moment. */
interface Version {
  /** As in `ApprovalFile.files`. */
  files: Record<string, string>;
  /** Null when there is no such file. */
  story: { path: string; hash: string | null };
}

/**
 * The reviewed version at its new place. Only the transaction may make a
 * difference, so the hashes come from what it wrote and not from the disk.
 */
function afterMove(
  { files, story }: Version,
  { moved, transaction }: PromotedChange,
  appDir: string,
): Version {
  const place = (from: string, hash: string | null) => {
    const path = moved.find((move) => move.from === from)?.to ?? from;
    const written = transaction.written(join(appDir, path));
    return { path, hash: written ? hashSource(written) : hash };
  };
  return {
    files: Object.fromEntries(
      Object.entries(files)
        .map(([from, hash]) => {
          const { path, hash: next } = place(from, hash);
          return [path, next ?? hash] as const;
        })
        // The source reader has this order too.
        .sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
    story: place(story.path, story.hash),
  };
}

/** Reads the same files again, without a look at what they import. */
function rehash(appDir: string, { files, story }: Version): Version {
  return {
    files: Object.fromEntries(
      Object.keys(files).flatMap((path) => {
        const hash = hashFile(appDir, path);
        return hash === null ? [] : [[path, hash]];
      }),
    ),
    story: { path: story.path, hash: hashFile(appDir, story.path) },
  };
}

function hashFile(appDir: string, path: string): string | null {
  const file = join(appDir, path);
  return existsSync(file) ? hashSource(readFileSync(file)) : null;
}

function assertSame(expected: Version, current: Version, when: string): void {
  const changed = new Set(changedFiles(expected.files, current.files));
  if (expected.story.hash !== current.story.hash) {
    changed.add(expected.story.path);
  }
  if (changed.size === 0) return;
  throw new CommandFailure(
    1,
    errorDiagnostic(
      "approve.files-changed",
      `${[...changed].sort().join(", ")} changed ${when}, so nothing was approved. Review the item again.`,
    ),
  );
}

/** The text of the file. Throws when the reader would refuse it. */
function checkedText(approval: ApprovalFile): string {
  const text = formatApproval(approval);
  const parsed = parseApproval(text, approval.item);
  if (parsed.ok) return text;
  throw new CommandFailure(
    1,
    errorDiagnostic(
      "approve.invalid",
      `The approval file would not be valid, so nothing was approved. ${parsed.reason}`,
    ),
  );
}

/** Deletes the file. Does nothing when there is none. */
export async function removeApproval(
  appDir: string,
  item: string,
): Promise<void> {
  const path = approvalPath(item);
  if (path === null) throw new Error(badId(item));
  await rm(join(appDir, path), { force: true });
}

/** Paths whose hash differs, or that only one of the two lists has. */
export function changedFiles(
  before: Record<string, string>,
  after: Record<string, string>,
): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((path) => before[path] !== after[path])
    .sort();
}

/** Git's user.name in the app, or a text that says how to set it. */
export async function readReviewer(
  appDir: string,
  run: RunCommand = runCommand,
): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  const { status, stdout, error } = await run("git", ["config", "user.name"], {
    cwd: appDir,
  });
  if (error) {
    return {
      ok: false,
      error: `Git did not start, so Design-Kit cannot read your name. ${error.message}`,
    };
  }
  const fix = 'Run git config --global user.name "Your Name".';
  const name = status === 0 ? stdout.trim() : "";
  if (name === "") return { ok: false, error: `Git has no user name. ${fix}` };
  // The approval file is public, so an address must not end up in it.
  if (/\S@\S/.test(name)) {
    return {
      ok: false,
      error: `Git's user.name holds an email address, and approval files never store one. ${fix}`,
    };
  }
  return { ok: true, name };
}

type Start =
  | {
      ok: true;
      approvedBy: string;
      project: Project;
      /** Name for `design-kit promote`, or null when nothing has to move. */
      component: string | null;
      /** Of the approval file, under the item's current id. */
      path: string;
    }
  | { ok: false; error: string };

/**
 * Checks what every approval needs. It reads the config again, because an
 * earlier approval may have changed it.
 */
async function prepare(
  appDir: string,
  item: ReviewItem,
  run?: RunCommand,
): Promise<Start> {
  const path = approvalPath(item.id);
  if (path === null) return { ok: false, error: badId(item.id) };
  if (!item.isBuilt) {
    return { ok: false, error: `${item.name} is not built yet.` };
  }
  const project = loadProject(appDir);
  if ("diagnostic" in project) {
    return { ok: false, error: project.diagnostic.message };
  }
  const { paths } = project;
  const story = join(paths.appDir, item.file);
  if (!existsSync(story)) {
    return {
      ok: false,
      error: `${item.file} does not exist. Reload the studio.`,
    };
  }
  const reviewer = await readReviewer(appDir, run);
  if (!reviewer.ok) return reviewer;

  const start = { ok: true, approvedBy: reviewer.name, project, path } as const;
  if (item.kind === "docs") return { ...start, component: null };
  const name = basename(story).replace(LOADED_STORY, "");
  if (dirname(story) === paths.draft) return { ...start, component: name };
  if (story.startsWith(paths.draft + sep)) {
    return {
      ok: false,
      error: `${item.file} is in a folder below ${displayPath(paths, paths.draft)}. "design-kit promote" moves only components directly in the draft folder, so move the component there first.`,
    };
  }
  const isListed =
    dirname(story) === paths.ui &&
    isExcluded(project, join(paths.ui, `${name}.tsx`));
  return { ...start, component: isListed ? name : null };
}

/** Runs the same code as `design-kit promote <component>`. */
function promote(
  appDir: string,
  component: string,
  {
    dryRun = false,
    ...hooks
  }: { dryRun?: boolean } & Pick<
    PromoteDeps,
    "onStep" | "beforeMove" | "afterMove" | "beforeCommit"
  >,
  { runCommand: run, transaction, log = () => {} }: ApprovalDeps,
): Promise<CommandResult> {
  return runPromote(
    {
      cwd: appDir,
      components: [component],
      withDeps: false,
      skipChecks: false,
      yes: true,
      json: true,
      dryRun,
    },
    { runCommand: run, transaction, log, noAttach: true, ...hooks },
  );
}

/** Storybook needs a moment to index a moved file, and may fail meanwhile. */
async function findMovedItem(
  file: string,
  listItems: () => Promise<ReviewItem[]>,
  timeoutMs: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let problem = "";
    try {
      const items = await listItems();
      const found = items.find(
        (item) => item.file === file && item.kind === "component",
      );
      if (found) return found.id;
    } catch (error) {
      problem = `\n${messageOf(error)}`;
    }
    if (Date.now() >= deadline) {
      throw new CommandFailure(
        3,
        errorDiagnostic(
          "approve.not-listed",
          `Storybook does not list ${file} after the move, so every file is back to its old state.${problem}`,
        ),
      );
    }
    await sleep(Math.min(INDEX_POLL_MS, timeoutMs));
  }
}

/**
 * The likely id after a move. Storybook makes an id from the path unless the
 * story sets a title or an id. Only its next index has the real one.
 */
function idAfterMove(id: string, { paths }: Project): string {
  const draft = displayPath(paths, paths.draft).split("/");
  const ui = displayPath(paths, paths.ui).split("/");
  let shared = 0;
  while (draft[shared] !== undefined && draft[shared] === ui[shared]) {
    shared += 1;
  }
  const slug = (parts: string[]) =>
    parts
      .slice(shared)
      .join("-")
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{N}]+/gu, "-");
  const from = `${slug(draft)}-`;
  const at = `-${id}`.indexOf(`-${from}`);
  return from === "-" || at === -1
    ? id
    : id.slice(0, at) +
        (slug(ui) && `${slug(ui)}-`) +
        id.slice(at + from.length);
}

/** Splits a refusal into sentences for the reviewer and a command's output. */
function describe({ diagnostics }: CommandResult): {
  error: string;
  details?: string;
} {
  // The reviewer must also hear about an edit that the rollback left alone.
  const errors = diagnostics.filter(
    ({ id, severity }) => severity === "error" || id === "promote.file-kept",
  );
  const details = errors
    .map(({ message }) => message.split("\n").slice(1).join("\n"))
    .filter(Boolean)
    .join("\n");
  return {
    error: errors
      .flatMap(({ message, fix }) => [message.split("\n", 1)[0], fix])
      .filter(Boolean)
      .join(" "),
    ...(details && { details }),
  };
}

function badId(item: string): string {
  return `${JSON.stringify(item)} is not a Storybook component id.`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
