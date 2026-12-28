/** What the reviewer has written and no agent can see yet. */
import type { Comment } from "./comments";
import type { RequestedChange, ReviewState, StudioAction } from "./contract";
import { strayComments, threadsOf } from "./places";

export interface Feedback {
  comments: Comment[];
  changes: RequestedChange[];
}

const isUnsent = ({ isSent, isResolved, by }: Comment) =>
  !isSent && !isResolved && by.role === "human";

/**
 * Of what the item's panel lists. Without an item, of what the panels of all
 * items and of Site preview list, so that nobody sends a comment that they
 * cannot find.
 */
export function unsentFeedback(
  state: ReviewState,
  item: string | null,
): Feedback {
  const strays = strayComments(state.project.items, state.comments);
  const comments =
    item === null
      ? state.comments.filter((comment) => !strays.includes(comment))
      : threadsOf(item, state.comments);
  const reviews =
    item === null ? Object.values(state.items) : [state.items[item]];
  const decisions = new Set(
    reviews.flatMap((review) => review?.decisions ?? []),
  );
  return {
    comments: comments.filter(isUnsent),
    changes: state.changes.filter(
      (change) => change.state === "draft" && decisions.has(change.decision),
    ),
  };
}

/** Of a list of comments that the reviewer sees. */
export const unsentAmong = (comments: readonly Comment[]): Feedback => ({
  comments: comments.filter(isUnsent),
  changes: [],
});

/** Of the comments whose item is gone. */
export const unsentStrays = ({ project, comments }: ReviewState): Feedback =>
  unsentAmong(strayComments(project.items, comments));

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
