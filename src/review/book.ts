/**
 * The one writer of a review. It reads the app, applies the rules, and answers
 * the studio. A later MCP server uses the same book as an agent.
 */
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type DesignKitConfig, readDesignKitConfig } from "../core/config";
import { type RunCommand, runCommand, sha256 } from "../core/transaction";
import type { ColorScheme } from "../theme/types";
import {
  type Actor,
  affectedItems,
  applyAction,
  type BookAction,
  keepApproval,
  moveSources,
  refuseActor,
  renameItem,
  type SavedAction,
} from "./actions";
import { hashSource } from "./approval-file";
import {
  type ApprovalOutcome,
  planApproval,
  readApprovals,
  readReviewer as readGitReviewer,
  removeApproval,
  runApproval,
} from "./approvals";
import type {
  ActionResult,
  ApprovalPlan,
  ReviewAction,
  ReviewState,
} from "./contract";
import { createDesignFileReader } from "./design-file";
import { placeDesigns } from "./designs";
import { listItems, type ReviewItem } from "./items";
import { hashWithoutFolders, type MovedSource } from "./moves";
import { type Device, type DeviceSize, mergeDevices } from "./project";
import {
  createReview,
  describeReview,
  type Facts,
  type ItemFacts,
  recordApproval,
  type Review,
} from "./rules";
import { createSourceReader, type ItemSources } from "./sources";
import { createReviewStore, type StoredReview } from "./store";

const REVIEWER_AGE_MS = 10_000;
/** How long Storybook may take to list a story file that a failure put back. */
const RETURN_TIMEOUT_MS = 10_000;
const RETURN_POLL_MS = 100;

export type { Actor } from "./actions";

export interface ReviewBook {
  /** The items and sizes for `GET /api/project`. */
  readProject: () => Promise<{
    items: ReviewItem[];
    devices: Record<Device, DeviceSize>;
  }>;
  /** An agent does not see the drafts of the reviewer. */
  readState: (actor?: Actor) => Promise<ReviewState>;
  /** Resolves when the action is saved. An approval can take minutes. */
  act: (action: ReviewAction, actor: Actor) => Promise<ActionResult>;
  /** An agent says that a sent change is in the code. */
  markAddressed: (
    change: { decision: string; text: string },
    agent: string,
  ) => Promise<ActionResult>;
  /** Null for an item that does not exist. */
  planApproval: (item: string) => Promise<ApprovalPlan | null>;
  /** Waits for the action or approval that is running. */
  close: () => Promise<void>;
}

/** The functions that read and write the app's files. Tests replace them. */
export interface AppFiles {
  createSourceReader: typeof createSourceReader;
  readApprovals: typeof readApprovals;
  planApproval: typeof planApproval;
  runApproval: typeof runApproval;
  removeApproval: typeof removeApproval;
}

const APP_FILES: AppFiles = {
  createSourceReader,
  readApprovals,
  planApproval,
  runApproval,
  removeApproval,
};

export interface ReviewBookOptions {
  appDir: string;
  config: DesignKitConfig;
  colorSchemes: readonly ColorScheme[];
  /** Storybook's index.json. */
  readIndex: () => Promise<unknown>;
  files?: AppFiles;
  runCommand?: RunCommand;
}

/** Everything that one request read. */
interface Snapshot {
  facts: Facts;
  config: DesignKitConfig;
  reviewer: string | null;
  /** Changes with every file behind the facts. */
  fingerprint: string;
  problems: string[];
}

interface Current {
  snapshot: Snapshot;
  stored: StoredReview;
  review: Review;
  state: ReviewState;
}

