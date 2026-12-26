import { Lightbulb, type LucideIcon, OctagonAlert } from "lucide-react";
import type { Severity } from "../comments";
import { cls } from "./ui";

export const SEVERITIES = {
  blocking: ["Blocking", OctagonAlert, "Approval waits until you resolve it."],
  suggestion: ["Suggestion", Lightbulb, "Does not hold up approval."],
} as const satisfies Record<Severity, [string, LucideIcon, string]>;

const LEVELS = ["blocking", "suggestion"] as const satisfies Severity[];

export function SeverityChoice({
  value,
  isDisabled = false,
  onChange,
}: {
  value: Severity;
  /** It keeps the focus. */
  isDisabled?: boolean;
  onChange: (severity: Severity) => void;
}) {
  return (
    <div className="seg severity" role="group" aria-label="Severity">
      {LEVELS.map((id) => {
        const [name, Glyph, meaning] = SEVERITIES[id];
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

export function SeverityTag({ severity }: { severity: Severity }) {
  const [name, Glyph, meaning] = SEVERITIES[severity];
  return (
    <span className={cls("severityTag", severity)} title={meaning}>
      <Glyph />
      {name}
    </span>
  );
}
