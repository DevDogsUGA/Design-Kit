/**
 * The one writer of a review. It reads the app, applies the rules, and answers
 * the studio. The tools of `mcp.ts` use the same book as an agent.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { detectColorSchemes } from "../cli/doctor";
import { describeRunning, recoverProject } from "../cli/recover";
import { type DesignKitConfig, readDesignKitConfig } from "../core/config";
import { hasAbandonedChanges } from "../core/recovery";
import { type RunCommand, runCommand, sha256 } from "../core/transaction";
import {
  type Actor,
  affectedItems,
  applyAction,
  authorOf,
  type BookAction,
  changedText,
  dependsOnPreviews,
  dropUnusedLists,
  keepApproval,
  moveLists,
  type MovedSource,
  moveSources,
  refuseActor,
  renameItem,
  type SavedAction,
} from "./actions";
import { approvalPath, type FileChange, followChanges } from "./approval-file";
import {
  type ApprovalOutcome,
  type ApprovalRecord,
  hashBytes,
  planApproval,
  planWithdrawal,
  readApprovals,
  removeApproval,
  runApproval,
} from "./approvals";
import type {
  ActionResult,
  ApprovalFile,
  ApprovalPlan,
  ReviewState,
  WithdrawalPlan,
} from "./contract";
import type { ReviewEvent } from "./comments";
import { createDesignFileReader } from "./design-file";
import { placeDesigns } from "./designs";
import { recordEvents, seenNow } from "./events";
import { changedFiles } from "./file-changes";
import type { ChangedFile, ItemFiles, ItemLists, Look } from "./item-files";
import { listItems, type ReviewItem } from "./items";
import { createMergedReader } from "./merged";
import { listPlayTests, saveAnswers } from "./play-answers";
import type { PreviewRequest, PreviewStatus } from "./preview-restarts";
import { mergeDevices } from "./project";
import { readReviewer as readGitReviewer } from "./reviewer";
import {
  createAgentReview,
  createReview,
  describeReview,
  type Facts,
  type ItemFacts,
  type DesignSource,
  type DesignStory,
  listDesignFiles,
  listShownDesigns,
  noteThemes,
  recordApproval,
  type Review,
  type SavedReview,
} from "./rules";
import { countReopened, type Previews, saveSettings } from "./settings";
import type {
  Reopened,
  SettingsAnswer,
  SettingsRequest,
} from "./settings-form";
import type { SitePage, SiteRoute } from "./site";
import { readPages } from "./site-pages";
import {
  createSourceReader,
  type ShownSourceReader,
  type SourceReader,
} from "./sources";
import { createStoryTester, type StoryTesterOptions } from "./story-tests";
import {
  type ApprovalLock,
  createReviewStore,
  type StoredReview,
} from "./store";
import { followMoves, waitingComments } from "./moves";
import { own } from "./values";

export const OLD_PREVIEW =
  "Storybook started again, so the preview can show old code. Look at the new preview, then try again.";
const NO_REPORT =
  "Storybook did not say which files the preview has loaded, so nothing was saved. Try again.";
const UNVERIFIED =
  "The app's files change at the moment. Try again when the approval or the command ends.";
const NOT_READY =
  "The app's files change at the moment, so agents cannot begin. Try again with list_work when the approval or the command ends.";

const REVIEWER_AGE_MS = 10_000;
/** How long Storybook may take to list a story file that a failure put back. */
const RETURN_TIMEOUT_MS = 10_000;
const RETURN_POLL_MS = 100;
/** How often a waiting agent looks for a file edit or another studio. */
const EVENT_POLL_MS = 1000;
/** How often one request reads the app again after a killed command. */
const MAX_READS = 3;
/** How long an action waits for the pages to say what they have loaded. */
const REPORT_MS = 2500;
const REPORT_POLL_MS = 100;

export type { Actor } from "./actions";

export interface ReviewBook {
  /** An agent does not see the drafts and unsent comments of the reviewer. */
  readState: (actor?: Actor) => Promise<ReviewState>;
  /** Checks items for a restart while no approval is moving files. */
  inspectPreviews: (
    items: readonly PreviewRequest[],
    inspect: (previews: readonly PreviewStatus[]) => void,
  ) => Promise<void>;
  /** Resolves when the action is saved. An approval can take minutes. */
  act: (
    action: BookAction,
    actor: Actor,
    /** False after Storybook started again since the reviewer looked. */
    isSameRun?: () => boolean,
  ) => Promise<ActionResult>;
  /** An agent says that a sent change is in the code. */
  markAddressed: (
    change: { decision: string; text: string; version?: string },
    agent: string,
  ) => Promise<ActionResult>;
  /**
   * The events after `after`, at once or as soon as there is one. Nothing in the
   * list means that the time is over, the caller left, or the studio closes.
   */
  waitForEvents: (options: EventWait) => Promise<EventAnswer>;
  /** The id of the last saved event. It works before the app can be read. */
  readLastEvent: () => Promise<number>;
  /** An agent has connected. The studio shows that from now on. */
  noteAgent: () => void;
  /** Null for an item that does not exist. */
  planApproval: (item: string) => Promise<ApprovalPlan | null>;
  /** Null for an item that does not exist. */
  planWithdrawal: (item: string) => Promise<WithdrawalPlan | null>;
  /** Writes design-kit.json, but not while an approval or a command runs. */
  saveSettings: (request: SettingsRequest) => Promise<SettingsAnswer>;
  /** What other previews open again. Null while nobody can say that. */
  countReopened: (previews: Partial<Previews>) => Promise<Reopened | null>;
  /** The pages of the site, with the items that each one shows. */
  readSitePages: () => Promise<SitePage[]>;
  /** The same pages without the items, which need every import of the app. */
  readRoutes: () => Promise<SiteRoute[]>;
  /** Refuses new requests, and waits for every one that it has. */
  close: () => Promise<void>;
}

export interface EventWait {
  /** The id of the last event that the caller knows. Null for only new ones. */
  after: number | null;
  milliseconds: number;
  accept?: (event: ReviewEvent) => boolean;
  signal?: AbortSignal;
}

