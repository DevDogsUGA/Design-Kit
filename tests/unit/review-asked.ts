import type { BookAction } from "../../src/review/actions";
import type { ReviewState } from "../../src/review/contract";

/** What an action says about the state on screen. */
type Seen = "source" | "version" | "approvedAt";

/** An action as a test writes it. These fields are only there when they matter. */
export type Asked<T = BookAction> = T extends unknown
  ? Omit<T, Seen> & Partial<Pick<T, Extract<keyof T, Seen>>>
  : never;

/** Adds what is on screen, as the studio does. */
export function withSeen<T extends BookAction>(
  action: Asked<T>,
  { items, decisions }: Pick<ReviewState, "items" | "decisions">,
): T {
  const asked = action as Asked;
  return { ...seen(), ...action } as unknown as T;

  function seen(): Partial<Record<Seen, string>> {
    switch (asked.type) {
      case "decide":
      case "confirm-change":
        return {
          version:
            decisions.find(({ id }) => id === asked.decision)?.version ??
            "unknown",
        };
      case "withdraw":
        return { approvedAt: items[asked.item]?.approval?.at ?? "unknown" };
      case "mark-variations":
      case "report-checks":
      case "waive":
      case "approve":
        return { source: items[asked.item]?.source ?? "unknown" };
      case "send-changes":
      case "mark-addressed":
        return {};
    }
  }
}
