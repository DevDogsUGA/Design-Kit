import type { BookAction } from "../../src/review/actions";
import type { ReviewBook } from "../../src/review/book";
import type { ReviewState } from "../../src/review/contract";

/** What an action says about the state on screen. */
type Seen =
  | "source"
  | "version"
  | "approvedAt"
  | "plan"
  | "changes"
  | "comments"
  | "earlierMoves";

/** An action as a test writes it. These fields are only there when they matter. */
export type Asked<T = BookAction> = T extends unknown
  ? Omit<T, Seen> & Partial<Pick<T, Extract<keyof T, Seen>>>
  : never;

/** Adds the list of files that the dialog of the action would show now. */
export async function withPlan<T extends { type: string }>(
  action: T,
  book: Pick<ReviewBook, "planApproval" | "planWithdrawal">,
): Promise<T> {
  const { type } = action;
  if ((type !== "approve" && type !== "withdraw") || !("item" in action))
    return action;
  const id = String(action.item);
  const plan = await (type === "approve"
    ? book.planApproval(id)
    : book.planWithdrawal(id));
  return { plan: plan?.version || "unknown", ...action };
}

/** Adds what is on screen, as the studio does. */
export function withSeen<T extends BookAction>(
  action: Asked<T>,
  {
    items,
    decisions,
    changes,
    comments,
  }: Pick<ReviewState, "items" | "decisions" | "changes" | "comments">,
): T {
  const asked = action as Asked;
  return { ...seen(), ...action } as unknown as T;

  function seenChange(decision: string) {
    const found = decisions.find(({ id }) => id === decision);
    return { decision, version: found?.version ?? "unknown" };
  }

  function seenDrafts() {
    return changes
      .filter(({ state }) => state === "draft")
      .map(({ decision }) => seenChange(decision));
  }

  function seen(): Partial<Record<Seen, unknown>> {
    switch (asked.type) {
      case "decide":
      case "confirm-change":
        return {
          version:
            decisions.find(({ id }) => id === asked.decision)?.version ??
            "unknown",
        };
      case "withdraw":
        return {
          approvedAt: items[asked.item]?.approval?.at ?? "unknown",
          plan: "unknown",
        };
      case "mark-variations":
      case "report-checks":
      case "waive":
        return { source: items[asked.item]?.source ?? "unknown" };
      case "approve":
        return {
          source: items[asked.item]?.source ?? "unknown",
          plan: "unknown",
        };
      case "send-feedback":
        return {
          comments: comments
            .filter(({ isSent }) => !isSent)
            .map(({ id, version }) => ({ comment: id, version })),
          changes: seenDrafts(),
        };
      case "add-comment":
        return {
          source: asked.item === null ? null : items[asked.item]?.source,
          earlierMoves: [
            asked.item,
            asked.place.view === "library" ? asked.place.item : null,
          ].flatMap((id) => (id && items[id]?.earlierMoves) || []),
        };
      case "edit-comment":
      case "delete-comment":
      case "resolve-comment":
        return {
          version:
            comments.find(({ id }) => id === asked.comment)?.version ??
            "unknown",
        };
      case "reply":
      case "address-comment":
      case "report-comment":
      case "mark-addressed":
        return {};
    }
  }
}
