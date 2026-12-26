/**
 * The one writer of a review. It reads the app, applies the rules, and answers
 * the studio. A later MCP server uses the same book as an agent.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { detectColorSchemes } from "../cli/doctor";
import { type DesignKitConfig, readDesignKitConfig } from "../core/config";
import { type RunCommand, runCommand, sha256 } from "../core/transaction";
import type { ColorScheme } from "../theme/types";
import {
  type Actor,
  affectedItems,
  applyAction,
  type BookAction,
  changedText,
  keepApproval,
  moveSources,
  refuseActor,
  renameItem,
  type SavedAction,
} from "./actions";
import {
  type ApprovalOutcome,
  type ApprovalRecord,
  planApproval,
  readApprovals,
  readReviewer as readGitReviewer,
  removeApproval,
  runApproval,
} from "./approvals";
import type {
  ActionResult,
  ApprovalFile,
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
    colorSchemes: ColorScheme[];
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
  /** Refuses new requests, and waits for every one that it has. */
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
  const { appDir, readIndex, files = APP_FILES } = options;
  const store = createReviewStore(appDir);
  const readDesigns = createDesignFileReader(appDir);
  const readReviewer = createReviewerReader(
    appDir,
    options.runCommand ?? runCommand,
  );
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
  /** The last snapshot from before another studio began an approval. */
  let last: Snapshot | null = null;

  // ---- One job at a time

  const pending = new Set<Promise<unknown>>();
  let isClosed = false;
  /** Knows every request from its first moment, so `close` misses none. */
  function track<T>(job: () => Promise<T>): Promise<T> {
    if (isClosed) return Promise.reject(new Error("The studio is closing."));
    const result = job();
    const ended: Promise<unknown> = result.then(
      () => pending.delete(ended),
      () => pending.delete(ended),
    );
    pending.add(ended);
    return result;
  }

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

  /**
   * As Storybook lists them. In the review, a planned item can show the story
   * file of another component.
   */
  const readBuiltItems = async () =>
    listItems(await readIndex(), config().config.paths);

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
    const read = await sources.read(placed.items);
    const facts: Facts = {
      items: placed.items,
      designs: placed.designs,
      decisions: placed.decisions,
      sources: Object.fromEntries(
        placed.items.map(({ id }) => [id, describeSources(read[id])]),
      ),
      approvals: found.approvals,
      devices: mergeDevices(current.review?.breakpoints),
      colorSchemes:
        current.colorSchemes ?? detectColorSchemes(appDir, current.paths.theme),
      hasValidDesigns: placed.designProblem === null,
      blocked: placed.blocked,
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
    if (frozen) return publish(frozen, await store.read());
    // The files of an approval in another studio move at any moment, so this
    // asks before and after it reads them.
    const before = await store.read();
    if (before.approvingElsewhere !== null && last)
      return publish(last, before);
    const snapshot = await takeSnapshot();
    const stored = await store.read();
    if (stored.approvingElsewhere === null) last = snapshot;
    return publish(last ?? snapshot, stored);
  }

  /** Gives the state its revision, which grows when anything changed. */
  function publish(snapshot: Snapshot, stored: StoredReview): Current {
    const review = createReview(snapshot.facts, stored.saved);
    const content: Omit<ReviewState, "revision"> = {
      reviewer: snapshot.reviewer,
      ...describeReview(review),
      approving:
        approving ??
        (stored.approvingElsewhere === null
          ? null
          : {
              item: stored.approvingElsewhere,
              step: "Running in another studio",
            }),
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
        return approve(action.item, action.source);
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
    let error: string | null = null;
    const stored = await store.update((saved, approvingElsewhere) => {
      // Another studio may have written since the state was read, or may have
      // begun an approval. No approval can begin during this function.
      const review = createReview(current.snapshot.facts, saved);
      const running = approving?.item ?? approvingElsewhere;
      error =
        running === null ? null : refuseDuringApproval(review, action, running);
      if (error !== null) return saved;
      const change = applyAction(review, action, actor, Date.now());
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
    running: string,
  ): string | null {
    const name = review.item(running)?.name ?? running;
    // The files are moving, so a preview can fail for no reason of its own.
    if (action.type === "report-checks")
      return `The approval of ${name} is running. Report the checks again after it.`;
    return affectedItems(review, action).has(running)
      ? `The approval of ${name} is running. Try again after it.`
      : null;
  }

  /** Why nobody can change an approval file now. */
  function busyText({ review, state }: Current): string {
    if (!state.approving)
      return "Another studio changes an approval. Try again. If no other studio runs, delete the folder .design-kit/approval-lock.";
    const { item } = state.approving;
    return `The approval of ${review.item(item)?.name ?? item} is running${approving ? "" : " in another studio"}. Only one approval can run at a time.${approving ? "" : " If no other studio runs, delete the folder .design-kit/approval-lock."}`;
  }

  async function approve(id: string, source: string): Promise<ActionResult> {
    const begun = await enqueue(() => beginApproval(id, source));
    if ("result" in begun) return begun.result;
    const { item, current, users, unlock } = begun;
    const { facts, config: approvedConfig } = current.snapshot;
    const record = recordApproval(current.review, id);
    const work = files
      .runApproval({
        appDir,
        config: approvedConfig,
        item,
        items: facts.items,
        record,
        reviewed: facts.sources[id]?.files ?? {},
        confirm: (approval) => findChange(current, item, record, approval),
        onStep: (step) => {
          approving = { item: id, step };
        },
        listItems: readBuiltItems,
      })
      .catch((error: unknown): ApprovalOutcome => ({
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    const outcome = await work;
    if (!outcome.ok) await waitForReturn(item);
    return enqueue(async (): Promise<ActionResult> => {
      approving = null;
      frozen = null;
      try {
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
      } finally {
        await unlock();
      }
    });
  }

  /**
   * Reads everything again after the checks. Null when the app and the saved
   * review of this moment, with the approval in them, show the item as approved.
   */
  async function findChange(
    before: Current,
    item: ReviewItem,
    record: ApprovalRecord,
    approval: ApprovalFile,
  ): Promise<string | null> {
    const { facts } = await takeSnapshot();
    const { saved } = await store.update((same) => same);
    const id = approval.item;
    const found = facts.items.find((other) => other.id === id);
    if (!found?.isBuilt || found.file !== approval.storyFile)
      return `The review does not show ${approval.storyFile} as "${id}". Check the versions in design-review.json.`;
    // The approval compares the files, so the marks only have to follow the item.
    const from = before.snapshot.facts.sources[item.id]?.source ?? "";
    const to = facts.sources[id]?.source ?? "";
    const moved = moveSources(renameItem(saved, item.id, id), {
      [id]: { from, to },
    });
    // An old approval under the new id says nothing about this review.
    const { [id]: old, ...others } = facts.approvals;
    const approvals = id === item.id && old ? facts.approvals : others;
    const review = createReview({ ...facts, approvals }, moved);
    const { missing } = review.review(id);
    if (missing.length > 0) return notReadyText(item, missing);
    if (JSON.stringify(recordApproval(review, id)) !== JSON.stringify(record))
      return `The review of ${item.name} changed during the approval. Look at it again.`;
    const after = createReview(
      { ...facts, approvals: { ...others, [id]: approval } },
      moved,
    ).review(id);
    if (after.status === "approved") return null;
    return notReadyText(
      item,
      after.missing.length > 0
        ? after.missing
        : (after.approval?.outdated ?? []).map((text) => ({
            text: `${text}.`,
          })),
    );
  }

  /**
   * A failed approval moves the files back. Until Storybook lists the story
   * again, the item would be missing from the review.
   */
  async function waitForReturn({ id, file }: ReviewItem): Promise<void> {
    const deadline = Date.now() + RETURN_TIMEOUT_MS;
    while (existsSync(join(appDir, file)) && Date.now() < deadline) {
      const items = await readBuiltItems().catch(() => []);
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
          : ([item.id, await hashWithoutFolders(appDir, source)] as const);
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
      if (!hash || !from || !to || from.source === to.source) continue;
      if ((await hashWithoutFolders(appDir, to)) === hash)
        moved[item.id] = { from: from.source, to: to.source };
    }
    if (Object.keys(moved).length === 0) return next;
    return publish(
      next.snapshot,
      await store.update((saved) => moveSources(saved, moved)),
    );
  }

  async function beginApproval(
    id: string,
    source: string,
  ): Promise<
    | { result: ActionResult }
    | {
        item: ReviewItem;
        current: Current;
        users: Map<string, string>;
        unlock: () => Promise<void>;
      }
  > {
    const refused = (current: Current, error: string) => ({
      result: fail(current, error),
    });
    // From here on, every studio refuses an action that changes the review of
    // this item. `update` waits for the ones that were accepted before.
    const unlock = approving ? null : await store.lockApproval(id);
    if (!unlock) {
      const current = await refresh();
      return refused(current, busyText(current));
    }
    let hasBegun = false;
    try {
      const snapshot = await takeSnapshot();
      const current = publish(snapshot, await store.update((same) => same));
      const { review } = current;
      const item = review.item(id);
      if (!item) return refused(current, `There is no item "${id}".`);
      const found = review.review(id);
      if (found.status === "approved")
        return refused(current, `${item.name} is already approved.`);
      if (found.source !== source) return refused(current, changedText(item));
      if (found.missing.length > 0)
        return refused(current, notReadyText(item, found.missing));
      const users = await hashUsers(current, id);
      approving = { item: id, step: "Starting" };
      frozen = snapshot;
      hasBegun = true;
      return { item, current, users, unlock };
    } finally {
      if (!hasBegun) await unlock();
    }
  }

  async function withdraw(id: string): Promise<ActionResult> {
    const unlock = approving ? null : await store.lockApproval(null);
    if (!unlock) {
      const current = await refresh();
      return fail(current, busyText(current));
    }
    try {
      const current = await refresh();
      const { review, snapshot } = current;
      const item = review.item(id);
      if (!item) return fail(current, `There is no item "${id}".`);
      if (!Object.hasOwn(snapshot.facts.approvals, id))
        return fail(current, `${item.name} has no approval to withdraw.`);
      // First, so that a failure loses nothing.
      await store.update((saved) =>
        keepApproval(createReview(snapshot.facts, saved), id, Date.now()),
      );
      await files.removeApproval(appDir, id);
      return { ok: true, state: (await refresh()).state };
    } finally {
      await unlock();
    }
  }

  const act = async (action: BookAction, actor: Actor) =>
    hideDrafts(await track(() => run(action, actor)), actor);
  return {
    readProject: async () => {
      const { facts } = (await track(readCurrent)).snapshot;
      return {
        items: [...facts.items],
        devices: facts.devices,
        colorSchemes: [...facts.colorSchemes],
      };
    },
    readState: async (actor = { role: "reviewer" }) => {
      const { state } = await track(readCurrent);
      return actor.role === "agent" ? withoutDrafts(state) : state;
    },
    act,
    markAddressed: ({ decision, text }, name) =>
      act({ type: "mark-addressed", decision, text }, { role: "agent", name }),
    planApproval: (id) =>
      track(async () => {
        const { review, snapshot, state } = await readCurrent();
        const item = review.item(id);
        if (!item) return null;
        if (state.approving)
          return {
            files: [],
            problem: "An approval is running. Try again after it.",
          };
        return files.planApproval({ appDir, config: snapshot.config }, item);
      }),
    close: async () => {
      isClosed = true;
      while (pending.size > 0) await Promise.all(pending);
    },
  };
}

const notReadyText = (
  { name }: ReviewItem,
  missing: readonly { text: string }[],
): string =>
  `${name} is not ready. ${missing.map(({ text }) => text).join(" ")}`;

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

function describeSources(sources: ItemSources | undefined): ItemFacts {
  const { files, uses } = sources ?? { files: {}, uses: [] };
  return { uses, files, source: sha256(JSON.stringify(Object.entries(files))) };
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