export interface EventAnswer {
  events: ReviewEvent[];
  /** Pass it as `after` the next time. */
  cursor: number;
  /**
   * The review no longer has every event after `after`. The list then has all
   * that it still has.
   */
  hasMissed: boolean;
}

/** The functions that read and write the app's files. Tests replace them. */
export interface AppFiles {
  createSourceReader: (
    options: Parameters<typeof createSourceReader>[0],
  ) => SourceReader & Partial<ShownSourceReader>;
  readApprovals: typeof readApprovals;
  planApproval: typeof planApproval;
  runApproval: typeof runApproval;
  planWithdrawal: typeof planWithdrawal;
  removeApproval: typeof removeApproval;
}

const APP_FILES: AppFiles = {
  createSourceReader,
  readApprovals,
  planApproval,
  runApproval,
  planWithdrawal,
  removeApproval,
};

/** What says whether a result from a preview can count. */
export interface FollowedPreviews {
  files: ItemFiles;
  /** Asks what the previews have loaded. False when nobody answers. */
  refresh: () => Promise<boolean>;
  requestRestart?: (item: string) => void;
  /** Shorter in tests. */
  reportMs?: number;
}

export interface ReviewBookOptions {
  appDir: string;
  /** Without it, every mark counts for the files of its item. */
  previews?: FollowedPreviews;
  config: DesignKitConfig;
  /** Storybook's index.json. */
  readIndex: () => Promise<unknown>;
  files?: AppFiles;
  runCommand?: RunCommand;
  storyTests?: Pick<StoryTesterOptions, "run" | "gatherMs">;
}

/** Everything that one request read. */
interface Snapshot {
  facts: Facts;
  config: DesignKitConfig;
  reviewer: string | null;
  /** Changes with every file behind the facts. */
  fingerprint: string;
  problems: string[];
  followed: Followed | null;
}

/** The files behind the previews, as one look found them. */
interface Followed {
  at: number;
  lists: ItemLists;
  /** The names of the saved lists that this has compared with the disk. */
  known: Set<string>;
  /** The ones that are the same. `Facts.currentLists` is this set. */
  current: Set<string>;
}

/** What a decision about one item needs from the previews. */
interface Asked {
  isAnswered: boolean;
  /** When the action came. */
  at: number;
  /** A file that a preview began to load before the action, and still loads. */
  openFile: string | null;
}

interface Current {
  snapshot: Snapshot;
  stored: StoredReview;
  review: Review;
  state: ReviewState;
  /**
   * Why the files of a killed command are not restored. The app is half changed,
   * so nobody can review it.
   */
  unrecovered: string | null;
  /** Says which command of another process changes the files now. */
  running: string | null;
  /** False when the files could be from a change that did not end. */
  isVerified: boolean;
}

