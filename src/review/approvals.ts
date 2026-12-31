/** The approval files, and what Approve does to the app. */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, posix, relative, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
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
  listChanges,
  type PromoteDeps,
  type PromotedChange,
  type PromoteStep,
  runPromote,
} from "../cli/promote";
import { withFilesLock } from "../cli/recover";
import type { CommandResult, Diagnostic } from "../core/cli-types";
import type { DesignKitConfig } from "../core/config";
import { toPosixPath } from "../core/stories";
import {
  FileConflict,
  type FileTransaction,
  type RunCommand,
  sha256,
  withFileTransaction,
} from "../core/transaction";
import { LOADED_STORY } from "../vitest/story-coverage";
import {
  approvalPath,
  type FileChange,
  followChanges,
  formatApproval,
  hashSource,
  isAbout,
  isReviewed,
  parseApproval,
  placeOf,
  readApprovalFiles,
  updateApproval,
} from "./approval-file";
import { renameInQuestion } from "./choices";
import {
  type ApprovalFile,
  type ApprovalPlan,
  DESIGN_FILE_NAME,
  isReviewFile,
} from "./contract";
import { idAfterMove, renameInDesignFile } from "./design-ids";
import { changedFiles, missingTexts } from "./file-changes";
import type { ReviewItem } from "./items";
import { fileAt } from "./repository";
import { readReviewer } from "./reviewer";
import { createSourceReader, type ItemSources } from "./sources";
import { type FileEdit, planWithdrawalEdits } from "./withdrawals";

export interface ApprovalOptions {
  appDir: string;
  config: DesignKitConfig;
}

/** Everything in an approval file that the review knows before it runs. */
export type ApprovalRecord = Pick<
  ApprovalFile,
  "decisions" | "variations" | "devices" | "isThemed" | "waived"
>;

export type ApprovalOutcome =
  /** `item` is the id after the move. */
  | {
      ok: true;
      item: string;
      approval: ApprovalFile;
      /** Every file that the approval wrote or moved. */
      changes: FileChange[];
    }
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
  /** By item id. Each one is from a review. */
  approvals: Record<string, ApprovalFile>;
  /** The files of components that `promote` moved without a review. */
  promoted: ApprovalFile[];
  /** The bytes of every file, by path. */
  contents: ReadonlyMap<string, Buffer>;
  /** Ids of the items whose approval file is damaged. */
  unread: string[];
  problems: string[];
}> {
  const { approvals, contents, damaged } = await readApprovalFiles(appDir);
  return {
    approvals: Object.fromEntries(
      Object.entries(approvals).filter(([, approval]) => isReviewed(approval)),
    ),
    promoted: Object.values(approvals).filter(
      (approval) => !isReviewed(approval),
    ),
    contents,
    unread: damaged.map(({ file }) => posix.basename(file, ".json")),
    problems: damaged.map(({ message }) => message),
  };
}

/** Changes nothing. */
export async function planApproval(
  { appDir, config }: ApprovalOptions,
  item: ReviewItem,
  deps: ApprovalDeps = {},
): Promise<Omit<ApprovalPlan, "version">> {
  const start = await prepare(appDir, item, deps.runCommand);
  if (!start.ok) return { files: [], problem: start.error };
  const { project, component } = start;

  const files: ApprovalPlan["files"] = [];
  let id = item.id;
  if (component !== null) {
    const sources = await createSourceReader({ appDir, config }).read([item]);
    const found = sources[item.id];
    const problem =
      describeMissing(found) ?? describeUnseen(item, component, found?.files);
    if (problem) return { files: [], problem };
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
    if (result.moved.length > 0) {
      id = idAfterMove(item.id, {
        draft: displayPath(project.paths, project.paths.draft),
        ui: displayPath(project.paths, project.paths.ui),
      });
    }
    try {
      if (renameInDesigns(appDir, item.id, id) !== null)
        files.push({ path: DESIGN_FILE_NAME, change: "update" });
    } catch (error) {
      return { files: [], problem: messageOf(error) };
    }
    const { contents } = await readApprovalFiles(appDir);
    for (const { path } of renameInApprovals(appDir, contents, item.id, id))
      if (!files.some((file) => file.path === path))
        files.push({ path, change: "update" });
  }
  const path = approvalPath(id) ?? start.path;
  // An earlier approval of the same item may be in the list already.
  if (!files.some((file) => file.path === path)) {
    files.push({
      path,
      change: existsSync(join(appDir, path)) ? "update" : "create",
    });
  }
  const { contents } = await readApprovalFiles(appDir);
  const storyFile = files.find((file) => file.path === item.file)?.to;
  const deleted = findPromotionFiles(
    contents,
    storyFile ?? item.file,
    placeOf(appDir),
  )
    .map((old) => old.path)
    .filter((old) => old !== path);
  return {
    files: [
      ...files.filter((file) => !deleted.includes(file.path)),
      ...deleted.map((old) => ({ path: old, change: "delete" as const })),
    ],
    problem: null,
  };
}

