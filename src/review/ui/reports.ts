/** Sends what the previews found to the server, one request after the other. */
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
/** Time until a result goes to the server again after a refusal for the moment. */
const FOR_NOW_MS = 1000;
/** How long a refused result waits for a restart before the reviewer hears it. */
const PATIENCE_MS = 30_000;
/** What a preview found in one variation. */
export interface Report {
  item: Pick<ReviewItem, "id" | "file">;
  variation: VariationKey;
  result: Pick<StoryResult, "code" | "issues">;
  /** The run of Storybook of the preview. */
  run: number;
  /** The reviewer ran the check, and did not only open the preview. */
  isAsked?: boolean;
}

/** A variation whose check has to run. */
export type AskedCheck = Pick<Report, "item" | "variation" | "isAsked">;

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
  if (before?.run !== report.run || before.result.code !== report.result.code)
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
  /**
   * The reviewer runs these checks. When Storybook starts again before all of
   * them are saved, every check of the item runs again, because the edit behind
   * the restart can have taken back the results that were saved.
   */
  begin: (item: Report["item"], variations: readonly VariationKey[]) => void;
  /** A variation of such a run gave no result in time. */
  skip: (item: Report["item"], variation: VariationKey) => void;
  add: (report: Report) => void;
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
    onUnsaved: (reports: AskedCheck[]) => void;
  },
): ReportQueue {
  let state: ReviewState | null = null;
  let currentRun: number | null = null;
  /** A refused item needs new previews, even if its review changes again. */
  const parked = new Map<
    string,
    {
      run: number;
      reports: Map<string, Report>;
      error: string;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  /** By item id, the first refusal since its last saved result. */
  const refusedAt = new Map<string, number>();
  /** By item id. What the reviewer asked for, until all of it is saved. */
  const runs = new Map<
    string,
    {
      item: Report["item"];
      variations: Set<VariationKey>;
      left: Set<VariationKey>;
    }
  >();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<Failure | null> | null = null;
  /** The last result of each variation that is not sent. */
  const waiting = new Map<string, Report>();
  /** Results that are not saved, until the variation has a new one. */
  const unsaved = new Map<string, Report & { runsAgain: boolean }>();
  /** Why. The checks can run again when the review is newer than this. */
  let failure:
    | (Failure & {
        revision: number;
        isQuiet: boolean;
        /** Only a restart can help, and it did not come in time. */
        needsRestart?: boolean;
      })
    | null = null;
  let pause: ReturnType<typeof setTimeout> | undefined;

  const nameOf = ({ item, variation }: AskedCheck) => `${item.id} ${variation}`;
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
  function settle(id: string, variations: readonly VariationKey[]) {
    const known = runs.get(id);
    for (const variation of variations) known?.left.delete(variation);
    if (known?.left.size === 0) runs.delete(id);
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
  function park(
    item: string,
    run: number,
    batch: readonly Report[],
    { error, isForNow }: { error: string; isForNow?: boolean },
  ) {
    const reports = new Map(batch.map((report) => [nameOf(report), report]));
    for (const [name, report] of waiting)
      if (report.item.id === item && report.run === run) {
        reports.set(name, join(reports.get(name), report));
        waiting.delete(name);
      }
    const since = refusedAt.get(item) ?? Date.now();
    refusedAt.set(item, since);
    const left = Math.max(0, since + PATIENCE_MS - Date.now());
    const wait = isForNow ? Math.min(FOR_NOW_MS, left) : left;
    clearTimeout(parked.get(item)?.timer);
    const timer = setTimeout(() => endWait(item), wait);
    parked.set(item, { run, reports, error, timer });
  }
  /** Tries again, or says after a while that nothing happened. */
  function endWait(item: string) {
    const held = parked.get(item);
    if (!held) return;
    parked.delete(item);
    const since = refusedAt.get(item) ?? 0;
    if (Date.now() - since < PATIENCE_MS) {
      for (const [name, report] of held.reports) waiting.set(name, report);
      void flush();
      return;
    }
    refusedAt.delete(item);
    for (const report of held.reports.values()) lose(report);
    failure = {
      error: `The check results of ${item} are not saved after 30 seconds. ${held.error} You can also press "Run checks".`,
      revision: state?.revision ?? 0,
      ...{ isQuiet: false, needsRestart: true },
    };
    handlers.onFailure(failure);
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
        run,
      );
      const now = outcome.state;
      if (outcome.ok || !outcome.isStale) refusedAt.delete(item);
      if (outcome.ok && run === (currentRun ?? run))
        settle(
          item,
          batch.map(({ variation }) => variation),
        );
      if (!outcome.ok && outcome.isStale) {
        if (currentRun !== null && currentRun > run) handlers.onUnsaved(batch);
        else park(item, run, batch, outcome);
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
  return {
    begin(item, variations) {
      const [asked, left] = [new Set(variations), new Set(variations)];
      runs.set(item.id, { item, variations: asked, left });
    },
    skip(item, variation) {
      runs.get(item.id)?.variations.delete(variation);
      settle(item.id, [variation]);
    },
    add,
    flush,
    update: take,
    updateRun(run) {
      const isNew = currentRun !== null && run > currentRun;
      currentRun = run;
      for (const [item, held] of parked)
        if (held.run < run) {
          clearTimeout(held.timer);
          parked.delete(item);
          refusedAt.delete(item);
          handlers.onUnsaved([...held.reports.values()]);
        }
      if (!isNew) return;
      if (failure?.needsRestart) runAgain();
      for (const known of runs.values()) {
        const listed = state?.items[known.item.id]?.variations ?? [];
        known.left = new Set([
          ...known.variations,
          ...listed.map(({ key }) => key),
        ]);
        const checks = [...known.left].map((variation) => ({
          ...{ item: known.item, variation },
          isAsked: known.variations.has(variation),
        }));
        for (const name of checks.map(nameOf)) {
          const report = unsaved.get(name);
          if (report) unsaved.set(name, { ...report, runsAgain: true });
        }
        handlers.onUnsaved(checks);
      }
    },
    stop() {
      clearTimeout(timer);
      clearTimeout(pause);
      for (const { timer } of parked.values()) clearTimeout(timer);
    },
  };
}
