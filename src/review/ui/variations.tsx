import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronRight,
  Circle,
  LoaderCircle,
  MessageSquare,
  Moon,
  Sun,
} from "lucide-react";
import { useEffect, useRef } from "react";
import type { ItemReview, Variation } from "../contract";
import type { ReviewItem } from "../items";
import { DEVICES } from "../project";
import { DEVICE_ICONS } from "./bars";
import {
  Findings,
  hasRunningTest,
  isUnchecked,
  openIssues,
  storyName,
  useScreenName,
} from "./checks";
import { count, FailureNote, useStudio } from "./context";
import { rowsOf } from "./groups";
import { waitsForComment } from "./status";
import { tip } from "./tooltips";
import { cls } from "./ui";
import type { VariationReview } from "./variation-review";

function useVariationName(item: ReviewItem): (variation: Variation) => string {
  const screenOf = useScreenName();
  return (variation) =>
    `${storyName(item, variation.story)} · ${screenOf(variation)}`;
}

/** Every variation of the item. A click approves one. */
export function Variations({
  item,
  review,
  current,
}: {
  item: ReviewItem;
  review: ItemReview;
  current: VariationReview;
}) {
  const { project, state } = useStudio();
  const { colorSchemes, devices } = project;
  const nameOf = useVariationName(item);
  const screenOf = useScreenName();
  const rows = rowsOf(review.variations);
  const screens = [
    ...new Set(review.variations.map(({ device }) => device)),
  ] as const;
  const { shown } = current;
  const isOneStory = new Set(shown.map(({ story }) => story)).size === 1;
  const table = useRef<HTMLTableElement>(null);
  const visible = shown.map(({ key }) => key).join();
  useEffect(() => {
    table.current
      ?.querySelector("[aria-current=true]")
      ?.scrollIntoView({ block: "nearest" });
  }, [visible]);
  return (
    <div className="variations">
      <p>
        {waitsForComment(item.id, review, state?.comments ?? [])
          ? `The approval of ${item.name} waits for a comment. It counts again when you resolve the comment.`
          : current.isCovered
            ? `${item.name} is ${review.approval?.standing ?? "approved"}, so its variations are approved. Withdraw the approval to change them.`
            : "This is the built version. Click a variation to show it and approve it. The approval waits until the preview has rendered. Select more stories, devices or themes above the preview to approve several at once."}
      </p>
      <table
        ref={table}
        className={cls("variationTable", colorSchemes.length > 1 && "paired")}
      >
        <thead>
          <tr>
            <td />
            {screens.map((device) => {
              const Glyph = DEVICE_ICONS[device];
              const { name } = DEVICES[device];
              return (
                <th
                  key={device}
                  colSpan={colorSchemes.length}
                  scope="colgroup"
                  title={name}
                  aria-label={name}
                >
                  <Glyph /> {devices[device].width}
                </th>
              );
            })}
          </tr>
          {colorSchemes.length > 1 && (
            <tr>
              <td />
              {screens.flatMap((device) =>
                colorSchemes.map((theme) => {
                  const name = theme === "dark" ? "Dark" : "Light";
                  return (
                    <th key={device + theme} scope="col" title={name}>
                      {theme === "dark" ? <Moon /> : <Sun />}
                      <span className="hiddenText">{name}</span>
                    </th>
                  );
                }),
              )}
            </tr>
          )}
        </thead>
        <tbody>
          {rows.map(({ story, cells }) => (
            <tr key={story}>
              <th scope="row">{storyName(item, story)}</th>
              {cells.map((variation) => (
                <td key={variation.key}>
                  <Cell
                    variation={variation}
                    name={nameOf(variation)}
                    isShown={shown.includes(variation)}
                    isWaiting={current.isWaiting(variation)}
                    isFlagged={current.isFlagged(variation)}
                    onPick={() => current.pick(variation)}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {shown.length > 0 && (
        <div className="checkDetails" role="group" aria-label="On screen">
          <ul>
            {shown.map((variation) => (
              <li key={variation.key} className="row">
                <strong>
                  {isOneStory ? screenOf(variation) : nameOf(variation)}
                </strong>
                <span className={cls(variation.isApproved && "done")}>
                  {variation.isApproved
                    ? "Approved"
                    : current.isFlagged(variation)
                      ? "Has feedback"
                      : "Pending"}
                </span>
                <CheckResult variation={variation} />
              </li>
            ))}
          </ul>
          {shown.some((variation) => variation.passedOnlyInTest) && (
            <p className="warning">
              {shown.length === 1
                ? "The play function failed in this preview"
                : 'The play function failed in the previews with "Story test passed"'}
              . The story test runs in a page of its own, so its result counts.
              The preview may show a state that the story does not end in. Open
              the story in Storybook to compare.
            </p>
          )}
          <Findings item={item} review={review} variations={shown} />
        </div>
      )}
      <p className="keys">
        <span>
          <kbd>→</kbd> Next pending
        </span>
        <span>
          <kbd>A</kbd> Approve
        </span>
        <span>
          <kbd>U</kbd> Undo
        </span>
      </p>
    </div>
  );
}

function CheckResult({ variation }: { variation: Variation }) {
  const failed = openIssues(variation).length;
  if (failed > 0) return <span className="failed">{failed} failed</span>;
  if (hasRunningTest(variation)) return <span>Story test running</span>;
  return isUnchecked(variation) ? (
    <span>Not checked</span>
  ) : (
    <span className="done">
      {variation.passedOnlyInTest ? "Story test passed" : "Checks passed"}
    </span>
  );
}

function Cell({
  variation,
  name,
  isShown,
  isWaiting,
  isFlagged,
  onPick,
}: {
  variation: Variation;
  name: string;
  isShown: boolean;
  isWaiting: boolean;
  isFlagged: boolean;
  onPick: () => void;
}) {
  const { isApproved } = variation;
  const hasFailed = openIssues(variation).length > 0;
  function status() {
    if (isApproved) return ["Approved", CheckCircle2] as const;
    if (isFlagged) return ["Has feedback", MessageSquare] as const;
    if (isWaiting) return ["Waits for its preview", LoaderCircle] as const;
    return ["Pending", Circle] as const;
  }
  const [text, Glyph] = status();
  const about = [
    name,
    text,
    hasFailed
      ? "Checks failed"
      : hasRunningTest(variation)
        ? "Story test running"
        : isUnchecked(variation)
          ? "Checks not run"
          : "Checks passed",
  ].join(" · ");
  return (
    <button
      type="button"
      className={cls(
        "cellButton",
        isApproved && "approved",
        isFlagged && "feedback",
      )}
      aria-current={isShown ? "true" : undefined}
      aria-label={about}
      title={about}
      onClick={onPick}
    >
      <Glyph />
      {hasFailed && <i className="failed" />}
    </button>
  );
}

/** The strip below the preview has the buttons that move the review on. */
export function ReviewStrip({
  item,
  total,
  current,
}: {
  item: ReviewItem;
  /** All variations of the item. */
  total: number;
  current: VariationReview;
}) {
  const nameOf = useVariationName(item);
  const { shown, pending, loading, failed, isRunning, next } = current;
  const approvable = current.approvable.length;
  const hasFailed = shown.some((variation) => openIssues(variation).length > 0);
  const flagged = shown.filter(current.isFlagged).length;
  function title() {
    const [first] = shown;
    if (!first) return "Not a variation of this item";
    if (shown.length === 1) return nameOf(first);
    const stories = new Set(shown.map(({ story }) => story)).size;
    return stories === 1
      ? `${storyName(item, first.story)} · ${shown.length} variations`
      : `${stories} stories · ${shown.length} variations`;
  }
  return (
    <div className="reviewStrip" role="toolbar" aria-label="Variation review">
      <progress
        aria-label="Approved variations"
        max={total}
        value={current.approved}
      />
      <div className="onScreen">
        <strong>{title()}</strong>
        <small>
          <span role="status">
            {pending.length > 0
              ? `${pending.length} of ${total} pending`
              : "None pending"}
          </span>
          {flagged > 0 && (
            <span className="noted">
              <MessageSquare />{" "}
              {shown.length === 1 ? "Has feedback" : `${flagged} with feedback`}
            </span>
          )}
          {loading.length > 0 && (
            <span>
              Loading {count(loading.length, "preview")}. Approve waits.
            </span>
          )}
          {failed.length > 0 && (
            <span className="failed">
              <AlertTriangle /> {count(failed.length, "preview")} did not
              render, so you cannot approve{" "}
              {failed.length === 1 ? "it" : "them"}
            </span>
          )}
          {shown.length > 0 && shown.every(({ isApproved }) => isApproved) && (
            <span className="done">
              <Check /> Approved
              {!current.isCovered && (
                <button
                  type="button"
                  className="link"
                  disabled={isRunning}
                  {...tip(
                    "Undo approval",
                    "Take back the approval of what is on screen.",
                    "U",
                  )}
                  aria-label="Undo approval"
                  onClick={current.undo}
                >
                  Undo
                </button>
              )}
            </span>
          )}
          {hasFailed && (
            <span className="failed">
              <AlertTriangle /> Checks failed
            </span>
          )}
        </small>
      </div>
      <div className="row">
        <button
          type="button"
          disabled={!next}
          {...tip("Next Pending Variation", "Move on without approving.", "→")}
          onClick={() => next?.()}
        >
          Next Pending Variation
          <ChevronRight />
        </button>
        <button
          type="button"
          className="primary"
          disabled={approvable === 0 || loading.length > 0 || isRunning}
          {...tip(
            "Approve & Next",
            approvable > 1
              ? `Approve all ${approvable} variations on screen, then show the next ones.`
              : "Approve this variation, then show the next one.",
            "A",
          )}
          onClick={current.approveNext}
        >
          <Check />
          Approve &amp; Next
          {approvable > 1 && <b className="count">{approvable}</b>}
        </button>
      </div>
      <FailureNote failure={current.failure} />
    </div>
  );
}
