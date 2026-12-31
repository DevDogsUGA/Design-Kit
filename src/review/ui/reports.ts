/** Sends what the previews found to the server, one request after the other. */
import { WATCHER_WAIT_MS } from "../../storybook/review-settings";
import {
  type CheckIssue,
  type ReviewState,
  UNCHECKED,
  type VariationKey,
} from "../contract";
import type { ReviewItem } from "../items";
import { keepPlay } from "../play-answers";
import type { Act, Failure } from "./data";
import type { StoryResult } from "./story-frame";

/** Frames of one group finish together, so their results travel together. */
const GATHER_MS = 250;
/** Time until a check runs again after the server gave no answer. */
const AGAIN_MS = 5000;
/** How long an edit can come after the page that it makes old. */
const LATE_MS = 5000;
/**
 * How long the notice of a restart can come after a check or mark. Derived from
 * the addon's wait limit plus edit latency and polling margin so both stay in sync.
 */
export const RESTART_LATE_MS = WATCHER_WAIT_MS + LATE_MS + 5_000;

/** True when an edit that comes now can be about what this was sent for. */
export const isLate = ({ at }: { at: number }): boolean =>
  Date.now() - at < LATE_MS;
/** The same for a restart of Storybook that begins now. */
const isBeforeRestart = ({ at }: { at: number }): boolean =>
  Date.now() - at < RESTART_LATE_MS;

/** Why the last pictures of an item, or of all items, can be of old code. */
export type OldCode = { edit: string } | "restart";

/** The marks that can be about the old code. */
export const marksToTakeBack = <T extends { item: string; at: number }>(
  marks: readonly T[],
  because: OldCode,
): T[] =>
  marks.filter((mark) =>
    because === "restart"
      ? isBeforeRestart(mark)
      : mark.item === because.edit && isLate(mark),
  );

/** What a preview found in one variation. */
export interface Report {
  item: Pick<ReviewItem, "id" | "file">;
  variation: VariationKey;
  result: Pick<StoryResult, "code" | "issues" | "framePage">;
  /** The run of Storybook of the preview. Null opens the check again. */
  run: number | null;
  /** The reviewer ran the check, and did not only open the preview. */
  isAsked?: boolean;
}

/** The text of a check that stays open, because axe should have sent a report. */
export const NO_AXE_REPORT = "Axe sent no report.";

/** Why no approval can start while a check has no saved result. */
const runsAgain = ({ item }: Report): Failure => ({
  error: `A check result of ${item.id} could not be saved, so the check runs again. Approve when it has ended.`,
});

/**
 * The later report, with what the server must still hear from an earlier one
 * about the same code and run: the reviewer's request and a failed play function.
 */
function join(before: Report | undefined, report: Report): Report {
  if (
    report.run === null ||
    before?.run !== report.run ||
    before.result.code !== report.result.code
  )
    return report;
  const { result, isAsked } = report;
  const { issues } = result;
  return {
    ...report,
    result: {
      ...result,
      issues: keepPlay(before.result.issues, { issues, isAsked }),
    },
    isAsked: isAsked || before.isAsked,
  };
}

/** What a story that ended says about its checks. */
export function issuesOf(story: {
  /** Null when axe sent none. */
  report: readonly CheckIssue[] | null;
  /** An error, or a failed play function. */
  failures: readonly CheckIssue[];
  isDocs: boolean;
  /** The story or the project turned axe off. */
  isAxeOff: boolean;
  isAxeInstalled: boolean;
}): CheckIssue[] {
  const { report, failures } = story;
  const isDone =
    report !== null ||
    story.isDocs ||
    story.isAxeOff ||
    !story.isAxeInstalled ||
    // The story shows nothing that axe could check.
    failures.some(({ rule }) => rule === "error");
  return [
    ...failures,
    ...(report ?? []),
    ...(isDone ? [] : [{ rule: UNCHECKED, text: NO_AXE_REPORT }]),
  ];
}

