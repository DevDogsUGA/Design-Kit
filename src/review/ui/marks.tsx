import {
  CheckCircle2,
  CircleDashed,
  GitPullRequest,
  Hourglass,
  LockKeyhole,
  type LucideIcon,
  MessageSquare,
  RotateCw,
  Send,
} from "lucide-react";
import type { ReviewState } from "../contract";
import type { ReviewItem } from "../items";
import { listNames } from "./context";
import { SHOWN_STATUSES, type ShownStatus, shownStatus } from "./status";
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
  proposed: [GitPullRequest, "done"],
  approved: [CheckCircle2, "done"],
} as const satisfies Record<ShownStatus, [LucideIcon, string]>;

/** The control around it names the status for a screen reader. */
export function Mark({ status }: { status: ShownStatus }) {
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
  "proposed",
  "ready",
  "outdated",
  "feedback",
  "send",
  "building",
  "decide",
  "waiting",
] as const satisfies readonly ShownStatus[];
const LONGEST = 6;

/** How many items have each status. Point at a part to see its items. */
export function StatusBar({
  items,
  state,
}: {
  items: readonly ReviewItem[];
  state: ReviewState;
}) {
  const known = items.flatMap(({ id, name }) => {
    const review = state.items[id];
    return review ? [{ name, status: shownStatus(review) }] : [];
  });
  if (known.length === 0) return null;
  const parts = BAR.map((status) => ({
    status,
    names: known.filter((one) => one.status === status).map(({ name }) => name),
  })).filter(({ names }) => names.length > 0);
  const total = (status: ShownStatus) =>
    known.filter((one) => one.status === status).length;
  return (
    <footer>
      <div className="row">
        Status
        <span>
          {total("approved")} of {known.length} approved
          {total("proposed") > 0 && `, ${total("proposed")} proposed`}
        </span>
      </div>
      <ul className="statusBar" aria-label="Items by status">
        {parts.map(({ status, names }) => (
          <li
            key={status}
            className={status}
            style={{ flexGrow: names.length }}
            tabIndex={0}
            aria-label={`${SHOWN_STATUSES[status]}, ${names.length}`}
            {...tip(
              `${SHOWN_STATUSES[status]} · ${names.length}`,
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
