import {
  Bot,
  Check,
  FlaskConical,
  type LucideIcon,
  Send,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { RequestedChange, ReviewState } from "../contract";
import type { ReviewItem } from "../items";
import { count, FailureNote, listNames, useAction } from "./context";
import type { Failure } from "./data";
import { useItemNames, versionOf } from "./decisions";
import { otherChanges } from "./status";
import { cls } from "./ui";

const STATES = {
  draft: "Not sent",
  sent: "With agents",
  addressed: "Confirm it",
  done: "Done",
} as const satisfies Record<RequestedChange["state"], string>;

export function changesOf(
  item: ReviewItem,
  state: ReviewState,
): RequestedChange[] {
  const decisions = state.items[item.id]?.decisions ?? [];
  return state.changes.filter(({ decision }) => decisions.includes(decision));
}

const isOpenChange = ({ state }: RequestedChange) => state !== "done";

/** Sentences about the code that no decision explains. */
export function otherChangesOf(item: ReviewItem, state: ReviewState): string[] {
  const review = state.items[item.id];
  const open = changesOf(item, state).filter(isOpenChange).length;
  return review ? otherChanges(review, open) : [];
}

export function RequestedChanges({
  item,
  state,
}: {
  item: ReviewItem;
  state: ReviewState;
}) {
  const changes = changesOf(item, state);
  const open = changes.filter(isOpenChange);
  const others = otherChangesOf(item, state);
  // A refused answer can remove its change from the list, so the list keeps the
  // error.
  const { run, isRunning, failure } = useAction();
  const [target, setTarget] = useState<string | null>(null);
  const hasTarget = changes.some(({ decision }) => decision === target);
  async function confirm(
    decisions: readonly string[],
    isDone: boolean,
    place: string | null,
  ) {
    setTarget(place);
    for (const decision of decisions) {
      const outcome = await run({
        type: "confirm-change",
        decision,
        version: versionOf(state, decision),
        isDone,
      });
      if (!outcome.ok) return;
    }
  }
  function introduction() {
    if (changes.length > 0)
      return "Agents build these changes and report back. You then review the built version. Approval also waits until you confirm each change.";
    if ((state.items[item.id]?.decisions.length ?? 0) > 0)
      return "Each decision adds the change that agents need to make.";
    return others.length > 0
      ? "No decision asks for a change, but the files of this item need one."
      : "This item needs no change to its code.";
  }
  return (
    <div className="changes">
      <p>{introduction()}</p>
      {others.length > 0 && (
        <ul className="missing">
          {others.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      )}
      {open.length > 1 && (
        <button
          type="button"
          disabled={isRunning}
          onClick={() =>
            void confirm(
              open.map(({ decision }) => decision),
              true,
              null,
            )
          }
        >
          <Check />
          Mark all done
        </button>
      )}
      {!hasTarget && <FailureNote failure={failure} />}
      {changes.map((change) => (
        <Change
          key={change.decision}
          item={item}
          change={change}
          state={state}
          isRunning={isRunning}
          failure={target === change.decision ? failure : null}
          onConfirm={(isDone) =>
            void confirm([change.decision], isDone, change.decision)
          }
        />
      ))}
    </div>
  );
}

function kindOf(
  change: RequestedChange,
  state: ReviewState,
): [label: string, icon: LucideIcon] {
  const as = state.decisions.find(({ id }) => id === change.decision)?.choice
    ?.as;
  switch (as) {
    case "prop":
      return ["Component prop", SlidersHorizontal];
    case "test":
      return ["A/B test", FlaskConical];
    case null:
    case undefined:
      return ["One design", Sparkles];
    default: {
      const _exhaustive: never = as;
      return _exhaustive;
    }
  }
}

function Change({
  item,
  change,
  state,
  isRunning,
  failure,
  onConfirm,
}: {
  item: ReviewItem;
  change: RequestedChange;
  state: ReviewState;
  isRunning: boolean;
  failure: Failure | null;
  onConfirm: (isDone: boolean) => void;
}) {
  const isDone = change.state === "done";
  const [isOpen, setOpen] = useState(!isDone);
  // A confirmed change closes, and one that goes back to agents opens.
  useEffect(() => setOpen(!isDone), [isDone]);
  const itemNames = useItemNames();
  const [label, Glyph] = kindOf(change, state);
  const others = itemNames(change.items.filter((id) => id !== item.id));
  const { addressed } = change;
  return (
    <details
      className={cls("change", change.state)}
      open={isOpen}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <Glyph />
        <strong>{change.name}</strong>
        <small>{STATES[change.state]}</small>
      </summary>
      <p>
        {label}
        {others.length > 0 && `. Shared with ${listNames(others)}`}.
      </p>
      <ul>
        {change.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ul>
      {addressed && change.state === "addressed" && (
        <p className="addressedNote">
          <strong>
            <Bot /> {addressed.by} reports this done.
          </strong>{" "}
          {addressed.text}
        </p>
      )}
      <div className="row">
        {isDone ? (
          <button
            type="button"
            disabled={isRunning}
            onClick={() => onConfirm(false)}
          >
            Reopen
          </button>
        ) : (
          <>
            <button
              type="button"
              disabled={isRunning}
              onClick={() => onConfirm(true)}
            >
              <Check />
              {change.state === "addressed" ? "Confirm" : "Mark done"}
            </button>
            {change.state === "addressed" && (
              <button
                type="button"
                disabled={isRunning}
                onClick={() => onConfirm(false)}
              >
                Needs more work
              </button>
            )}
          </>
        )}
      </div>
      <FailureNote failure={failure} />
    </details>
  );
}

/** Only the reviewer sees a draft, so agents wait for this button. */
export function SendChanges({
  item,
  state,
}: {
  item: ReviewItem;
  state: ReviewState;
}) {
  const { run, isRunning, failure } = useAction();
  const drafts = changesOf(item, state).filter(
    (change) => change.state === "draft",
  );
  if (drafts.length === 0) return <FailureNote failure={failure} />;
  return (
    <>
      <button
        type="button"
        disabled={isRunning}
        onClick={() =>
          void run({
            type: "send-changes",
            changes: drafts.map(({ decision }) => ({
              decision,
              version:
                state.decisions.find(({ id }) => id === decision)?.version ??
                "",
            })),
          })
        }
      >
        <Send />
        Send {count(drafts.length, "change")} to agents
      </button>
      <FailureNote failure={failure} />
    </>
  );
}
