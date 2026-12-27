import { Play, Undo2 } from "lucide-react";
import {
  canWaive,
  type CheckIssue,
  type ItemReview,
  UNCHECKED,
  type Variation,
} from "../contract";
import type { ReviewItem } from "../items";
import { isTesting } from "../play-answers";
import { DEVICE_IDS, DEVICES } from "../project";
import type { CheckRun, Reports } from "./check-run";
import { count, FailureNote, listNames, useAction, useStudio } from "./context";
import { NO_AXE_REPORT } from "./reports";
import { isCovered } from "./status";
import { cls } from "./ui";

/** What the checks found, and nobody accepted. */
export const openIssues = ({ issues }: Variation) =>
  (issues ?? []).filter(
    ({ isWaived, rule }) => !isWaived && rule !== UNCHECKED,
  );

export const isUnchecked = ({ issues }: Variation): boolean =>
  issues === null || issues.some(({ rule }) => rule === UNCHECKED);

/** A play function failed in the preview, and its story test decides. */
export const hasRunningTest = ({ issues }: Variation): boolean =>
  issues?.some(isTesting) ?? false;

function countChecks(variations: readonly Variation[]) {
  const failed = variations.filter((variation) => openIssues(variation).length);
  const unchecked = variations.filter(isUnchecked);
  const open = new Set([...failed, ...unchecked]).size;
  return {
    failed: failed.length,
    unchecked: unchecked.length,
    passed: variations.length - open,
  };
}

export function CheckSummary({
  variations,
  isApproved,
}: {
  variations: readonly Variation[];
  /** An approval needs every check, so they passed then. */
  isApproved: boolean;
}) {
  const { unchecked, failed, passed } = countChecks(variations);
  const testing = variations.filter(hasRunningTest).length;
  if (failed > 0) return <span className="failed">{failed} failed</span>;
  if (unchecked > testing)
    return (
      <span>
        {isApproved
          ? "Passed at the approval"
          : `${unchecked - testing} not run`}
      </span>
    );
  if (testing > 0) return <span>{testing} running</span>;
  return <span className="done">{passed} passed</span>;
}

/** One rule in one story. Its variations often fail in the same way. */
interface Finding {
  story: string;
  isWaived: boolean;
  canUndo: boolean;
  issue: CheckIssue;
  variations: Variation[];
}

function findingsIn(variations: readonly Variation[]): Finding[] {
  const found = new Map<string, Finding>();
  for (const variation of variations)
    for (const issue of variation.issues ?? []) {
      // The step says it in its own words.
      if (issue.rule === UNCHECKED) continue;
      const { story } = variation;
      const key = `${story} ${issue.rule}`;
      const known = found.get(key);
      if (!known)
        found.set(key, {
          ...{ story, issue },
          isWaived: issue.isWaived,
          canUndo: issue.canUndoWaiver,
          variations: [variation],
        });
      else if (!known.variations.includes(variation))
        known.variations.push(variation);
    }
  return [...found.values()].sort(
    (a, b) => Number(a.isWaived) - Number(b.isWaived),
  );
}

export const storyName = (item: ReviewItem, story: string): string =>
  item.stories.find(({ slug }) => slug === story)?.name ?? story;

/** The device of a variation, and its theme when the app has two. */
export function useScreenName(): (variation: Variation) => string {
  const hasThemes = useStudio().project.colorSchemes.length > 1;
  return ({ device, theme }) =>
    hasThemes
      ? `${DEVICES[device].name} · ${theme === "dark" ? "Dark" : "Light"}`
      : DEVICES[device].name;
}

