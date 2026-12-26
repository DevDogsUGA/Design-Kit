import { Check, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Choice, DecisionState, ReviewState } from "../contract";
import type { ReviewItem } from "../items";
import { evenSplit, keepDesigns, toggleDesign, withShare } from "./choice";
import {
  count,
  FailureNote,
  listNames,
  Swatch,
  useAction,
  useDesigns,
  useStudio,
} from "./context";
import { reopenedBy } from "./status";
import { cls } from "./ui";

/** What the server compares, so that no click answers something newer. */
export const versionOf = (state: ReviewState, decision: string): string =>
  state.decisions.find(({ id }) => id === decision)?.version ?? "";

export function decisionsOf(
  item: ReviewItem,
  state: ReviewState,
): DecisionState[] {
  const ids = state.items[item.id]?.decisions ?? [];
  return state.decisions.filter(({ id }) => ids.includes(id));
}

export function useItemNames(): (ids: readonly string[]) => string[] {
  const { items } = useStudio().project;
  return (ids) =>
    ids.map((id) => items.find((item) => item.id === id)?.name ?? id);
}

export function DesignDecisions({
  item,
  state,
}: {
  item: ReviewItem;
  state: ReviewState;
}) {
  const decisions = decisionsOf(item, state);
  const isMixed =
    decisions.every(({ isSettled }) => isSettled) &&
    new Set(decisions.flatMap(({ choice }) => choice?.keep ?? [])).size >
      Math.max(0, ...decisions.map(({ choice }) => choice?.keep.length ?? 0));
  if (decisions.length === 0)
    return <p>This item has one design, so there is nothing to decide.</p>;
  return (
    <div className="decisions">
      <p>
        Tick the option to keep. Tick more than one to ship them together. The
        stories above the preview show each design in another state.
      </p>
      {state.decisions.some(({ isSettled }) => !isSettled) && (
        <FillDecisions state={state} here={decisions} />
      )}
      {decisions.map((decision) => (
        <Decision
          key={decision.id}
          item={item}
          decision={decision}
          state={state}
        />
      ))}
      {isMixed && (
        <p>
          The kept options come from different designs. Agents combine them,
          then you review the built version.
        </p>
      )}
    </div>
  );
}

/** Settles every open decision of the item, or of the library, at once. */
function FillDecisions({
  state,
  here,
}: {
  state: ReviewState;
  here: readonly DecisionState[];
}) {
  const [isEverywhere, setEverywhere] = useState(false);
  const { run, isRunning, failure } = useAction();
  const targets = (isEverywhere ? state.decisions : here).filter(
    ({ isSettled }) => !isSettled,
  );
  async function fill(choose: (decision: DecisionState) => Choice | null) {
    for (const decision of targets) {
      const choice = choose(decision);
      if (!choice) continue;
      const outcome = await run({
        type: "decide",
        decision: decision.id,
        version: decision.version,
        choice,
      });
      if (!outcome.ok) return;
    }
  }
  const isOff = isRunning || targets.length === 0;
  return (
    <div className="fillDesign" role="group" aria-label="Set unresolved">
      <strong>Set {targets.length} unresolved to</strong>
      <div className="row">
        {state.designs.map(({ id, name }) => (
          <button
            key={id}
            type="button"
            disabled={isOff}
            onClick={() =>
              void fill(({ options }) =>
                Object.hasOwn(options, id)
                  ? keepDesigns([id], null, state.designs)
                  : null,
              )
            }
          >
            <Swatch design={id} />
            {name}
          </button>
        ))}
      </div>
      <div className="row">
        {(
          [
            ["prop", "All, as props"],
            ["test", "All, as A/B tests"],
          ] as const
        ).map(([as, label]) => (
          <button
            key={as}
            type="button"
            disabled={isOff}
            onClick={() =>
              void fill(({ options }) =>
                keepDesigns(Object.keys(options), as, state.designs),
              )
            }
          >
            {label}
          </button>
        ))}
      </div>
      <label>
        <input
          type="checkbox"
          checked={isEverywhere}
          onChange={(event) => setEverywhere(event.target.checked)}
        />
        Include every item in the library
      </label>
      <FailureNote failure={failure} />
    </div>
  );
}

function summaryOf(choice: Choice | null): string {
  if (!choice) return "Undecided";
  if (choice.keep.length === 1) return "One design";
  if (choice.as === null) return "Choose how to ship";
  return choice.as === "test" ? "A/B test" : "Prop";
}