/**
 * `promote` names its file without Storybook, so the name can differ from the
 * item's id. An approval takes its place.
 */
function findPromotionFiles(
  contents: ReadonlyMap<string, Buffer>,
  storyFile: string,
  place: string | null,
): { path: string; bytes: Buffer }[] {
  return [...contents].flatMap(([path, bytes]) => {
    const id = posix.basename(path, ".json");
    const found = parseApproval(bytes.toString("utf8"), id, place);
    return found.ok &&
      !isReviewed(found.approval) &&
      isAbout(found.approval, storyFile)
      ? [{ path, bytes }]
      : [];
  });
}

/**
 * Promotes a draft, gives its new id to design-review.json, and then writes the
 * approval file. A failure restores every file. The caller has checked that the review is complete.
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
    items: readonly ReviewItem[];
    /**
     * What the reviewer looked at, as in `ApprovalFile.files`. The approval stops
     * when a file differs.
     */
    reviewed: Record<string, string>;
    /**
     * What the reviewer read in the dialog. The approval stops when it would
     * change other code. The names of the review's own files follow the new id,
     * which only Storybook knows.
     */
    planned: ApprovalPlan["files"];
    /**
     * Runs right before the first file moves. A sentence for the reviewer stops
     * the approval. An approval that moves no file only has `confirm`.
     */
    beforeWrite?: () => Promise<string | null>;
    /**
     * Runs when every other file is in place, directly before the write of this
     * approval. `changes` has every file that the approval wrote or moved so
     * far. A sentence for the reviewer stops it.
     */
    confirm: (
      approval: ApprovalFile,
      changes: readonly FileChange[],
    ) => Promise<string | null>;
  },
  deps: ApprovalDeps = {},
): Promise<ApprovalOutcome> {
  const { appDir, item, record, reviewed, planned, listItems } = options;
  const onStep = (step: keyof typeof STEP_TEXTS) =>
    options.onStep(STEP_TEXTS[step]);
  try {
    const start = await prepare(appDir, item, deps.runCommand);
    if (!start.ok) return start;
    const { component, proposedBy, project } = start;
    // An edit of the approval file during the checks must stay.
    const { contents } = await readApprovalFiles(appDir);

    const reader = createSourceReader({ appDir, config: project.config });
    /** The item is at `file`, and every other item stays where it is. */
    const readFiles = async (file: string): Promise<Hashes> => {
      const moved = { ...item, file };
      const others = options.items.filter(({ id }) => id !== item.id);
      const sources = await reader.read([...others, moved]);
      const problem = describeMissing(sources[item.id]);
      if (problem)
        throw new CommandFailure(
          1,
          errorDiagnostic("approve.files-missing", problem),
        );
      return sources[item.id]?.files ?? {};
    };
    const place = placeOf(appDir);
    const replaced = contents.get(start.path);
    const createApproval = (
      id: string,
      storyFile: string,
      files: Hashes,
    ): ApprovalFile => ({
      schemaVersion: 1,
      item: id,
      name: item.name,
      proposedBy,
      approvedAt: new Date().toISOString(),
      ...record,
      decisions: record.decisions.map((decision) =>
        renameInQuestion(decision, item.id, id),
      ),
      storyFile,
      ...(id === item.id
        ? replaced && findMove(replaced, id, place)
        : { movedFrom: item.id }),
      files,
    });
    /**
     * Writes the approval of `files`. Nothing else runs between the last check
     * of the files and the write.
     */
    const finish = async (
      transaction: FileTransaction,
      id: string,
      storyFile: string,
      files: Hashes,
      when: string,
      moved: PromotedChange["moved"] = [],
    ): Promise<ApprovalFile> => {
      // The hash of an index file is not the one of its bytes.
      const seen = hashBytes(appDir, Object.keys(files));
      assertSame(files, await readFiles(storyFile), when);
      const approval = createApproval(id, storyFile, files);
      const path = approvalPath(id);
      if (path === null) throw new Error(badId(id));
      const designs = renameInDesigns(appDir, item.id, id);
      if (designs !== null)
        transaction.write(
          join(appDir, DESIGN_FILE_NAME),
          designs.text,
          designs.before,
        );
      const current = new Map(
        [...contents].map(([path, read]) => [
          path,
          transaction.writes.get(join(appDir, path)) ?? read,
        ]),
      );
      for (const { path, text, before } of renameInApprovals(
        appDir,
        current,
        item.id,
        id,
      ))
        transaction.write(join(appDir, path), text, before);
      const problem = await options.confirm(
        approval,
        listChanges({ transaction, moved }, appDir),
      );
      if (problem) {
        throw new CommandFailure(
          1,
          errorDiagnostic("approve.stopped", problem),
        );
      }
      assertSame(
        seen,
        hashBytes(appDir, Object.keys(files)),
        "during the approval",
      );
      transaction.assertReady();
      const file = join(appDir, path);
      transaction.write(
        file,
        formatApproval(approval, place),
        transaction.writes.get(file) ?? contents.get(path) ?? null,
      );
      for (const old of findPromotionFiles(contents, storyFile, place))
        if (old.path !== path)
          transaction.remove(
            join(appDir, old.path),
            transaction.writes.get(join(appDir, old.path)) ?? old.bytes,
          );
      return approval;
    };

    // A record that the reader would refuse must not cost the checks.
    formatApproval(createApproval(item.id, item.file, reviewed), place);

    if (component === null) {
      assertPlanned(planned, []);
      onStep("write");
      return await withFilesLock(appDir, "review", async (recovery, isHeld) => {
        const problem = describeFailure(recovery);
        if (problem !== null) return { ok: false, error: problem };
        return await withFileTransaction(
          [],
          async (transaction): Promise<ApprovalOutcome> => ({
            ok: true,
            item: item.id,
            approval: await finish(
              transaction,
              item.id,
              item.file,
              reviewed,
              "after the review",
            ),
            changes: listChanges({ transaction, moved: [] }, appDir),
          }),
          {
            journal: { appDir: project.paths.appDir, command: "review" },
            isHeld,
            ...deps.transaction,
          },
        );
      });
    }

    const unseen = describeUnseen(item, component, reviewed);
    if (unseen) return { ok: false, error: unseen };
    let expected = reviewed;
    let storyFile = item.file;
    let approval: ApprovalFile | undefined;
    let changes: FileChange[] = [];
    const result = await promote(
      appDir,
      component,
      {
        onStep,
        beforeMove: async () => {
          const problem = await options.beforeWrite?.();
          if (problem)
            throw new CommandFailure(
              1,
              errorDiagnostic("approve.stopped", problem),
            );
          assertSame(reviewed, await readFiles(item.file), "after the review");
        },
        afterMove: async (change) => {
          storyFile = movedPath(item.file, change);
          const moved = listChanges(change, appDir);
          assertPlanned(planned, moved);
          // Only the transaction may make a difference.
          expected = followChanges(reviewed, moved);
          assertSame(
            expected,
            await readFiles(storyFile),
            "during the approval",
          );
        },
        beforeCommit: async (change) => {
          let id = item.id;
          if (storyFile !== item.file) {
            onStep("index");
            id = await findMovedItem(
              storyFile,
              listItems,
              deps.indexTimeoutMs ?? INDEX_TIMEOUT_MS,
            );
          }
          onStep("write");
          // The checks take a while, and an agent may edit a file meanwhile.
          approval = await finish(
            change.transaction,
            id,
            storyFile,
            expected,
            "during the approval",
            change.moved,
          );
          changes = listChanges(change, appDir);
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
    return { ok: true, item: approval.item, approval, changes };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof FileConflict
          ? changedText(appDir, error, "approved")
          : messageOf(error),
    };
  }
}

/**
 * A second approval of a promoted draft replaces the one that moved it. A
 * comment that someone wrote before the move can still come later.
 */
function findMove(
  replaced: Buffer,
  item: string,
  place: string | null,
): Pick<ApprovalFile, "movedFrom" | "movedAt"> {
  const found = parseApproval(replaced.toString("utf8"), item, place);
  if (!found.ok || found.approval.movedFrom === undefined) return {};
  const { movedFrom, approvedAt, movedAt = approvedAt } = found.approval;
  return { movedFrom, movedAt };
}

/** As in `ApprovalFile.files`. */
type Hashes = Record<string, string>;

const movedPath = (from: string, { moved }: PromotedChange): string =>
  moved.find((move) => move.from === from)?.to ?? from;

/**
 * A story can show something else than the component beside it. Then nobody has
 * seen the file that the approval would move.
 */
function describeUnseen(
  { file }: ReviewItem,
  component: string,
  files: Hashes = {},
): string | null {
  const path = posix.join(posix.dirname(file), `${component}.tsx`);
  return Object.hasOwn(files, path)
    ? null
    : `${file} does not import ${path}, so the review does not show the component that Approve would move. Import it in the story, and review the item again.`;
}

/**
 * Without a file of another package, nobody saw the item as it will be. Without
 * the file behind an import in Sass or Less, no later edit of it would show.
 */
function describeMissing(found: ItemSources | undefined): string | null {
  const texts = [
    ...missingTexts(found?.missing, false),
    ...(found?.problems ?? []).map(({ text }) => text),
  ];
  return texts.length > 0 ? `${texts.join(". ")}.` : null;
}

/** Reads files without a look at what they import. */
export function hashBytes(appDir: string, files: readonly string[]): Hashes {
  return Object.fromEntries(
    files.flatMap((path) => {
      const file = fileAt(appDir, path);
      return file === null ? [] : [[path, hashSource(readFileSync(file))]];
    }),
  );
}

/** Someone can edit design-kit.json until the files move. */
function assertPlanned(
  planned: ApprovalPlan["files"],
  changes: readonly Pick<FileChange, "from" | "to">[],
): void {
  const listCode = (files: readonly Pick<FileChange, "from" | "to">[]) =>
    files
      .filter(({ from }) => !isReviewFile(from))
      .map(({ from, to }) => `${from} ${to}`)
      .sort();
  const listed = planned.map(({ path, to = path }) => ({ from: path, to }));
  if (isDeepStrictEqual(listCode(listed), listCode(changes))) return;
  throw new CommandFailure(
    1,
    errorDiagnostic(
      "approve.plan-changed",
      "Approve would now change other files than the ones in its list, so nothing was approved. Open the list again.",
    ),
  );
}

function assertSame(expected: Hashes, current: Hashes, when: string): void {
  const changed = changedFiles(expected, current);
  if (changed.length === 0) return;
  throw new CommandFailure(
    1,
    errorDiagnostic(
      "approve.files-changed",
      `${changed.join(", ")} changed ${when}, so nothing was approved. Review the item again.`,
    ),
  );
}

/** What Withdraw would do to the app's files. Changes nothing. */
export async function planWithdrawal(
  options: ApprovalOptions,
  item: Pick<ReviewItem, "file" | "kind">,
  approval: ApprovalFile,
): Promise<ApprovalPlan> {
  const failed = (problem: string) => ({ files: [], problem, version: "" });
  const path = approvalPath(approval.item);
  if (path === null) return failed(badId(approval.item));
  try {
    const { edits } = await planWithdrawalEdits(options, item, approval);
    return {
      version: versionOfEdits(edits),
      files: [
        ...edits.map((edit) => ({
          path: edit.path,
          change: "update" as const,
        })),
        { path, change: "delete" },
      ],
      problem: null,
    };
  } catch (error) {
    return failed(messageOf(error));
  }
}

/** It changes with the list of files in the dialog. */
const versionOfEdits = (edits: readonly FileEdit[]): string =>
  sha256(JSON.stringify(edits.map(({ path }) => path)));

/**
 * Deletes the approval file, unless it differs from `approval`, and takes back
 * the tag that belongs to it. `beforeCommit` saves the review that stays, and
 * gets the changes of the item's own files. When it fails, every file is back.
 * `plan` is the version from `planWithdrawal` that the person agreed to. Returns
 * why nothing was withdrawn, or null.
 */
export async function removeApproval(
  options: ApprovalOptions,
  item: Pick<ReviewItem, "file" | "kind">,
  approval: ApprovalFile,
  plan: string,
  beforeCommit: (changes: readonly FileChange[]) => Promise<void>,
): Promise<string | null> {
  const { appDir } = options;
  const path = approvalPath(approval.item);
  if (path === null) throw new Error(badId(approval.item));
  const file = join(appDir, path);
  try {
    return await withFilesLock(appDir, "review", async (recovery, isHeld) => {
      const problem = describeFailure(recovery);
      if (problem !== null) return problem;
      const bytes = existsSync(file) ? readFileSync(file) : null;
      const found = parseApproval(
        `${bytes ?? ""}`,
        approval.item,
        placeOf(appDir),
      );
      if (
        bytes === null ||
        !found.ok ||
        !isDeepStrictEqual(found.approval, approval)
      )
        return changedText(appDir, new FileConflict(file), "withdrawn");
      const { edits, changes } = await planWithdrawalEdits(
        options,
        item,
        approval,
      );
      if (versionOfEdits(edits) !== plan)
        return "Withdraw would now change other files than the ones in its list, so nothing was withdrawn. Open the list again.";
      await withFileTransaction(
        [],
        async (transaction) => {
          for (const { path, before, text } of edits)
            transaction.write(join(appDir, path), text, before);
          transaction.remove(file, bytes);
          transaction.assertReady();
          await beforeCommit(changes);
        },
        { journal: { appDir, command: "review" }, isHeld },
      );
      return null;
    });
  } catch (error) {
    return error instanceof FileConflict
      ? changedText(appDir, error, "withdrawn")
      : messageOf(error);
  }
}

/** Why the files are not ready for a change, or null. */
function describeFailure(recovery: readonly Diagnostic[]): string | null {
  const problem = recovery.find(({ severity }) => severity === "error");
  return problem ? `${problem.message} ${problem.fix}` : null;
}

function changedText(
  appDir: string,
  { path, copy }: FileConflict,
  what: "approved" | "withdrawn",
): string {
  const show = (file: string) => toPosixPath(relative(appDir, file));
  return `${show(path)} changed meanwhile, so nothing was ${what}.${copy === null ? "" : ` The file with that change is ${show(copy)}.`} Try again.`;
}

type Start =
  | {
      ok: true;
      proposedBy: string;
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
  if (item.otherFiles.length > 0) {
    return {
      ok: false,
      error: `${[item.file, ...item.otherFiles].join(" and ")} have stories with the same component id, and an approval covers only one story file. Put the stories in one file, or give the second file its own title.`,
    };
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

  const start = { ok: true, proposedBy: reviewer.name, project, path } as const;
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
    {
      ...{ runCommand: run, transaction, log },
      ...{ noAttach: true, isReviewed: true },
      ...hooks,
    },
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
          `Storybook does not list ${file} after the move, so Design-Kit undid the change.${problem}`,
        ),
      );
    }
    await sleep(Math.min(INDEX_POLL_MS, timeoutMs));
  }
}

