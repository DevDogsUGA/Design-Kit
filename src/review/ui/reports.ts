/** Sends what the previews found to the server, one request after the other. */
import {
  type CheckIssue,
  type ReviewState,
  UNCHECKED,
  type Variation,
  type VariationKey,
} from "../contract";
import { type Act, changedItem, type Failure } from "./data";
import type { StoryResult } from "./story-frame";

/** Frames of one group finish together, so their results travel together. */
const GATHER_MS = 250;

const textOf = (issues: readonly CheckIssue[]) =>
  JSON.stringify(issues.map(({ rule, text, target }) => [rule, text, target]));

/** What a preview found in one variation. */
export interface Report {
  item: string;
  variation: VariationKey;
  result: Pick<StoryResult, "source" | "issues">;
  /** Loads the variation again when its result could not be saved. */
  again: () => void;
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

/** Results about one source of one item. The server takes them together. */
interface Batch {
  item: string;
  source: string;
  found: Map<VariationKey, Report>;
}

export interface ReportQueue {
  add: (report: Report) => void;
  /** Takes the newest review. */
  update: (state: ReviewState | null) => void;
  stop: () => void;
}

export function createReportQueue(
  act: Act,
  onFailure: (failure: Failure | null) => void,
): ReportQueue {
  let state: ReviewState | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let isSending = false;
  const waiting = new Map<string, Batch>();
  /**
   * The last result that went to the server for each variation. `state` is
   * older while a request is on its way.
   */
  const sent = new Map<string, { source: string; text: string }>();
  /**
   * Reports from the time of an approval. The files move, so a result can be
   * wrong. Their previews load again when it ends.
   */
  let paused: Report[] = [];

  function resume() {
    if (!state || state.approving) return;
    const reports = paused;
    paused = [];
    // A draft can have a new id now. Its previews are new too.
    for (const { item, again } of reports) if (state.items[item]) again();
  }

  const nameOf = ({ item, variation }: Report) => `${item} ${variation}`;
  /** The server has a result only when both the last one and `state` agree. */
  function isNew(report: Report, variations: readonly Variation[]): boolean {
    const known = variations.find(({ key }) => key === report.variation);
    if (!known) return false;
    const { source, issues } = report.result;
    const text = textOf(issues);
    const last = sent.get(nameOf(report));
    return (
      known.issues === null ||
      textOf(known.issues) !== text ||
      (last?.source === source && last.text !== text)
    );
  }

  async function send({ item, source, found }: Batch) {
    const reports = [...found.values()];
    if (state?.approving) {
      paused.push(...reports);
      return;
    }
    const review = state?.items[item];
    // The code changed since, and its previews render again.
    if (review?.source !== source) return;
    const fresh = reports.filter((report) => isNew(report, review.variations));
    if (fresh.length === 0) return;
    for (const report of fresh)
      sent.set(nameOf(report), { source, text: textOf(report.result.issues) });
    const action = {
      type: "report-checks",
      ...{ item, source },
      results: fresh.map(({ variation, result: { issues } }) => ({
        variation,
        issues,
      })),
    } as const;
    const outcome = await act(action);
    if (outcome.ok) {
      onFailure(null);
      return;
    }
    for (const report of fresh) sent.delete(nameOf(report));
    if (outcome.state?.approving) {
      paused.push(...fresh);
      // The approval can end before this answer comes.
      if ((state?.revision ?? 0) > outcome.state.revision) resume();
    } else if (changedItem(action, outcome) !== null)
      for (const { again } of fresh) again();
    else onFailure(outcome);
  }

  /** The next request waits for the answer, so two results keep their order. */
  async function flush() {
    timer = undefined;
    if (isSending) return;
    isSending = true;
    for (const [key, batch] of waiting) {
      waiting.delete(key);
      await send(batch);
    }
    isSending = false;
  }

  return {
    add(report) {
      const { item, variation, result } = report;
      const key = `${item} ${result.source}`;
      const batch = waiting.get(key) ?? {
        ...{ item, source: result.source },
        found: new Map(),
      };
      batch.found.set(variation, report);
      waiting.set(key, batch);
      timer ??= setTimeout(() => void flush(), GATHER_MS);
    },
    update(next) {
      state = next;
      resume();
    },
    stop: () => clearTimeout(timer),
  };
}
