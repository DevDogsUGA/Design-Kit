/** What the reviewer has written and no agent can see yet. */
import type { Comment } from "./comments";
import type { RequestedChange, ReviewState, StudioAction } from "./contract";
import { threadsOf } from "./places";

export interface Feedback {
  comments: Comment[];
  changes: RequestedChange[];
}

/** Of what the item's panel lists, or of the whole review without an item. */
export function unsentFeedback(
  state: ReviewState,
  item: string | null,
): Feedback {
  const comments =
    item === null ? state.comments : threadsOf(item, state.comments);
  const decisions = item === null ? null : (state.items[item]?.decisions ?? []);
  return {
    comments: comments.filter(
      ({ isSent, isResolved, by }) =>
        !isSent && !isResolved && by.role === "human",
    ),
    changes: state.changes.filter(
      (change) =>
        change.state === "draft" &&
        (decisions?.includes(change.decision) ?? true),
    ),
  };
}

export const countFeedback = ({ comments, changes }: Feedback): number =>
  comments.length + changes.length;

/** The action that sends exactly this. */
export const sendingOf = (
  { comments, changes }: Feedback,
  { decisions }: Pick<ReviewState, "decisions">,
): Extract<StudioAction, { type: "send-feedback" }> => ({
  type: "send-feedback",
  comments: comments.map(({ id, version }) => ({ comment: id, version })),
  changes: changes.map(({ decision }) => ({
    decision,
    version: decisions.find(({ id }) => id === decision)?.version ?? "",
  })),
});

/** "2 comments and 1 change". */
export function describeFeedback({ comments, changes }: Feedback): string {
  const count = (list: readonly unknown[], one: string) =>
    list.length === 0
      ? []
      : [`${list.length} ${list.length === 1 ? one : `${one}s`}`];
  return [...count(comments, "comment"), ...count(changes, "change")].join(
    " and ",
  );
}