/**
 * The text of design-review.json with the new id of a moved item, and the bytes
 * that it replaces. Null when the file does not name the old id.
 */
function renameInDesigns(
  appDir: string,
  from: string,
  to: string,
): { text: string; before: Buffer } | null {
  const file = join(appDir, DESIGN_FILE_NAME);
  if (from === to || !existsSync(file)) return null;
  const before = readFileSync(file);
  const text = before.toString("utf8");
  const result = renameInDesignFile(text, from, to);
  if (!result.ok) {
    throw new CommandFailure(
      1,
      errorDiagnostic("approve.design-id", result.error),
    );
  }
  return result.text === text ? null : { text: result.text, before };
}

/**
 * The approvals of other items also name the items of each decision. Without the
 * new id, the change would count as not built in the moved item.
 */
function renameInApprovals(
  appDir: string,
  contents: ReadonlyMap<string, Buffer>,
  from: string,
  to: string,
): { path: string; text: string; before: Buffer }[] {
  if (from === to) return [];
  const place = placeOf(appDir);
  return [...contents].flatMap(([path, before]) => {
    const parsed = parseApproval(
      before.toString("utf8"),
      posix.basename(path, ".json"),
      place,
    );
    if (
      !parsed.ok ||
      parsed.approval.item === from ||
      !parsed.approval.decisions.some(({ items }) => items.includes(from))
    )
      return [];
    const decisions = parsed.approval.decisions.map((decision) =>
      renameInQuestion(decision, from, to),
    );
    const text = updateApproval(
      before.toString("utf8"),
      { ...parsed.approval, decisions },
      place,
    );
    return [{ path, text, before }];
  });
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