export interface ReportQueue {
  add: (report: Report) => void;
  /**
   * Opens the checks again whose results are only just sent. An edit came, so
   * they can be about old code.
   */
  takeBack: (item: string) => void;
  /** Storybook starts again. The checks of its last results run again. */
  takeBackAll: () => void;
  /** Sends everything now. Returns why a result is not saved. */
  flush: () => Promise<Failure | null>;
  /** Takes the newest review. */
  update: (state: ReviewState) => void;
  updateRun: (run: number) => void;
  stop: () => void;
}

export function createReportQueue(
  act: Act,
  handlers: {
    /** Null when nothing failed, or when the checks run again. */
    onFailure: (failure: Failure | null) => void;
    /**
     * Results that the server did not save. An approval or a command moved the
     * files, or another studio found something newer. So nobody may send them
     * again, and their checks must run again. A draft can have a new id.
     */
    onUnsaved: (reports: Report[]) => void;
  },
): ReportQueue {
  let state: ReviewState | null = null;
  let currentRun: number | null = null;
  /** A refused item needs new previews, even if its review changes again. */
  const parked = new Map<
    string,
    { run: number; reports: Map<string, Report> }
  >();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<Failure | null> | null = null;
  /** The last result of each variation that is not sent. */
  const waiting = new Map<string, Report>();
  /** Results that are not saved, until the variation has a new one. */
  const unsaved = new Map<string, Report & { runsAgain: boolean }>();
  /** Why. The checks can run again when the review is newer than this. */
  let failure: (Failure & { revision: number; isQuiet: boolean }) | null = null;
  let pause: ReturnType<typeof setTimeout> | undefined;
  let recent: (Report & { at: number })[] = [];

  const nameOf = ({ item, variation }: Report) => `${item.id} ${variation}`;
  /** The variation has other code now, or its color scheme left the app. */
  const isOther = (now: ReviewState, { item, variation, result }: Report) =>
    now.items[item.id]?.code !== result.code ||
    !now.project.colorSchemes.some((scheme) =>
      variation.endsWith(`/${scheme}`),
    );

  /** An answer to a request can be older than what the page has read since. */
  function take(next: ReviewState | undefined) {
    if (next && next.revision >= (state?.revision ?? 0)) state = next;
    if (!state) return;
    if (state.approving) {
      for (const report of waiting.values()) lose(report);
      waiting.clear();
      return;
    }
    if (!failure || state.revision > failure.revision) runAgain();
  }
  function lose(report: Report) {
    unsaved.set(nameOf(report), { ...report, runsAgain: false });
  }
  function runAgain() {
    clearTimeout(pause);
    if (failure) handlers.onFailure(null);
    failure = null;
    const reports = [...unsaved.values()].filter(({ runsAgain }) => !runsAgain);
    for (const report of reports)
      unsaved.set(nameOf(report), { ...report, runsAgain: true });
    if (reports.length > 0) handlers.onUnsaved(reports);
  }
  /** Everything about the first item that waits, from the same run. */
  function nextBatch(now: ReviewState) {
    for (const [name, report] of waiting)
      // The code changed since, and its previews load again.
      if (isOther(now, report)) waiting.delete(name);
    const [first] = waiting.values();
    const review = first && now.items[first.item.id];
    return review
      ? {
          review,
          item: first.item.id,
          batch: [...waiting.values()].filter(
            ({ item, run }) => item.id === first.item.id && run === first.run,
          ),
          run: first.run,
        }
      : null;
  }
  async function sendAll(): Promise<void> {
    for (;;) {
      take(undefined);
      const next = state && nextBatch(state);
      if (!next) return;
      const { item, review, batch, run } = next;
      for (const report of batch) waiting.delete(nameOf(report));
      const pages = batch.flatMap(({ result }) => result.framePage ?? []);
      const outcome = await act(
        {
          type: "report-checks",
          // The server wants the newest one. A result depends on the code only.
          ...{ item, source: review.source },
          results: batch.map(({ variation, result, isAsked }) => ({
            variation,
            issues: result.issues,
            ...(isAsked && { isAsked }),
          })),
        },
        run ?? undefined,
        run !== null && pages.length > 0 ? Math.min(...pages) : undefined,
      );
      const now = outcome.state;
      if (!outcome.ok && outcome.isStale && run !== null) {
        if (currentRun !== null && currentRun > run) handlers.onUnsaved(batch);
        else {
          const reports = new Map(
            batch.map((report) => [nameOf(report), report]),
          );
          parked.set(item, { run, reports });
          for (const [name, report] of waiting)
            if (report.item.id === item && report.run === run) {
              reports.set(name, join(reports.get(name), report));
              waiting.delete(name);
            }
        }
      } else if (!outcome.ok) {
        for (const report of batch) {
          // A newer result can wait under the same name.
          const newer = waiting.get(nameOf(report));
          if (newer) waiting.set(nameOf(report), join(report, newer));
          else if (!(now && isOther(now, report))) lose(report);
        }
        // A decision or the color schemes changed, or an approval began. The
        // reviewer need not know.
        const isKnown =
          now &&
          (now.approving ||
            now.items[item]?.source !== review.source ||
            batch.some((report) => isOther(now, report)));
        if (!isKnown) {
          failure = {
            error: outcome.error,
            ...(outcome.details !== undefined && { details: outcome.details }),
            revision: now?.revision ?? Infinity,
            // The checks run again by themselves, so nobody has to act.
            isQuiet: outcome.isFromOldPreview === true,
          };
          clearTimeout(pause);
          // A poll brings no state when nothing changed.
          if (!now) pause = setTimeout(runAgain, AGAIN_MS);
        }
      }
      take(now);
    }
  }
  function flush(): Promise<Failure | null> {
    clearTimeout(timer);
    timer = undefined;
    running ??= sendAll().then(() => {
      running = null;
      const shown = failure?.isQuiet ? null : failure;
      handlers.onFailure(shown);
      for (const [name, report] of unsaved)
        if (report.runsAgain && state && isOther(state, report))
          unsaved.delete(name);
      const [first] = unsaved.values();
      return shown ?? (first ? runsAgain(first) : null);
    });
    return running;
  }
  function add(report: Report) {
    const name = nameOf(report);
    const held = parked.get(report.item.id);
    if (held && held.run === report.run) {
      held.reports.set(name, join(held.reports.get(name), report));
      return;
    }
    const before = waiting.get(name) ?? unsaved.get(name);
    unsaved.delete(name);
    waiting.set(name, join(before, report));
    timer ??= setTimeout(() => void flush(), GATHER_MS);
  }
  function openAgain({ at: _, ...report }: Report & { at: number }) {
    const issues = [{ rule: UNCHECKED, text: "The code just changed." }];
    const result = { ...report.result, issues };
    // The reviewer asked for the check, and not for this.
    add({ ...report, result, run: null, isAsked: false });
  }

  return {
    add(report) {
      recent = [
        ...recent.filter(isBeforeRestart),
        { ...report, at: Date.now() },
      ];
      add(report);
    },
    takeBack(item) {
      for (const report of recent)
        if (report.item.id === item && isLate(report)) openAgain(report);
      recent = recent.filter((report) => report.item.id !== item);
    },
    takeBackAll() {
      const reports = recent.filter(isBeforeRestart);
      recent = [];
      reports.forEach(openAgain);
      if (reports.length > 0) handlers.onUnsaved(reports);
    },
    flush,
    update: take,
    updateRun(run) {
      currentRun = run;
      for (const [item, held] of parked)
        if (held.run < run) {
          parked.delete(item);
          handlers.onUnsaved([...held.reports.values()]);
        }
    },
    stop() {
      clearTimeout(timer);
      clearTimeout(pause);
    },
  };
}