export function createReviewBook(options: ReviewBookOptions): ReviewBook {
  const { appDir, readIndex, previews, files = APP_FILES } = options;
  const store = createReviewStore(appDir);
  const readDesigns = createDesignFileReader(appDir);
  const readMerged = createMergedReader(appDir, options.runCommand);
  const readReviewer = createReviewerReader(
    appDir,
    options.runCommand ?? runCommand,
  );
  const config = createConfigReader(appDir, options.config);
  let sources = files.createSourceReader({ appDir, config: options.config });
  let designSources = files.createSourceReader({
    appDir,
    config: options.config,
  });
  let sourcesConfig = options.config;
  let pageSources: {
    config: DesignKitConfig;
    reader: ReturnType<typeof createSourceReader>;
  } | null = null;

  // A page can stay open while the studio restarts, so numbers never repeat.
  let revision = Date.now();
  let lastFingerprint = "";
  let hasAgent = false;
  let approving: ReviewState["approving"] = null;
  /** The studio needs a moment after an approval to name the next item. */
  let approvalEndedAt = 0;
  /**
   * What the app looked like when the approval began. It moves files, and until
   * it ends the app is in a state that means nothing for a review.
   */
  let frozen: Snapshot | null = null;
  /** The last snapshot from before another studio or command began. */
  let last: Snapshot | null = null;
  /**
   * By item id. The story file and `ItemReview.earlierMoves` of each item from
   * when its file was last there. Storybook lists a file for a moment after it
   * is gone, and this tells which draft that was.
   */
  const lastDrafts = new Map<
    string,
    { file: string; earlierMoves: string[] }
  >();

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
  let arrivals: Promise<unknown> = Promise.resolve();
  /**
   * Waits for the previews before the job is in the queue, so other requests
   * get their answer. A later action still waits for every earlier one.
   */
  function enqueueAfter<T>(
    asking: Promise<Asked>,
    job: (asked: Asked) => Promise<T>,
  ): Promise<T> {
    const entered = arrivals.then(async () => {
      const asked = await asking;
      // Inside an object, because this must not wait for the end of the job.
      return { result: enqueue(() => job(asked)) };
    });
    arrivals = entered.catch(() => {});
    return entered.then(({ result }) => result);
  }
  let reading: Promise<Current> | null = null;
  /** Requests that arrive together share one answer. */
  function readCurrent(): Promise<Current> {
    reading ??= enqueue(() => refresh()).finally(() => {
      reading = null;
    });
    return reading;
  }

  /** Decides about the play functions that failed in a preview. */
  const tester = createStoryTester({
    ...options.storyTests,
    appDir,
    confirm: async ({ item, code }) => {
      const { isVerified, review } = await track(readFresh);
      return (
        isVerified && !!review.item(item) && review.review(item).code === code
      );
    },
    save: (test, answers) =>
      track(() =>
        enqueue(async () => {
          const current = await refresh();
          if (!current.isVerified) return false;
          const { facts, reviewer } = current.snapshot;
          const by = authorOf(nameActor({ role: "reviewer" }, reviewer));
          let isSaved = false;
          const stored = await update(current, (saved, approvingElsewhere) => {
            if (approvingElsewhere !== null) return saved;
            const next = saveAnswers(createReview(facts, saved), test, answers);
            isSaved = next !== saved;
            const isCurrent = isCurrentFor(saved, current);
            const cause = { by, isAction: true, isCurrent };
            return isSaved
              ? recordEvents(facts, saved, next, cause, Date.now())
              : saved;
          });
          await publish(current.snapshot, stored, current);
          return isSaved;
        }),
      ),
  });
  /** `readCurrent` can share an answer that is older than the call. */
  const readFresh = () => enqueue(() => refresh());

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
      designSources = files.createSourceReader({ appDir, config: current });
      sourcesConfig = current;
    }
    const [placed, found, reviewer] = await Promise.all([
      placeItems(current.paths),
      files.readApprovals(appDir),
      readReviewer(),
    ]);
    const merged = await readMerged(found.contents);
    const read = await sources.read(placed.items);
    const followed = await follow(placed.items, read, current);
    const compared = await readDesignSources(placed);
    const built = new Set(
      placed.items.flatMap(({ isBuilt, file }) => (isBuilt ? [file] : [])),
    );
    // A planned item can show the story of a component that is in the list too.
    // Whoever uses that component does not wait for the plan.
    const shadows = new Set(
      placed.items.flatMap(({ id, isBuilt, file }) =>
        !isBuilt && built.has(file) ? [id] : [],
      ),
    );
    const isThere = (file: string) => existsSync(join(appDir, file));
    const facts: Facts = {
      items: placed.items,
      designs: placed.designs,
      decisions: placed.decisions,
      sources: Object.fromEntries(
        placed.items.map(({ id }) => {
          const source = read[id] ?? { files: {}, uses: [] };
          const { files, uses, missing, withTypes, problems } = source;
          return [
            id,
            {
              uses: uses.filter((other) => !shadows.has(other)),
              ...{ files, source: sourceOf(files) },
              ...(missing && { missing }),
              ...(withTypes && { withTypes }),
              ...(problems && { unread: problems.map(({ text }) => text) }),
            },
          ];
        }),
      ),
      designSources: compared,
      approvals: found.approvals,
      merged: Object.keys(found.approvals).filter((id) =>
        merged.has(approvalPath(id) ?? ""),
      ),
      promoted: found.promoted,
      unreadApprovals: found.unread,
      goneItems: Object.fromEntries(
        placed.items.flatMap(({ id, isBuilt, file, otherFiles }) => {
          if (!isBuilt || [file, ...otherFiles].every(isThere)) return [];
          const known = lastDrafts.get(id);
          // With two files, the order in Storybook's index says nothing.
          const isKnown = otherFiles.length === 0 && known?.file === file;
          return [[id, { earlierMoves: isKnown ? known.earlierMoves : null }]];
        }),
      ),
      devices: mergeDevices(current.review?.breakpoints),
      colorSchemes:
        current.colorSchemes ?? detectColorSchemes(appDir, current.paths.theme),
      hasValidDesigns: placed.designProblem === null,
      blocked: placed.blocked,
      ...(followed && { currentLists: followed.current }),
    };
    return {
      followed,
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

  /** Null when nobody follows the previews. */
  async function follow(
    items: readonly ReviewItem[],
    read: Awaited<ReturnType<SourceReader["read"]>>,
    current: DesignKitConfig,
  ): Promise<Followed | null> {
    if (!previews) return null;
    const at = Date.now();
    const reader = { readShown: sources.readShown ?? readNothingShown };
    return {
      ...{ at, known: new Set<string>(), current: new Set<string>() },
      lists: await previews.files.read(items, read, reader, current),
    };
  }

  /** Compares the saved lists that nobody has compared for this snapshot. */
  async function compareLists(
    { followed }: Snapshot,
    saved: SavedReview,
  ): Promise<void> {
    if (!followed) return;
    for (const [name, list] of Object.entries(saved.lists)) {
      if (followed.known.has(name)) continue;
      if (await followed.lists.isCurrent(list)) followed.current.add(name);
      followed.known.add(name);
    }
  }

  /**
   * As `store.update`. Another studio can have saved a list that this one has
   * not compared. Its marks would look old, so this compares it first.
   */
  async function update(
    { snapshot }: Pick<Current, "snapshot">,
    change: Parameters<typeof store.update>[0],
  ): Promise<StoredReview> {
    for (;;) {
      let isKnown = true;
      const stored = await store.update((saved, approvingElsewhere) => {
        const { followed } = snapshot;
        isKnown =
          !followed ||
          Object.keys(saved.lists).every((name) => followed.known.has(name));
        return isKnown ? change(saved, approvingElsewhere) : saved;
      });
      if (isKnown) return stored;
      await compareLists(snapshot, stored.saved);
    }
  }

  /**
   * Asks for everything that a decision about the item needs. It starts when the
   * action comes, and the actions that wait share the look at the packages.
   */
  async function askPreviews(action: BookAction): Promise<Asked> {
    const at = Date.now();
    const id = "item" in action ? action.item : null;
    if (!previews || !dependsOnPreviews(action))
      return { isAnswered: true, at, openFile: null };
    const { files, refresh: ask, reportMs = REPORT_MS } = previews;
    async function waitForReport(): Promise<boolean> {
      for (;;) {
        if (!(await ask())) return false;
        const item = last?.facts.items.find((other) => other.id === id);
        if (!item || Date.now() - at >= reportMs) return true;
        if (files.hasReport(item) && !files.isLoading(at)) return true;
        await sleep(REPORT_POLL_MS);
      }
    }
    const isAnswered = await waitForReport();
    const openFile = files.openFile(at);
    // A page can show a package from before a change that came before its answer.
    if (isAnswered) await files.look();
    return { isAnswered, at, openFile };
  }

  /** The files behind an item now, also while an approval holds the snapshot. */
  async function lookAt(
    { snapshot }: Current,
    id: string,
    since: number,
  ): Promise<Look | null> {
    const { followed, facts, config: current } = snapshot;
    if (!followed) return null;
    const now =
      followed.at >= since
        ? followed
        : await follow(facts.items, await sources.read(facts.items), current);
    return now && now.lists.describe(id, since || Date.now());
  }

  /** The lists of a mark that is saved now are about the files of now. */
  function noteCurrent({ followed }: Snapshot, saved: SavedReview): void {
    for (const name of followed ? Object.keys(saved.lists) : [])
      if (!followed?.known.has(name)) {
        followed?.known.add(name);
        followed?.current.add(name);
      }
  }

  /**
   * The items have a reader of their own, because a draft that is only a design
   * must not become something that an item uses.
   */
  async function readDesignSources({
    items,
    decisions,
  }: Pick<Facts, "items" | "decisions">): Promise<
    Record<string, DesignSource>
  > {
    const decided = new Set(decisions.flatMap((decision) => decision.items));
    const stories = new Set(
      items
        .filter(({ id }) => decided.has(id))
        .flatMap(({ versions }) => versions.map(({ file }) => file)),
    );
    if (stories.size === 0) return {};
    const read = await designSources.read(
      [...stories].map((file) => ({ id: file, kind: "component", file })),
    );
    return Object.fromEntries(
      Object.entries(read).map(([story, { files }]) => [
        story,
        { files, source: sourceOf(files) },
      ]),
    );
  }

  /** What a recovery did, for as long as this studio runs. */
  const recovered: string[] = [];
  /**
   * Another studio or command can be killed while it moves files. Puts its files
   * back. Returns why that was not possible.
   */
  async function recover(): Promise<string | null> {
    const found = await recoverProject(appDir);
    const textOf = ({ message, fix }: (typeof found)[number]) =>
      fix === undefined ? message : `${message} ${fix}`;
    const failed = found.filter(({ severity }) => severity === "error");
    recovered.push(
      ...found.filter((entry) => !failed.includes(entry)).map(textOf),
    );
    return failed.length > 0 ? failed.map(textOf).join(" ") : null;
  }

  /** An approval in another studio has the same lock, and a text of its own. */
  const findRunning = async (stored: StoredReview): Promise<string | null> =>
    stored.approvingElsewhere === null ? describeRunning(appDir) : null;

  async function refresh(attempt = 1): Promise<Current> {
    if (frozen) return publish(frozen, await store.read());
    // The files of another studio or command move at any moment, so this asks
    // before and after it reads them.
    const before = await store.read();
    const runsBefore = await findRunning(before);
    const isBusy = before.approvingElsewhere !== null || runsBefore !== null;
    if (isBusy) {
      if (last) return publish(last, before, { running: runsBefore });
    } else {
      const unrecovered = await recover();
      if (unrecovered !== null)
        return publish(last ?? (await takeSnapshot()), before, { unrecovered });
    }
    const snapshot = await takeSnapshot();
    const stored = await store.read();
    const running = (await findRunning(stored)) ?? runsBefore;
    if (isBusy || stored.approvingElsewhere !== null || running !== null)
      return publish(last ?? snapshot, stored, { running });
    // A command can start after the first look and be killed before the second.
    // What it left is not true yet, so the files go back and are read again.
    // Another studio can also have put them back in between.
    const isNew = snapshot.fingerprint !== last?.fingerprint;
    const isOld =
      hasAbandonedChanges(appDir) ||
      (isNew && !(await hasSameApprovals(snapshot)));
    const noted = isOld ? null : await noteChanges(snapshot, stored);
    if (noted === null) {
      if (attempt < MAX_READS) return refresh(attempt + 1);
      return publish(last ?? snapshot, stored);
    }
    last = snapshot;
    const current = await publish(snapshot, noted, { isVerified: true });
    noteDrafts(current);
    return current;
  }

  function noteDrafts({ snapshot: { facts }, state }: Current): void {
    for (const { id, isBuilt, file } of facts.items) {
      const found = state.items[id];
      if (isBuilt && found && !own(facts.goneItems ?? {}, id))
        lastDrafts.set(id, { file, earlierMoves: found.earlierMoves });
    }
  }

  async function hasSameApprovals({ facts }: Snapshot): Promise<boolean> {
    const { approvals, promoted } = await files.readApprovals(appDir);
    return (
      JSON.stringify([approvals, promoted]) ===
      JSON.stringify([facts.approvals, facts.promoted])
    );
  }

  /**
   * Saves the events of a file edit, or of an approval that ended. Null when
   * another studio changed an approval after this one read the files. Then
   * `snapshot` is old, and its events would tell the opposite.
   */
  async function noteChanges(
    snapshot: Snapshot,
    stored: StoredReview,
  ): Promise<StoredReview | null> {
    const { facts, reviewer } = snapshot;
    const cause = {
      by: authorOf(nameActor({ role: "reviewer" }, reviewer)),
      isAction: false,
      isCurrent: true,
    };
    const note = (before: SavedReview) => {
      const saved = noteThemes(followPromotions(before, facts), facts);
      return recordEvents(facts, saved, saved, cause, Date.now());
    };
    if (note(stored.saved) === stored.saved) return stored;
    if (!(await hasSameApprovals(snapshot))) return null;
    try {
      let isCurrent = false;
      const noted = await update({ snapshot }, (saved, approvingElsewhere) => {
        isCurrent =
          approvingElsewhere === null && hasSameItems(saved, stored.saved);
        return isCurrent ? note(saved) : saved;
      });
      return isCurrent ? noted : null;
    } catch {
      // Reading works without the lock. The next request tries again.
      return stored;
    }
  }

  function followPromotions(saved: SavedReview, facts: Facts): SavedReview {
    const comments = followMoves(saved, facts);
    return comments === saved.comments ? saved : { ...saved, comments };
  }

  /** Gives the state its revision, which grows when anything changed. */
  async function publish(
    snapshot: Snapshot,
    stored: StoredReview,
    {
      unrecovered = null,
      running = null,
      isVerified = false,
    }: Partial<Pick<Current, "unrecovered" | "running" | "isVerified">> = {},
  ): Promise<Current> {
    const { facts } = snapshot;
    await compareLists(snapshot, stored.saved);
    const review = createReview(facts, stored.saved);
    const content: Omit<ReviewState, "revision"> = {
      reviewer: snapshot.reviewer,
      project: {
        items: [...facts.items],
        devices: facts.devices,
        colorSchemes: [...facts.colorSchemes],
      },
      ...describeReview(review),
      hasAgent,
      approving:
        approving ??
        (stored.approvingElsewhere === null
          ? null
          : {
              item: stored.approvingElsewhere,
              step: "Running in another studio",
            }),
      problems: [
        ...(unrecovered === null ? [] : [unrecovered]),
        ...(running === null
          ? []
          : [
              `${running} The review stays as it was before, and takes no marks and no checks until the command ends.`,
            ]),
        ...recovered,
        ...snapshot.problems,
        ...stored.problems,
      ],
    };
    const fingerprint = JSON.stringify(content) + snapshot.fingerprint;
    if (fingerprint !== lastFingerprint) {
      lastFingerprint = fingerprint;
      revision++;
    }
    // During an approval or a command, the files are half changed.
    tester.update(isVerified && !approving ? listPlayTests(review) : []);
    return {
      snapshot,
      stored,
      review,
      state: { revision, ...content },
      unrecovered,
      running,
      isVerified,
    };
  }

  // ---- Actions

  /** Why nobody can judge the app or change its files now, or null. */
  const blockedText = ({ unrecovered, running }: Current): string | null =>
    unrecovered ?? (running && `${running} Try again when it ends.`);

  const fail = (
    { state }: Current,
    error: string,
    details?: string,
  ): Extract<ActionResult, { ok: false }> => ({
    ok: false,
    error,
    ...(details !== undefined && { details }),
    state,
  });

  /** An answer that an agent can get too. */
  const answer = (
    current: Current,
    actor: Actor,
    error: string | null,
  ): ActionResult => {
    const state = viewOf(current, actor);
    return error === null ? { ok: true, state } : { ok: false, error, state };
  };

  /** Why nothing from the preview counts now. Null when it can count. */
  const refuseStale = (
    current: Current,
    look: Look | null,
  ): Extract<ActionResult, { ok: false }> | null =>
    look?.change
      ? {
          ...fail(current, staleText(look.change)),
          isStale: true,
          ...(look.isForNow && { isForNow: true }),
        }
      : null;

  /** The preview of the click is gone, whatever else is true now. */
  const refuseOld = (
    current: Current,
  ): Extract<ActionResult, { ok: false }> => ({
    ...fail(current, OLD_PREVIEW),
    isFromOldPreview: true,
  });

  async function run(
    action: BookAction,
    actor: Actor,
    isSameRun: () => boolean,
  ): Promise<ActionResult> {
    const refusal = refuseActor(actor, action);
    if (refusal !== null) return answer(await readCurrent(), actor, refusal);
    // Another action can wait before this one, and shares the look.
    const asking = askPreviews(action);
    // An earlier action can wait longer than this look takes to fail.
    asking.catch(() => {});
    switch (action.type) {
      case "approve":
        return approve(action, asking, isSameRun);
      case "withdraw":
        return enqueueAfter(asking, () => withdraw(action));
      default:
        return enqueueAfter(asking, (asked) =>
          save(action, actor, asked, isSameRun),
        );
    }
  }

  async function save(
    action: SavedAction,
    actor: Actor,
    asked: Asked,
    isSameRun: () => boolean,
  ): Promise<ActionResult> {
    const current = await refresh();
    const isJudgment =
      action.type === "mark-variations" || action.type === "report-checks";
    const blocked = isJudgment ? blockedText(current) : current.unrecovered;
    if (blocked !== null) return answer(current, actor, blocked);
    // What this studio read can still go back, and an event would tell about it.
    if (last === null && !current.isVerified)
      return answer(current, actor, blockedText(current) ?? UNVERIFIED);
    const needsPreview = dependsOnPreviews(action);
    // A Storybook that ends gives no answer either.
    if (needsPreview && !isSameRun()) return refuseOld(current);
    if (!asked.isAnswered) return fail(current, NO_REPORT);
    // The marks that stay after one is taken back need their lists too.
    const look =
      isJudgment && current.review.item(action.item)
        ? await lookAt(current, action.item, asked.at)
        : null;
    if (isJudgment && needsPreview && look) {
      const refused = refuseStale(current, look);
      if (refused) {
        previews?.requestRestart?.(action.item);
        return refused;
      }
      // The page can ask for more files after this one, and the mark would not
      // have them on its list. A restart does not help.
      if (asked.openFile !== null)
        return {
          ...fail(current, loadingText(asked.openFile)),
          ...{ isStale: true, isForNow: true },
        };
    }
    let error: string | null = null;
    let isOld = false;
    const stored = await update(current, (saved, approvingElsewhere) => {
      // Another studio may have written since the state was read, or may have
      // begun an approval. No approval can begin during this function.
      const review = createReview(current.snapshot.facts, saved);
      const running = approving?.item ?? approvingElsewhere;
      error =
        running === null ? null : refuseDuringApproval(review, action, running);
      isOld = error === null && needsPreview && !isSameRun();
      if (error !== null || isOld) return saved;
      const { facts, reviewer } = current.snapshot;
      const named = nameActor(actor, reviewer);
      const now = Date.now();
      const change = applyAction(review, action, named, now, look?.lists);
      if (change.ok) {
        if (change.saved === saved) return saved;
        // The next read finds the drafts that moved since this one.
        const isCurrent =
          approvingElsewhere === null && isCurrentFor(saved, current);
        const kept = dropUnusedLists(change.saved);
        noteCurrent(current.snapshot, kept);
        const next = isCurrent ? followPromotions(kept, facts) : kept;
        const cause = { by: authorOf(named), isAction: true, isCurrent };
        return recordEvents(facts, saved, next, cause, now);
      }
      error = change.error;
      return saved;
    });
    const next = await publish(current.snapshot, stored, current);
    return isOld ? refuseOld(next) : answer(next, actor, error);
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

  async function readPlan(
    { config: current }: Snapshot,
    item: ReviewItem,
  ): Promise<ApprovalPlan> {
    const plan = await files.planApproval({ appDir, config: current }, item);
    return { ...plan, version: sha256(JSON.stringify(plan.files)) };
  }

  async function approve(
    { item: id, ...seen }: Extract<BookAction, { type: "approve" }>,
    asking: Promise<Asked>,
    isSameRun: () => boolean,
  ): Promise<ActionResult> {
    const begun = await enqueueAfter(asking, (asked) =>
      beginApproval(id, seen, asked, isSameRun),
    );
    if ("result" in begun) return begun.result;
    const { item, current, planned, lock } = begun;
    /** The files behind the preview, right before the first of them moves. */
    let { look } = begun;
    let stale: ChangedFile | null = null;
    /** The file that changed since that look, and not by this approval. */
    const findOther = async (changes: readonly FileChange[]) => {
      if (!look) return null;
      await previews?.files.look();
      return look.again(changes);
    };
    const { facts, config: approvedConfig } = current.snapshot;
    const record = recordApproval(current.review, id);
    const designs = listDesignFiles(current.review, id);
    const run = async (): Promise<ApprovalOutcome> =>
      files.runApproval({
        appDir,
        config: approvedConfig,
        item,
        items: facts.items,
        record,
        reviewed: facts.sources[id]?.files ?? {},
        planned,
        beforeWrite: async () => {
          if (!isSameRun()) return OLD_PREVIEW;
          const asking = askPreviews({ ...seen, type: "approve", item: id });
          const { isAnswered, at } = await asking;
          if (!isSameRun()) return OLD_PREVIEW;
          if (!isAnswered) return NO_REPORT;
          look = await lookAt(current, id, at);
          stale = look?.change ?? null;
          return stale ? staleText(stale) : null;
        },
        confirm: async (approval, changes) => {
          const paths = designs.flatMap(({ file }) =>
            Object.keys(followChanges(filesOfDesign(facts, file), changes)),
          );
          const other = await findOther(changes);
          const bytes = hashBytes(appDir, paths);
          const problem = await findChange(
            { current, item, record, designs, changes, lock },
            approval,
          );
          // An agent may edit a design until the last moment.
          const edited = changedFiles(bytes, hashBytes(appDir, paths));
          if (edited.length > 0)
            return `${edited.join(", ")} changed during the approval. Compare the designs again.`;
          stale = other ?? (look ? await look.again(changes) : null);
          return stale
            ? `${stale.file} changed during the approval, so the marks can be about old code. Nothing was approved. Look at the new preview, then approve again.`
            : problem;
        },
        onStep: (step) => {
          approving = { item: id, step };
        },
        listItems: readBuiltItems,
      });
    const outcome = await run().catch((error: unknown): ApprovalOutcome => ({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }));
    if (!outcome.ok) await waitForReturn(item);
    return enqueue(async (): Promise<ActionResult> => {
      approving = null;
      approvalEndedAt = Date.now();
      frozen = null;
      try {
        if (outcome.ok)
          await store.update((saved) =>
            moveLists(
              followMove(saved, current.snapshot, id, outcome),
              outcome.changes,
            ),
          );
        // Storybook can still have an error after the files moved. The reviewer
        // must hear how the approval ended, and not about Storybook.
        const next = await refresh().catch(async () =>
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
                    // No branch can have the new approval yet.
                    merged: facts.merged?.filter((id) => id !== outcome.item),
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
        await lock.release();
        if (stale) previews?.requestRestart?.(id);
      }
    });
  }

  /**
   * Reads everything again after the checks. Null when the app and the saved
   * review of this moment, with the approval in them, show the item as approved.
   */
  async function findChange(
    {
      current: before,
      item,
      record,
      designs,
      changes,
      lock,
    }: {
      current: Current;
      item: ReviewItem;
      record: ApprovalRecord;
      designs: readonly DesignStory[];
      changes: readonly FileChange[];
      lock: ApprovalLock;
    },
    approval: ApprovalFile,
  ): Promise<string | null> {
    const snapshot = await takeSnapshot();
    const { facts } = snapshot;
    const stored = await store.update((same) => same);
    const saved = moveLists(stored.saved, changes);
    await compareLists(snapshot, saved);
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
    // The decisions in the approval already name the item by its new id.
    const expected = { ...record, decisions: approval.decisions };
    // A design can be a story of the item itself, which has a new id now.
    const renamed = (story: string) =>
      story.startsWith(`${item.id}--`)
        ? id + story.slice(item.id.length)
        : story;
    const shown = listShownDesigns(before.review, item.id).map((given) => ({
      item: given.item === item.id ? id : given.item,
      designs: given.designs.map(({ design, file, stories }) => ({
        design,
        file: movedPath(file, changes),
        stories: stories.map(renamed),
      })),
    }));
    if (
      JSON.stringify(recordApproval(review, id)) !== JSON.stringify(expected) ||
      JSON.stringify(listShownDesigns(review, id)) !== JSON.stringify(shown)
    )
      return `The review of ${item.name} changed during the approval. Look at it again.`;
    const edited = findDesignEdit({
      designs,
      changes,
      before: before.snapshot.facts,
      after: facts,
    });
    if (edited !== null) return edited;
    const after = createReview(
      { ...facts, approvals: { ...others, [id]: approval } },
      moved,
    ).review(id);
    // The last step before the write.
    if (after.status === "approved") return lock.isHeld() ? null : LOST_LOCK;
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

  /**
   * Marks count for one source. This gives them the source that an item has when
   * the approval accounts for every difference in its files. After any other
   * edit the item has another source, and needs a new review. The comments of an
   * earlier draft with the same id stay, and wait for the approval of that one.
   */
  function followMove(
    saved: SavedReview,
    { facts }: Snapshot,
    id: string,
    { item, changes }: Extract<ApprovalOutcome, { ok: true }>,
  ): SavedReview {
    const { [id]: mine, ...others } = sourcesAfter(facts, changes);
    const moved = { ...others, ...(mine && { [item]: mine }) };
    const waiting = waitingComments(saved, id, facts);
    return moveSources(renameItem(saved, id, item, waiting), moved);
  }

  async function beginApproval(
    id: string,
    seen: { source: string; plan: string },
    asked: Asked,
    isSameRun: () => boolean,
  ): Promise<
    | { result: ActionResult }
    | {
        item: ReviewItem;
        current: Current;
        planned: ApprovalPlan["files"];
        lock: ApprovalLock;
        look: Look | null;
      }
  > {
    const refused = (current: Current, error: string) => ({
      result: fail(current, error),
    });
    // From here on, every studio refuses an action that changes the review of
    // this item. `update` waits for the ones that were accepted before.
    const lock = approving ? null : await store.lockApproval(id);
    if (!lock) {
      const current = await refresh();
      return refused(current, busyText(current));
    }
    let hasBegun = false;
    try {
      const read = await refresh();
      const { snapshot } = read;
      const current = await publish(
        snapshot,
        await store.update((same) => same),
        read,
      );
      const blocked = blockedText(read);
      if (blocked !== null) return refused(current, blocked);
      const { review } = current;
      const item = review.item(id);
      if (!item) return refused(current, `There is no item "${id}".`);
      const found = review.review(id);
      if (found.status === "approved")
        return refused(current, `${item.name} already has an approval.`);
      if (found.source !== seen.source)
        return refused(current, changedText(item));
      // A file that changed can also be why a mark no longer counts.
      if (!isSameRun()) return { result: refuseOld(current) };
      if (!asked.isAnswered) return refused(current, NO_REPORT);
      const look = await lookAt(current, id, asked.at);
      const stale = refuseStale(current, look);
      if (stale) {
        previews?.requestRestart?.(id);
        return { result: stale };
      }
      if (found.missing.length > 0)
        return refused(current, notReadyText(item, found.missing));
      // The folders can change without a change of the item.
      const plan = await readPlan(snapshot, item);
      if (plan.problem !== null) return refused(current, plan.problem);
      if (plan.version !== seen.plan)
        return {
          result: {
            ...fail(current, otherPlanText(item)),
            hasOtherPlan: true,
          },
        };
      if (!isSameRun()) return { result: refuseOld(current) };
      approving = { item: id, step: "Starting" };
      frozen = snapshot;
      tester.update([]);
      hasBegun = true;
      return { item, current, planned: plan.files, lock, look };
    } finally {
      if (!hasBegun) await lock.release();
    }
  }

  async function withdraw({
    item: id,
    approvedAt,
    plan,
  }: Extract<BookAction, { type: "withdraw" }>): Promise<ActionResult> {
    const lock = approving ? null : await store.lockApproval(null);
    if (!lock) {
      const current = await refresh();
      return fail(current, busyText(current));
    }
    try {
      const current = await refresh();
      const { review, snapshot } = current;
      const blocked = blockedText(current);
      if (blocked !== null) return fail(current, blocked);
      const item = review.item(id);
      if (!item) return fail(current, `There is no item "${id}".`);
      const approval = own(snapshot.facts.approvals, id);
      if (!approval) return fail(current, noApprovalText(item));
      if (approval.approvedAt !== approvedAt)
        return fail(current, changedText(item));
      // The marks come back from the approval file, and are about the app of now.
      const look = await lookAt(current, id, 0);
      const undo: ((now: SavedReview) => SavedReview)[] = [];
      const problem = await files.removeApproval(
        { appDir, config: snapshot.config },
        item,
        approval,
        plan,
        async (changes) => {
          if (!lock.isHeld()) throw new Error(LOST_LOCK);
          await store.update((saved) => {
            // Only the tag of the story changes, so the marks still count.
            const kept = keepApproval(
              createReview(snapshot.facts, saved),
              id,
              Date.now(),
              look?.lists,
            );
            const moved = dropUnusedLists(
              moveLists(
                moveSources(kept, sourcesAfter(snapshot.facts, changes)),
                changes,
              ),
            );
            undo.push((now) => (isDeepStrictEqual(now, moved) ? saved : now));
            return moved;
          });
        },
      );
      // The last look at the files can still find an edit. Every file then has
      // its old text again, so the marks have to be of that text too.
      if (problem !== null) for (const back of undo) await store.update(back);
      const next = await refresh();
      return problem === null
        ? { ok: true, state: next.state }
        : fail(next, problem);
    } finally {
      await lock.release();
    }
  }

  /** Reads no review, because a wrong setting can be why Storybook has an error. */
  async function writeSettings(
    request: SettingsRequest,
  ): Promise<SettingsAnswer> {
    const lock = approving ? null : await store.lockApproval(null);
    if (!lock)
      return {
        kind: "refused",
        error: approving
          ? "An approval is running. Save again when it ends."
          : "An approval is running in another studio. Save again when it ends. If no other studio runs, delete the folder .design-kit/approval-lock.",
      };
    try {
      return await saveSettings(appDir, request);
    } finally {
      await lock.release();
    }
  }

  /**
   * Someone who has a cursor hears about everything after it. So nobody gets one
   * before the review that they saw is saved, for this studio and every other.
   */
  async function keepSeen({
    snapshot: { facts },
    stored,
    isVerified,
  }: Current): Promise<StoredReview> {
    if (stored.saved.seen !== null) return stored;
    const kept = isVerified
      ? await store.update((saved, approvingElsewhere) =>
          saved.seen === null && approvingElsewhere === null
            ? { ...saved, seen: seenNow(facts, saved) }
            : saved,
        )
      : stored;
    if (kept.saved.seen === null) throw new Error(NOT_READY);
    return kept;
  }

  async function waitForEvents({
    after,
    milliseconds,
    accept = () => true,
    signal,
  }: EventWait): Promise<EventAnswer> {
    const deadline = Date.now() + milliseconds;
    let from = after;
    for (;;) {
      // Storybook can have an error while an agent edits a story.
      const { saved } = await track(readCurrent).then(
        keepSeen,
        async (error: unknown) => {
          const stored = await store.read();
          if (stored.saved.seen === null) throw error;
          return stored;
        },
      );
      const { lastEvent, events } = saved;
      from ??= lastEvent;
      const oldest = events[0]?.id ?? lastEvent + 1;
      // A new review counts from 1 again.
      if (from > lastEvent || from < oldest - 1)
        return {
          events: events.filter(accept),
          cursor: lastEvent,
          hasMissed: true,
        };
      const since = from;
      const found = events.filter((event) => event.id > since && accept(event));
      const left = deadline - Date.now();
      if (found.length > 0 || left <= 0 || isClosed || signal?.aborted)
        return { events: found, cursor: lastEvent, hasMissed: false };
      await sleep(Math.min(left, EVENT_POLL_MS), undefined, { signal }).catch(
        () => {},
      );
    }
  }

  const act: ReviewBook["act"] = (action, actor, isSameRun = () => true) =>
    track(() => run(action, actor, isSameRun));
  return {
    readState: async (actor = { role: "reviewer" }) =>
      viewOf(await track(readCurrent), actor),
    inspectPreviews: (ids, inspect) =>
      track(() =>
        enqueue(async () => {
          if (!previews || approving || !(await previews.refresh())) return;
          const { snapshot, isVerified, state } = await refresh();
          if (!isVerified || state.approving || !snapshot.followed) return;
          const { lists } = snapshot.followed;
          const items = new Map(
            snapshot.facts.items.map((item) => [item.id, item]),
          );
          inspect(
            ids.map(({ item: id, isAsked }) => {
              const item = items.get(id);
              const change = lists.changed(id, isAsked);
              return {
                item: id,
                change: change && {
                  ...change,
                  at: Math.max(change.at, approvalEndedAt),
                },
                hasReport: item !== undefined && previews.files.hasReport(item),
              };
            }),
          );
        }),
      ),
    act,
    waitForEvents,
    readLastEvent: async () => (await store.read()).saved.lastEvent,
    noteAgent: () => {
      hasAgent = true;
    },
    markAddressed: (change, name) =>
      act({ type: "mark-addressed", ...change }, { role: "agent", name }),
    planApproval: (id) =>
      track(async () => {
        const current = await readCurrent();
        const { review, snapshot, state } = current;
        const item = review.item(id);
        if (!item) return null;
        const blocked = state.approving
          ? "An approval is running. Try again after it."
          : blockedText(current);
        return blocked === null
          ? readPlan(snapshot, item)
          : { files: [], problem: blocked, version: "" };
      }),
    planWithdrawal: (id) =>
      track(async () => {
        const { review, snapshot } = await readCurrent();
        const item = review.item(id);
        if (!item) return null;
        const approval = own(snapshot.facts.approvals, id);
        const options = { appDir, config: snapshot.config };
        return approval
          ? files.planWithdrawal(options, item, approval)
          : { files: [], problem: noApprovalText(item), version: "" };
      }),
    saveSettings: (request) =>
      track(() => enqueue(() => writeSettings(request))),
    countReopened: (previews) =>
      track(async () => {
        const { snapshot, stored, isVerified } = await readCurrent();
        return isVerified
          ? countReopened(snapshot.facts, stored.saved, previews)
          : null;
      }),
    readRoutes: () =>
      track(async () => {
        const { config: current } = (await readCurrent()).snapshot;
        return readPages(appDir, current).map(({ files: _, ...page }) => page);
      }),
    readSitePages: () =>
      track(async () => {
        const { facts, config: current } = (await readCurrent()).snapshot;
        const pages = readPages(appDir, current);
        if (pageSources?.config !== current)
          pageSources = {
            config: current,
            reader: createSourceReader({ appDir, config: current }),
          };
        const found = await pageSources.reader.readPages(
          facts.items,
          pages.map(({ files }) => files),
        );
        return pages.map(({ files: _, ...page }, index) => ({
          ...page,
          ...(found[index] ?? { item: null, uses: [] }),
        }));
      }),
    close: async () => {
      isClosed = true;
      await tester.close();
      while (pending.size > 0) await Promise.all(pending);
    },
  };
}

/** The server knows the reviewer's name, and no request can choose it. */
const nameActor = (actor: Actor, reviewer: string | null): Actor =>
  actor.role === "agent"
    ? actor
    : { role: "reviewer", ...(reviewer !== null && { name: reviewer }) };

const LOST_LOCK =
  "Someone deleted .design-kit/approval-lock, so another studio may change the same files. Nothing was approved or withdrawn. Try again.";

const staleText = ({ file }: ChangedFile): string =>
  `${file} changed after Storybook started, so the preview can show old code. Nothing was saved. Storybook starts again when the edits pause. Look at the new preview, then try again.`;

const loadingText = (file: string): string =>
  `A preview still loads ${file}, so nobody knows yet which files it uses. Nothing was saved. Try again when the preview has loaded.`;

const readNothingShown = () =>
  Promise.resolve({ items: {}, shared: {}, takes: new Map() });

const noApprovalText = ({ name }: ReviewItem): string =>
  `${name} has no approval to withdraw.`;

const notReadyText = (
  { name }: ReviewItem,
  missing: readonly { text: string }[],
): string =>
  `${name} is not ready. ${missing.map(({ text }) => text).join(" ")}`;

const otherPlanText = ({ name }: ReviewItem): string =>
  changedText({ name: `The list of files that Approve changes for ${name}` });

function viewOf({ snapshot, stored, state }: Current, actor: Actor) {
  if (actor.role === "reviewer") return state;
  const review = createAgentReview(snapshot.facts, stored.saved);
  return { ...state, ...describeReview(review) };
}

/**
 * The reviewer compared the designs before they approved. An edit of one during
 * the checks can change their answer.
 */
function findDesignEdit({
  designs,
  before,
  after,
  changes,
}: {
  designs: readonly DesignStory[];
  before: Facts;
  after: Facts;
  changes: readonly FileChange[];
}): string | null {
  const edited = designs.find(({ file }) => {
    const expected = followChanges(filesOfDesign(before, file), changes);
    const found = filesOfDesign(after, movedPath(file, changes));
    return sourceOf(expected) !== sourceOf(found);
  });
  return edited
    ? `The design ${edited.design} changed during the approval. Compare the designs again.`
    : null;
}

const filesOfDesign = ({ designSources = {} }: Facts, story: string) =>
  own(designSources, story)?.files ?? {};

const movedPath = (path: string, changes: readonly FileChange[]): string =>
  changes.find(({ from }) => from === path)?.to ?? path;

const hasSameItems = (a: SavedReview, b: SavedReview): boolean =>
  JSON.stringify(a.seen?.items) === JSON.stringify(b.seen?.items);

/**
 * True when what `current` found is still true for `saved`. A studio with an old
 * approval in memory would report a withdrawal that did not happen.
 */
const isCurrentFor = (
  saved: SavedReview,
  { isVerified, stored }: Current,
): boolean => isVerified && hasSameItems(saved, stored.saved);

const sourceOf = (files: ItemFacts["files"]): string =>
  sha256(JSON.stringify(Object.entries(files)));

/** The source of each item before and after Design-Kit changed these files. */
const sourcesAfter = (
  { sources }: Facts,
  changes: readonly FileChange[],
): Record<string, MovedSource> =>
  Object.fromEntries(
    Object.entries(sources).map(([id, { files, source }]) => [
      id,
      { from: source, to: sourceOf(followChanges(files, changes)) },
    ]),
  );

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
