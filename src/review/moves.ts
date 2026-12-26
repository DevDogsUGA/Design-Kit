/**
 * Which draft a comment is about. An approval gives a draft another id, and a
 * later draft can get the old one. So a comment saves the approvals that gave
 * this id away before its draft came, and follows only the others.
 */
import type { ApprovalFile } from "./contract";
import type { ReviewItem } from "./items";
import { isCommentAbout, renameInComments, type SavedComment } from "./threads";

const moveKey = ({ item, approvedAt }: ApprovalFile): string =>
  `${item} ${approvedAt}`;
/** Nobody knows which draft an approval moved that cannot be read. */
const unreadKey = (item: string): string => `${item} unread`;

/** By the id of an item on screen: the approvals from before it, as keys. */
export function findEarlierMoves(
  items: readonly Pick<ReviewItem, "id">[],
  approvals: readonly ApprovalFile[],
  {
    unread,
    isGone,
  }: {
    /** Items whose approval file is damaged. */
    unread: readonly string[];
    /**
     * Storybook can list the old file for a moment after it moved. Then the item
     * is still the draft that the approval is about.
     */
    isGone: (id: string) => boolean;
  },
): Record<string, string[]> {
  return Object.fromEntries(
    items.flatMap(({ id }): [string, string[]][] => {
      const moves = approvals.filter(({ movedFrom }) => movedFrom === id);
      const known = moves.length > 0 && !isGone(id) ? moves.map(moveKey) : [];
      const keys = [...known, ...unread.map(unreadKey)];
      return keys.length > 0 ? [[id, keys]] : [];
    }),
  );
}

/**
 * The comments with the new ids of the drafts that they are about. The studio
 * can stop between an approval and the save of its comments, another page can
 * save a comment with the old id later, and an approval can come from Git.
 * Returns the same list when nothing moves.
 */
export function followMoves(
  comments: SavedComment[],
  items: readonly Pick<ReviewItem, "id">[],
  approvals: readonly ApprovalFile[],
): SavedComment[] {
  const listed = new Set(items.map(({ id }) => id));
  let found = comments;
  // Two drafts can have had the same id. The older comments go first.
  for (const approval of approvals.toSorted((a, b) =>
    a.approvedAt < b.approvedAt ? -1 : 1,
  )) {
    const { item: to, movedFrom: from } = approval;
    if (from === undefined || !listed.has(to)) continue;
    const isMoved = (comment: SavedComment) =>
      isCommentAbout(comment, from) &&
      !comment.earlierMoves.includes(moveKey(approval)) &&
      !comment.earlierMoves.includes(unreadKey(to));
    if (found.some(isMoved))
      found = found.flatMap((comment) =>
        isMoved(comment) ? renameInComments([comment], from, to) : [comment],
      );
  }
  return found;
}
