import {
  CheckCircle2,
  CircleDashed,
  Hourglass,
  LockKeyhole,
  type LucideIcon,
  MessageSquare,
  RotateCw,
  Send,
} from "lucide-react";
import { ITEM_STATUSES, type ItemStatus, type ReviewState } from "../contract";
import type { ReviewItem } from "../items";
import { listNames } from "./context";
import { tip } from "./tooltips";
import { cls } from "./ui";

const MARKS = {
  feedback: [MessageSquare, "noted"],
  decide: [LockKeyhole, "waiting"],
  send: [Send, "ready"],
  building: [Hourglass, "waiting"],
  waiting: [LockKeyhole, "waiting"],
  outdated: [RotateCw, "noted"],
  ready: [CircleDashed, "ready"],
  approved: [CheckCircle2, "done"],
} as const satisfies Record<ItemStatus, [LucideIcon, string]>;

/** The control around it names the status for a screen reader. */
export function Mark({ status }: { status: ItemStatus }) {
  const [Glyph, tone] = MARKS[status];
  return (
    <span className={cls("mark", tone)} aria-hidden="true">
      <Glyph />
    </span>
  );
}

/** The parts of the bar, from done to furthest from it. */
const BAR = [
  "approved",
  "ready",
  "outdated",
  "feedback",
  "send",
  "building",
  "decide",
  "waiting",
] as const satisfies readonly ItemStatus[];
const LONGEST = 6;

/** How many items have each status. Point at a part to see its items. */
export function StatusBar({
  items,
  state,
}: {
  items: readonly ReviewItem[];
  state: ReviewState;
}) {
  const known = items.filter(({ id }) => Object.hasOwn(state.items, id));
  if (known.length === 0) return null;
  const parts = BAR.map((status) => ({
    status,
    names: known
      .filter(({ id }) => state.items[id]?.status === status)
      .map(({ name }) => name),
  })).filter(({ names }) => names.length > 0);
  const [approved] = parts.filter(({ status }) => status === "approved");
  return (
    <footer>
      <div className="row">
        Status
        <span>
          {approved?.names.length ?? 0} of {known.length} approved
        </span>
      </div>
      <ul className="statusBar" aria-label="Items by status">
        {parts.map(({ status, names }) => (
          <li
            key={status}
            className={status}
            style={{ flexGrow: names.length }}
            tabIndex={0}
            aria-label={`${ITEM_STATUSES[status]}, ${names.length}`}
            {...tip(
              `${ITEM_STATUSES[status]} · ${names.length}`,
              listNames(
                names.length > LONGEST
                  ? [
                      ...names.slice(0, LONGEST - 1),
                      `${names.length - LONGEST + 1} more`,
                    ]
                  : names,
              ),
            )}
          />
        ))}
      </ul>
    </footer>
  );
}
