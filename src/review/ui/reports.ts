/** Sends what the previews found to the server, one request after the other. */
import {
  type CheckIssue,
  type ReviewState,
  UNCHECKED,
  type VariationKey,
} from "../contract";
import type { ReviewItem } from "../items";
import type { Act, Failure } from "./data";
import type { StoryResult } from "./story-frame";

/** Frames of one group finish together, so their results travel together. */
const GATHER_MS = 250;
/** Time until a result that could not be saved is sent again. */
const AGAIN_MS = 5000;
/** How long an edit can come after the page that it makes old. */
const LATE_MS = 5000;

/** True when an edit that comes now can be about what this was sent for. */
export const isLate = ({ at }: { at: number }): boolean =>
  Date.now() - at < LATE_MS;

/** What a preview found in one variation. */
export interface Report {
  item: Pick<ReviewItem, "id" | "file">;
  variation: VariationKey;
  result: Pick<StoryResult, "code" | "issues">;
}

/** The text of a check that stays open, because axe should have sent a report. */
export const NO_AXE_REPORT = "Axe sent no report.";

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
  /** Sends everything now. Returns why a result is not saved. */
  flush: () => Promise<Failure | null>;
  /** Takes the newest review. */
  update: (state: ReviewState) => void;
  stop: () => void;
}

export function createReportQueue(
  act: Act,
  handlers: {
    /** Null when everything is saved. */
    onFailure: (failure: Failure | null) => void;
    /**
     * Results from the time of an approval. The files moved, so they can be
     * wrong, and a draft can have a new id.
     */
    onInterrupted: (reports: Report[]) => void;
  },
): ReportQueue {
  let state: ReviewState | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<Failure | null> | null = null;
  /** The last result of each variation that is not saved. */
  const waiting = new Map<string, Report>();
  let interrupted: Report[] = [];
  let recent: (Report & { at: number })[] = [];

  /** An answer to a request can be older than what the page has read since. */
  function take(next: ReviewState | undefined) {
    if (next && next.revision >= (state?.revision ?? 0)) state = next;
    if (state?.approving) {
      interrupted.push(...waiting.values());
      waiting.clear();
    } else if (interrupted.length > 0) {
      handlers.onInterrupted(interrupted);
      interrupted = [];
    }
  }
  /** Everything about the first item that waits. */
  function nextBatch(now: ReviewState) {
    for (const [name, { item, result }] of waiting)
      // The code changed since, and its previews load again.
      if (now.items[item.id]?.code !== result.code) waiting.delete(name);
    const [first] = waiting.values();
    const review = first && now.items[first.item.id];
    return review
      ? {
          review,
          item: first.item.id,
          batch: [...waiting].filter(
            ([, { item }]) => item.id === first.item.id,
          ),
        }
      : null;
  }
  async function sendAll(): Promise<Failure | null> {
    for (;;) {
      take(undefined);
      const next = state && nextBatch(state);
      if (!next) return null;
      const { item, review, batch } = next;
      const outcome = await act({
        type: "report-checks",
        ...{ item, source: review.source },
        results: batch.map(
          ([
            ,
            {
              variation,
              result: { issues },
            },
          ]) => ({
            variation,
            issues,
          }),
        ),
      });
      if (outcome.ok)
        // A newer result can wait under the same name.
        for (const [name, report] of batch)
          if (waiting.get(name) === report) waiting.delete(name);
      const before = state;
      take(outcome.state);
      if (outcome.ok) continue;
      // A decision changes the source and not the code. The result still counts.
      const now = outcome.state?.items[item];
      const isOther = now?.source !== review.source || outcome.state?.approving;
      if (!outcome.state || state === before || !isOther) return outcome;
    }
  }
  function flush(): Promise<Failure | null> {
    clearTimeout(timer);
    timer = undefined;
    running ??= sendAll().then((failure) => {
      running = null;
      handlers.onFailure(failure);
      if (waiting.size > 0) timer ??= setTimeout(() => void flush(), AGAIN_MS);
      return failure;
    });
    return running;
  }
  function add(report: Report) {
    waiting.set(`${report.item.id} ${report.variation}`, report);
    timer ??= setTimeout(() => void flush(), GATHER_MS);
  }

  return {
    add(report) {
      recent = [...recent.filter(isLate), { ...report, at: Date.now() }];
      add(report);
    },
    takeBack(item) {
      for (const { at, ...report } of recent) {
        if (report.item.id !== item || !isLate({ at })) continue;
        const issues = [{ rule: UNCHECKED, text: "The code just changed." }];
        add({ ...report, result: { ...report.result, issues } });
      }
      recent = recent.filter((report) => report.item.id !== item);
    },
    flush,
    update: take,
    stop: () => clearTimeout(timer),
  };
}
