import type { BookAction } from "../../src/review/actions";

/** An action as a test writes it. The source is only there when it matters. */
export type Asked<T = BookAction> = T extends { source: string }
  ? Omit<T, "source"> & { source?: string }
  : T;

/** Adds the source of the item on screen, as the studio does. */
export function withSource<T extends BookAction>(
  action: Asked<T>,
  sourceOf: (item: string) => string | undefined,
): T {
  const item = "item" in action ? action.item : null;
  return (
    item === null || action.type === "withdraw"
      ? action
      : { source: sourceOf(item) ?? "unknown", ...action }
  ) as T;
}