export function Findings({
  item,
  review,
  variations,
}: {
  item: ReviewItem;
  review: ItemReview;
  /** The ones to show. */
  variations: readonly Variation[];
}) {
  const { run, isRunning, failure } = useAction();
  const screenOf = useScreenName();
  const findings = findingsIn(variations);
  if (findings.length === 0) return null;
  return (
    <>
      <ul className="findings">
        {findings.map(
          ({ story, issue, isWaived, canUndo, variations: where }) => {
            const { rule, text, target } = issue;
            const name = storyName(item, story);
            return (
              <li
                key={`${story} ${rule}`}
                className={cls(isWaived && "waived")}
              >
                <div>
                  <strong>{name}</strong>
                  <p>{text}</p>
                  {target && <code>{target}</code>}
                  <small>
                    {isWaived && "Waived. "}
                    {rule} on {listNames(where.map(screenOf))}
                  </small>
                </div>
                {/* A waiver can belong to the approval file. A story that did not
                  render needs a fix. */}
                {(isWaived ? canUndo : canWaive(rule)) && (
                  <button
                    type="button"
                    className="link"
                    disabled={isRunning}
                    aria-label={`${isWaived ? "Undo the waiver of" : "Waive"} ${rule} in ${name}`}
                    title={
                      isWaived
                        ? "Count this rule in the story again."
                        : "Accept this rule in every variation of the story."
                    }
                    onClick={() =>
                      void run({
                        type: "waive",
                        item: item.id,
                        source: review.source,
                        ...{ story, rule },
                        isWaived: !isWaived,
                      })
                    }
                  >
                    {isWaived && <Undo2 />}
                    {isWaived ? "Undo" : "Waive"}
                  </button>
                )}
              </li>
            );
          },
        )}
      </ul>
      <FailureNote failure={failure} />
    </>
  );
}

export function Checks({
  item,
  review,
  checks,
  reports,
}: {
  item: ReviewItem;
  review: ItemReview;
  checks: CheckRun;
  reports: Reports;
}) {
  const { project, state } = useStudio();
  const { variations } = review;
  const { progress, missed } = checks;
  // The files move during an approval, so a story can fail for no reason.
  const isApproving = state?.approving != null;
  const mine = progress?.item === item.id ? progress : null;
  const testing = variations.filter(hasRunningTest).length;
  const unchecked = variations.filter(
    (variation) => isUnchecked(variation) && !hasRunningTest(variation),
  );
  const { failed } = countChecks(variations);
  const withoutAxe = mine
    ? 0
    : variations.filter(({ issues }) =>
        issues?.some(({ text }) => text === NO_AXE_REPORT),
      ).length;
  const hasMissed = missed?.item === item.id && !mine;
  const widths = DEVICE_IDS.map((id) => String(project.devices[id].width));
  function statusText() {
    if (isApproving) return "Checks wait until the approval ends.";
    if (mine) return "";
    if (progress) return "The checks of another item are running.";
    if (unchecked.length > 0)
      return isCovered(review)
        ? `The checks passed at the approval. ${count(unchecked.length, "variation")} not checked since then.`
        : `${count(unchecked.length, "variation")} not checked`;
    if (testing > 0)
      return `The story test is running for ${count(testing, "variation")}.`;
    return failed === 0 ? "Every check passed." : "";
  }
  return (
    <div className="checks">
      <p>
        Storybook runs each story and its play function at {listNames(widths)}{" "}
        pixels wide{project.colorSchemes.length > 1 && ", in both themes"}. Axe
        looks for accessibility problems. The previews that you open report
        their results too. When a play function fails in a preview, the story
        test runs it again in a page of its own, and that result counts.
      </p>
      {mine && (
        <progress
          aria-label="Checked variations"
          max={mine.total}
          value={mine.done}
        />
      )}
      <div className="row">
        <button
          type="button"
          disabled={progress !== null || isApproving}
          onClick={() =>
            checks.start(item, unchecked.length > 0 ? unchecked : variations)
          }
        >
          <Play />
          {mine
            ? `Checking ${mine.done} of ${mine.total}`
            : unchecked.length > 0 && withoutAxe === 0 && !hasMissed
              ? "Run checks"
              : "Run again"}
        </button>
        <small role="status">{statusText()}</small>
      </div>
      {hasMissed && (
        <p className="warning">
          {missed.count === 1
            ? "One variation gave no result within a minute, so it stays unchecked."
            : `${missed.count} variations gave no result within a minute, so they stay unchecked.`}{" "}
          The preview of the story shows what it waits for.
        </p>
      )}
      {withoutAxe > 0 && (
        <p className="warning">
          Axe sent no result for {count(withoutAxe, "variation")}, so{" "}
          {withoutAxe === 1 ? "it stays" : "they stay"} unchecked. Run the
          checks again. A story that axe should not check needs the parameter{" "}
          <code>a11y.test</code> with the value <code>off</code>.
        </p>
      )}
      {reports.isAxeMissing && (
        <p className="warning">
          Axe is not installed in this Storybook, so nothing checks
          accessibility. Add @storybook/addon-a11y to include it.
        </p>
      )}
      <FailureNote failure={reports.failure} />
      <Findings {...{ item, review, variations }} />
    </div>
  );
}
