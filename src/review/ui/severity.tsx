import { Lightbulb, type LucideIcon, OctagonAlert } from "lucide-react";
import type { Severity } from "../comments";
import { cls } from "./ui";

const SEVERITIES = {
  blocking: ["Blocking", OctagonAlert, "Approval waits until you resolve it."],
  suggestion: ["Suggestion", Lightbulb, "Does not hold up approval."],
} as const satisfies Levels;

/** A page has no approval, so nothing can wait for a comment on it. */
const PAGE_SEVERITIES = {
  blocking: [
    "Must fix",
    OctagonAlert,
    "Agents see that this has to change. It holds up no approval.",
  ],
  suggestion: ["Suggestion", Lightbulb, "Agents see that this is an idea."],
} as const satisfies Levels;

type Levels = Record<Severity, readonly [string, LucideIcon, string]>;

/** The names and meanings of the levels for this comment. */
export const severitiesOf = (isOnPage: boolean): Levels =>
  isOnPage ? PAGE_SEVERITIES : SEVERITIES;

const LEVELS = ["blocking", "suggestion"] as const satisfies Severity[];

export function SeverityChoice({
  value,
  isOnPage,
  isDisabled = false,
  onChange,
}: {
  value: Severity;
  /** The comment is about a page, and not about an item. */
  isOnPage: boolean;
  /** It keeps the focus. */
  isDisabled?: boolean;
  onChange: (severity: Severity) => void;
}) {
  return (
    <div className="seg severity" role="group" aria-label="Severity">
      {LEVELS.map((id) => {
        const [name, Glyph, meaning] = severitiesOf(isOnPage)[id];
        return (
          <button
            key={id}
            type="button"
            className={cls(id, value === id && "active")}
            aria-pressed={value === id}
            title={meaning}
            aria-disabled={isDisabled || undefined}
            onClick={() => !isDisabled && onChange(id)}
          >
            <Glyph />
            {name}
          </button>
        );
      })}
    </div>
  );
}

export function SeverityTag({
  severity,
  isOnPage,
}: {
  severity: Severity;
  isOnPage: boolean;
}) {
  const [name, Glyph, meaning] = severitiesOf(isOnPage)[severity];
  return (
    <span className={cls("severityTag", severity)} title={meaning}>
      <Glyph />
      {name}
    </span>
  );
}
