import {
  Bot,
  Check,
  FlaskConical,
  type LucideIcon,
  Send,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { useState } from "react";
import type { RequestedChange, ReviewState } from "../contract";
import type { ReviewItem } from "../items";
import { count, FailureNote, listNames, useAction } from "./context";
import { useItemNames, versionOf } from "./decisions";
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

export function RequestedChanges({
  item,
  state,
}: {
  item: ReviewItem;
  state: ReviewState;
}) {
  const changes = changesOf(item, state);
  const open = changes.filter((change) => change.state !== "done");
  const { run, isRunning, failure } = useAction();
  if (state.items[item.id]?.decisions.length === 0)
    return <p>This item needs no change to its code.</p>;
  if (changes.length === 0)
    return <p>Each decision adds the change that agents need to make.</p>;
  async function markAll() {
    for (const { decision } of open) {
      const outcome = await run({
        type: "confirm-change",
        decision,
        version: versionOf(state, decision),
        isDone: true,
      });
      if (!outcome.ok) return;
    }
  }
  return (
    <div className="changes">
      <p>
        Agents build these changes and report back. You then review the built
        version. Approval also waits until you confirm each change.
      </p>
      {open.length > 1 && (
        <button
          type="button"
          disabled={isRunning}
          onClick={() => void markAll()}
        >
          <Check />
          Mark all done
        </button>
      )}
      <FailureNote failure={failure} />
      {changes.map((change) => (
        <Change
          key={change.decision + change.state}
          item={item}
          change={change}
          state={state}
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
}: {
  item: ReviewItem;
  change: RequestedChange;
  state: ReviewState;
}) {
  const [isOpen, setOpen] = useState(change.state !== "done");
  const { run, isRunning, failure } = useAction();
  const itemNames = useItemNames();
  const [label, Glyph] = kindOf(change, state);
  const others = itemNames(change.items.filter((id) => id !== item.id));
  const { addressed } = change;
  const mark = (isDone: boolean) =>
    void run({
      type: "confirm-change",
      decision: change.decision,
      version: versionOf(state, change.decision),
      isDone,
    });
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
        {change.state === "done" ? (
          <button
            type="button"
            disabled={isRunning}
            onClick={() => mark(false)}
          >
            Reopen
          </button>
        ) : (
          <>
            <button
              type="button"
              disabled={isRunning}
              onClick={() => mark(true)}
            >
              <Check />
              {change.state === "addressed" ? "Confirm" : "Mark done"}
            </button>
            {change.state === "addressed" && (
              <button
                type="button"
                disabled={isRunning}
                onClick={() => mark(false)}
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
            decisions: drafts.map(({ decision }) => decision),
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
