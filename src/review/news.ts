/** What agents did between two states of the review. */
import type { ReviewState } from "./contract";

export interface News {
  text: string;
  /** The item that has the thread or the change. */
  item: string | null;
  /** Null for a requested change. */
  comment: string | null;
}

type Threads = Pick<ReviewState, "comments" | "changes">;

export function newsIn(before: Threads, after: Threads): News[] {
  const comments = after.comments.flatMap((comment): News[] => {
    const { id, number, item, by, addressed, replies } = comment;
    const old = before.comments.find((other) => other.id === id);
    const tell = (text: string) => [{ text, item, comment: id }];
    if (!old)
      return by.role === "agent"
        ? tell(`${by.name} wrote comment ${number}.`)
        : [];
    // An agent can reply and address the comment at once. That is one thing.
    if (addressed && addressed.at !== old.addressed?.at)
      return tell(`${addressed.by} addressed comment ${number}.`);
    const reply = replies.findLast(
      (one) =>
        one.by.role === "agent" &&
        !old.replies.some((known) => known.id === one.id),
    );
    return reply ? tell(`${reply.by.name} replied to comment ${number}.`) : [];
  });
  const changes = after.changes.flatMap((change): News[] => {
    const { decision, name, items, addressed, state } = change;
    const old = before.changes.find((other) => other.decision === decision);
    return state === "addressed" &&
      addressed &&
      addressed.at !== old?.addressed?.at
      ? [
          {
            text: `${addressed.by} reports ${name} done.`,
            item: items[0] ?? null,
            comment: null,
          },
        ]
      : [];
  });
  return [...comments, ...changes];
}