function Decision({
  item,
  decision,
  state,
}: {
  item: ReviewItem;
  decision: DecisionState;
  state: ReviewState;
}) {
  const { designs } = state;
  const { id, name, description, options, choice, isSettled } = decision;
  const { run, isRunning, failure } = useAction();
  const itemNames = useItemNames();
  /** A second click can come before the answer to the first one. */
  const latest = useRef(choice);
  const version = useRef(decision.version);
  const queue = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    if (isRunning) return;
    latest.current = choice;
    version.current = decision.version;
  }, [choice, decision.version, isRunning]);
  /** The next click is about what this one leaves. */
  function change(next: Choice | null): Promise<void> {
    latest.current = next;
    queue.current = queue.current.then(async () => {
      const outcome = await run({
        type: "decide",
        decision: id,
        version: version.current,
        choice: next,
      });
      if (outcome.ok) version.current = versionOf(outcome.state, id);
    });
    return queue.current;
  }
  const others = itemNames(decision.items.filter((other) => other !== item.id));
  const approved = itemNames(reopenedBy(decision.items, state));
  return (
    <fieldset className="decision">
      <legend>
        {name}
        <small className={cls(isSettled && "done")}>{summaryOf(choice)}</small>
      </legend>
      {description && <p>{description}</p>}
      {others.length > 0 && <p>Also sets {listNames(others)}.</p>}
      <div className="options">
        {designs
          .filter((design) => Object.hasOwn(options, design.id))
          .map((design) => {
            const isKept = choice?.keep.includes(design.id) ?? false;
            return (
              <button
                key={design.id}
                type="button"
                role="checkbox"
                aria-checked={isKept}
                aria-label={[name, design.name, options[design.id]].join(", ")}
                onClick={() =>
                  void change(toggleDesign(latest.current, design.id, designs))
                }
              >
                <i className="tick">{isKept && <Check />}</i>
                <span>{options[design.id]}</span>
                <small>
                  {design.name}
                  <Swatch design={design.id} />
                </small>
              </button>
            );
          })}
      </div>
      {choice && choice.keep.length > 1 && (
        <div className="shipAs">
          <div className="seg" role="group" aria-label={`${name}, how to ship`}>
            {(
              [
                ["prop", "Component prop"],
                ["test", "A/B test"],
              ] as const
            ).map(([as, label]) => (
              <button
                key={as}
                type="button"
                className={cls(choice.as === as && "active")}
                aria-pressed={choice.as === as}
                onClick={() =>
                  void change(keepDesigns(choice.keep, as, designs))
                }
              >
                {label}
              </button>
            ))}
          </div>
          {choice.as === "prop" && (
            <p>The component gets a prop that selects the option.</p>
          )}
          {choice.as === "test" && (
            <Shares
              // Another set of designs starts with the server's shares.
              key={choice.keep.join()}
              name={name}
              choice={choice}
              onChange={(split) => change({ ...choice, split })}
            />
          )}
        </div>
      )}
      <FailureNote failure={failure} />
      {approved.length > 0 && (
        <p className="warning">
          A change here opens{" "}
          {approved.length > 3
            ? count(approved.length, "approved item")
            : listNames(approved)}{" "}
          again.
        </p>
      )}
    </fieldset>
  );
}

/** The traffic share of each design. The others follow, so it stays at 100. */
function Shares({
  name,
  choice,
  onChange,
}: {
  name: string;
  choice: Choice;
  onChange: (split: Record<string, number>) => Promise<void>;
}) {
  const { nameOf, colorOf } = useDesigns();
  /** Set from the first move until the server has answered the last one. */
  const [draft, setDraft] = useState<Record<string, number> | null>(null);
  const sent = useRef<Record<string, number> | null>(null);
  const split = draft ?? choice.split;
  async function commit() {
    if (!draft || draft === sent.current) return;
    sent.current = draft;
    await onChange(draft);
    // The user can move on before the answer comes.
    setDraft((now) => (now === draft ? null : now));
  }
  return (
    <div className="shares">
      <div className="shareBar" aria-hidden="true">
        {choice.keep.map((design) => (
          <i
            key={design}
            style={{ flexGrow: split[design], background: colorOf(design) }}
          />
        ))}
      </div>
      {choice.keep.map((design) => (
        <label key={design}>
          <span>
            <Swatch design={design} />
            {nameOf(design)}
          </span>
          <input
            type="range"
            aria-label={`${name}, ${nameOf(design)} traffic share`}
            min={1}
            max={101 - choice.keep.length}
            value={split[design] ?? 1}
            onChange={(event) =>
              setDraft(withShare(split, design, event.target.valueAsNumber))
            }
            onPointerUp={() => void commit()}
            onKeyUp={() => void commit()}
            onBlur={() => void commit()}
          />
          <output>{split[design]}%</output>
        </label>
      ))}
      <button
        type="button"
        className="link"
        onClick={() => void onChange(evenSplit(choice.keep))}
      >
        <RotateCcw />
        Split evenly
      </button>
    </div>
  );
}

/** The decisions of an item without controls, for the Library. */
export function DecisionSummary({
  item,
  state,
}: {
  item: ReviewItem;
  state: ReviewState;
}) {
  return (
    <dl className="decisionSummary">
      {decisionsOf(item, state).map(
        ({ id, name, options, choice, isSettled }) => (
          <div key={id}>
            <dt>{name}</dt>
            <dd>
              {choice?.keep.map((design) => (
                <span key={design}>
                  <Swatch design={design} />
                  {options[design]}
                  {choice.as === "test" && ` ${choice.split[design]}%`}
                </span>
              ))}
              {!isSettled && <em>Undecided</em>}
              {choice?.as && (
                <small>{choice.as === "test" ? "A/B test" : "Prop"}</small>
              )}
            </dd>
          </div>
        ),
      )}
    </dl>
  );
}