export function createReviewBook(options: ReviewBookOptions): ReviewBook {
  const { appDir, colorSchemes, readIndex, files = APP_FILES } = options;
  const store = createReviewStore(appDir);
  const readDesigns = createDesignFileReader(appDir);
  const readReviewer = createReviewerReader(
    appDir,
    options.runCommand ?? runCommand,
  );
  const hashStory = createStoryHasher(appDir);
  const config = createConfigReader(appDir, options.config);
  let sources = files.createSourceReader({ appDir, config: options.config });
  let sourcesConfig = options.config;

  // A page can stay open while the studio restarts, so numbers never repeat.
  let revision = Date.now();
  let lastFingerprint = "";
  let approving: ReviewState["approving"] = null;
  /**
   * What the app looked like when the approval began. It moves files, and until
   * it ends the app is in a state that means nothing for a review.
   */
  let frozen: Snapshot | null = null;
  let approval: Promise<unknown> = Promise.resolve();

  // ---- One job at a time

  let queue: Promise<unknown> = Promise.resolve();
  function enqueue<T>(job: () => Promise<T>): Promise<T> {
    const result = queue.then(job);
    queue = result.catch(() => {});
    return result;
  }
  let reading: Promise<Current> | null = null;
  /** Requests that arrive together share one answer. */
  function readCurrent(): Promise<Current> {
    reading ??= enqueue(refresh).finally(() => {
      reading = null;
    });
    return reading;
  }

  // ---- Reading

  async function placeItems(paths: DesignKitConfig["paths"]) {
    const [index, designs] = await Promise.all([readIndex(), readDesigns()]);
    return {
      ...placeDesigns(listItems(index, paths), designs.file),
      designProblem: designs.problem,
    };
  }

  const readItems = async () => (await placeItems(config().config.paths)).items;

  async function takeSnapshot(): Promise<Snapshot> {
    const { config: current, problem: configProblem } = config();
    if (current !== sourcesConfig) {
      sources = files.createSourceReader({ appDir, config: current });
      sourcesConfig = current;
    }
    const [placed, found, reviewer] = await Promise.all([
      placeItems(current.paths),
      files.readApprovals(appDir),
      readReviewer(),
    ]);
    const [read, stories] = await Promise.all([
      sources.read(placed.items),
      Promise.all(placed.items.map(({ file }) => hashStory(file))),
    ]);
    const facts: Facts = {
      items: placed.items,
      designs: placed.designs,
      decisions: placed.decisions,
      sources: Object.fromEntries(
        placed.items.map((item, index) => [
          item.id,
          describeSources(read[item.id], stories[index] ?? ""),
        ]),
      ),
      approvals: found.approvals,
      devices: mergeDevices(current.review?.breakpoints),
      colorSchemes,
      hasValidDesigns: placed.designProblem === null,
    };
    return {
      facts,
      config: current,
      reviewer,
      fingerprint: JSON.stringify(facts),
      problems: [
        ...(configProblem === null ? [] : [configProblem]),
        ...(placed.designProblem === null ? [] : [placed.designProblem]),
        ...placed.problems,
        ...found.problems,
      ],
    };
  }

  async function refresh(): Promise<Current> {
    const snapshot = frozen ?? (await takeSnapshot());
    return publish(snapshot, await store.read());
  }

  /** Gives the state its revision, which grows when anything changed. */
  function publish(snapshot: Snapshot, stored: StoredReview): Current {
    const review = createReview(snapshot.facts, stored.saved);
    const content: Omit<ReviewState, "revision"> = {
      reviewer: snapshot.reviewer,
      ...describeReview(review),
      approving,
      problems: [...snapshot.problems, ...stored.problems],
    };
    const fingerprint = JSON.stringify(content) + snapshot.fingerprint;
    if (fingerprint !== lastFingerprint) {
      lastFingerprint = fingerprint;
      revision++;
    }
    return { snapshot, stored, review, state: { revision, ...content } };
  }

  // ---- Actions

  const fail = (
    { state }: Current,
    error: string,
    details?: string,
  ): ActionResult => ({
    ok: false,
    error,
    ...(details !== undefined && { details }),
    state,
  });

  async function run(action: BookAction, actor: Actor): Promise<ActionResult> {
    const refusal = refuseActor(actor, action);
    if (refusal !== null) return fail(await readCurrent(), refusal);
    switch (action.type) {
      case "approve":
        return approve(action.item);
      case "withdraw":
        return enqueue(() => withdraw(action.item));
      default:
        return enqueue(() => save(action, actor));
    }
  }

  async function save(
    action: SavedAction,
    actor: Actor,
  ): Promise<ActionResult> {
    const current = await refresh();
    const busy = refuseDuringApproval(current.review, action);
    if (busy !== null) return fail(current, busy);
    let error: string | null = null;
    const stored = await store.update((saved) => {
      // Another studio may have written since the state was read.
      const change = applyAction(
        createReview(current.snapshot.facts, saved),
        action,
        actor,
        Date.now(),
      );
      if (change.ok) return change.saved;
      error = change.error;
      return saved;
    });
    const next = publish(current.snapshot, stored);
    return error === null ? { ok: true, state: next.state } : fail(next, error);
  }

  function refuseDuringApproval(
    review: Review,
    action: SavedAction,
  ): string | null {
    if (!approving) return null;
    const name = review.item(approving.item)?.name ?? approving.item;
    // The files are moving, so a preview can fail for no reason of its own.
    if (action.type === "report-checks")
      return `The approval of ${name} is running. Report the checks again after it.`;
    return affectedItems(review, action).has(approving.item)
      ? `The approval of ${name} is running. Try again after it.`
      : null;
  }

  async function approve(id: string): Promise<ActionResult> {
    const begun = await enqueue(() => beginApproval(id));
    if ("result" in begun) return begun.result;
    const { item, current, users, unlock } = begun;
    const { facts, config: approvedConfig } = current.snapshot;
    const work = files
      .runApproval({
        appDir,
        config: approvedConfig,
        item,
        record: recordApproval(current.review, id),
        onStep: (step) => {
          approving = { item: id, step };
        },
        listItems: readItems,
      })
      .catch((error: unknown): ApprovalOutcome => ({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    const finished = work.then(async (outcome) => {
      if (!outcome.ok) await waitForReturn(item);
      return enqueue(async (): Promise<ActionResult> => {
        approving = null;
        frozen = null;
        await unlock();
        if (outcome.ok && outcome.item !== id)
          await store.update((saved) => renameItem(saved, id, outcome.item));
        // Storybook can still have an error after the files moved. The reviewer
        // must hear how the approval ended, and not about Storybook.
        const next = await refreshAfterMove(current, users).catch(async () =>
          publish(
            outcome.ok
              ? {
                  ...current.snapshot,
                  facts: {
                    ...facts,
                    approvals: {
                      ...facts.approvals,
                      [outcome.item]: outcome.approval,
                    },
                  },
                }
              : current.snapshot,
            await store.read(),
          ),
        );
        return outcome.ok
          ? { ok: true, state: next.state, item: outcome.item }
          : fail(next, outcome.error, outcome.details);
      });
    });
    approval = finished.catch(() => {});
    return finished;
  }

  /**
   * A failed approval moves the files back. Until Storybook lists the story
   * again, the item would be missing from the review.
   */
  async function waitForReturn({ id, file }: ReviewItem): Promise<void> {
    const deadline = Date.now() + RETURN_TIMEOUT_MS;
    while (existsSync(join(appDir, file)) && Date.now() < deadline) {
      const items = await readItems().catch(() => []);
      if (items.some((item) => item.id === id && item.file === file)) return;
      await sleep(RETURN_POLL_MS);
    }
  }

  /** Every item that uses this one, with a hash that a move does not change. */
  async function hashUsers(
    { review: { facts, graph } }: Current,
    id: string,
  ): Promise<Map<string, string>> {
    const using = graph.withUsers([id]);
    const hashes = await Promise.all(
      facts.items.map(async (item) => {
        const source = facts.sources[item.id];
        return item.id === id || !source || !using.has(item.id)
          ? null
          : ([
              item.id,
              await hashWithoutFolders(appDir, item, source),
            ] as const);
      }),
    );
    return new Map(
      hashes.flatMap((entry) =>
        entry?.[1] ? [[entry[0], entry[1]] as const] : [],
      ),
    );
  }

  /** Reads the app, and keeps the review of items that only got a new import. */
  async function refreshAfterMove(
    before: Current,
    users: Map<string, string>,
  ): Promise<Current> {
    const next = await refresh();
    const { items, sources: now } = next.snapshot.facts;
    const moved: Record<string, MovedSource> = {};
    for (const item of items) {
      const from = before.snapshot.facts.sources[item.id];
      const to = now[item.id];
      const hash = users.get(item.id);
      if (!hash || !from || !to || from.checkedSource === to.checkedSource)
        continue;
      if ((await hashWithoutFolders(appDir, item, to)) === hash)
        moved[item.id] = { from, to };
    }
    if (Object.keys(moved).length === 0) return next;
    return publish(
      next.snapshot,
      await store.update((saved) => moveSources(saved, moved)),
    );
  }

  async function beginApproval(id: string): Promise<
    | { result: ActionResult }
    | {
        item: ReviewItem;
        current: Current;
        users: Map<string, string>;
        unlock: () => Promise<void>;
      }
  > {
    const current = await refresh();
    const { review } = current;
    const item = review.item(id);
    if (!item) return { result: fail(current, `There is no item "${id}".`) };
    if (approving)
      return {
        result: fail(
          current,
          `The approval of ${review.item(approving.item)?.name ?? approving.item} is running. Only one approval can run at a time.`,
        ),
      };
    const { status, missing } = review.review(id);
    if (status === "approved")
      return { result: fail(current, `${item.name} is already approved.`) };
    if (missing.length > 0)
      return {
        result: fail(
          current,
          `${item.name} is not ready. ${missing.map(({ text }) => text).join(" ")}`,
        ),
      };
    const users = await hashUsers(current, id);
    const unlock = await store.lockApproval(id);
    if (!unlock)
      return {
        result: fail(
          current,
          "Another studio runs an approval in this app. Wait until it ends. If no other studio runs, delete the folder .design-kit/approval-lock.",
        ),
      };
    approving = { item: id, step: "Starting" };
    frozen = current.snapshot;
    return { item, current, users, unlock };
  }

  async function withdraw(id: string): Promise<ActionResult> {
    const current = await refresh();
    const { review, snapshot } = current;
    const item = review.item(id);
    if (!item) return fail(current, `There is no item "${id}".`);
    if (approving)
      return fail(current, "An approval is running. Try again after it.");
    if (!Object.hasOwn(snapshot.facts.approvals, id))
      return fail(current, `${item.name} has no approval to withdraw.`);
    // First, so that a failure loses nothing.
    await store.update((saved) =>
      keepApproval(createReview(snapshot.facts, saved), id, Date.now()),
    );
    await files.removeApproval(appDir, id);
    return { ok: true, state: (await refresh()).state };
  }

  return {
    readProject: async () => {
      const { facts } = (await readCurrent()).snapshot;
      return { items: [...facts.items], devices: facts.devices };
    },
    readState: async (actor = { role: "reviewer" }) => {
      const { state } = await readCurrent();
      return actor.role === "agent" ? withoutDrafts(state) : state;
    },
    act: async (action, actor) => hideDrafts(await run(action, actor), actor),
    markAddressed: async ({ decision, text }, name) => {
      const actor: Actor = { role: "agent", name };
      return hideDrafts(
        await run({ type: "mark-addressed", decision, text }, actor),
        actor,
      );
    },
    planApproval: async (id) => {
      const { review, snapshot } = await readCurrent();
      const item = review.item(id);
      if (!item) return null;
      if (approving)
        return {
          files: [],
          problem: "An approval is running. Try again after it.",
        };
      return files.planApproval({ appDir, config: snapshot.config }, item);
    },
    close: async () => {
      await approval;
      await queue;
    },
  };
}

/** Only the reviewer sees a choice and its change before the change is sent. */
function withoutDrafts(state: ReviewState): ReviewState {
  const changes = state.changes.filter((change) => change.state !== "draft");
  const sent = new Set(changes.map(({ decision }) => decision));
  return {
    ...state,
    decisions: state.decisions.map((decision) =>
      sent.has(decision.id)
        ? decision
        : { ...decision, choice: null, isSettled: false },
    ),
    changes,
    items: Object.fromEntries(
      Object.entries(state.items).map(([id, item]) => [
        id,
        { ...item, changes: item.changes.filter((other) => sent.has(other)) },
      ]),
    ),
  };
}

function hideDrafts(result: ActionResult, actor: Actor): ActionResult {
  return actor.role === "agent"
    ? { ...result, state: withoutDrafts(result.state) }
    : result;
}

/**
 * The approval file does not list the story file, because a new story shows as a
 * new variation. A check still depends on it.
 */
function describeSources(
  sources: ItemSources | undefined,
  story: string,
): ItemFacts {
  const { files, uses } = sources ?? { files: {}, uses: [] };
  const entries = Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1));
  return {
    uses,
    files,
    source: sha256(JSON.stringify(entries)),
    checkedSource: sha256(JSON.stringify([entries, story])),
  };
}

/** Reads design-kit.json again when it changed. An approval can change it. */
function createConfigReader(appDir: string, first: DesignKitConfig) {
  let last = first;
  let text = JSON.stringify(first);
  return (): { config: DesignKitConfig; problem: string | null } => {
    try {
      const next = readDesignKitConfig(appDir);
      const nextText = JSON.stringify(next);
      if (nextText !== text) [last, text] = [next, nextText];
      return { config: last, problem: null };
    } catch (error) {
      return {
        config: last,
        problem: error instanceof Error ? error.message : String(error),
      };
    }
  };
}

/** Hashes story files. Unchanged files come from a cache. */
function createStoryHasher(appDir: string) {
  const known = new Map<string, { version: string; hash: string }>();
  return async (file: string): Promise<string> => {
    try {
      const path = join(appDir, file);
      const { mtimeMs, ctimeMs, size } = await stat(path);
      const version = `${mtimeMs} ${ctimeMs} ${size}`;
      const before = known.get(file);
      if (before?.version === version) return before.hash;
      const hash = hashSource(await readFile(path));
      known.set(file, { version, hash });
      return hash;
    } catch {
      // Storybook can still list a story file that is gone.
      return "";
    }
  };
}

/** Git's user.name. It is asked for again, because the reviewer can set it. */
function createReviewerReader(appDir: string, run: RunCommand) {
  let known: { name: string | null; at: number } | null = null;
  return async (): Promise<string | null> => {
    if (known && Date.now() - known.at < REVIEWER_AGE_MS) return known.name;
    const reviewer = await readGitReviewer(appDir, run);
    const name = reviewer.ok ? reviewer.name : null;
    known = { name, at: Date.now() };
    return name;
  };
}
