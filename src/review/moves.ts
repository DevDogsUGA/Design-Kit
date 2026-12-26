/**
 * Which draft a comment is about. An approval gives a draft another id, and a
 * later draft can get the old one. So a comment saves the approvals that gave
 * this id away before its draft came, and follows only the others.
 */
import type { ApprovalFile } from "./contract";
import type { ReviewItem } from "./items";
import type { Facts } from "./rules";
import { isCommentAbout, renameInComment, type SavedComment } from "./threads";

/** A second approval has another time, and moved nothing. */
const movedAt = (approval: ApprovalFile): string =>
  approval.movedAt ?? approval.approvedAt;
const moveKey = (approval: ApprovalFile): string =>
  `${approval.item} ${movedAt(approval)}`;
/** Nobody knows which draft an approval moved that cannot be read. */
const unreadKey = (item: string): string => `${item} unread`;

interface Move {
  from: string;
  to: string;
  at: number;
  key: string;
}

/** The first one first. */
const listMoves = (approvals: Facts["approvals"]): Move[] =>
  Object.values(approvals)
    .flatMap((approval) => {
      const { item: to, movedFrom: from } = approval;
      const at = Date.parse(movedAt(approval));
      return from === undefined
        ? []
        : [{ from, to, at, key: moveKey(approval) }];
    })
    // As times, because an approval from Git can have a time zone.
    .toSorted((a, b) => a.at - b.at);

/** True for an approval from before the draft that the comment is about. */
const isEarlier = ({ earlierMoves }: SavedComment, { to, key }: Move) =>
  earlierMoves.includes(key) || earlierMoves.includes(unreadKey(to));

/** False while a damaged file can have a move that the comment follows. */
const isOrderKnown = (
  { earlierMoves }: SavedComment,
  unread: readonly string[] = [],
): boolean => unread.every((item) => earlierMoves.includes(unreadKey(item)));

/**
 * The comments with the id of a draft that are, or may be, about an earlier one.
 * They wait for another approval, so they stay when this draft moves. `facts`
 * are from before that.
 */
export const waitingComments = (
  comments: readonly SavedComment[],
  from: string,
  { approvals, unreadApprovals }: Omit<MoveFacts, "items">,
): Set<string> => {
  const moves = listMoves(approvals).filter((move) => move.from === from);
  const isWaiting = (comment: SavedComment) =>
    isCommentAbout(comment, from) &&
    (!isOrderKnown(comment, unreadApprovals) ||
      moves.some((move) => !isEarlier(comment, move)));
  return new Set(comments.filter(isWaiting).map(({ id }) => id));
};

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
 *
 * Two drafts can have had the same id. Then a comment belongs to the first
 * approval that it does not know. While Storybook does not list that item, or
 * nobody can read an approval file that may be older, the comment waits. A wrong
 * move would be saved, and nothing could find it again.
 */
export function followMoves(
  comments: SavedComment[],
  { items, approvals, unreadApprovals }: MoveFacts,
): SavedComment[] {
  const listed = new Set(items.map(({ id }) => id));
  const moves = listMoves(approvals);

  const follow = (first: SavedComment): SavedComment => {
    const canMove = isOrderKnown(first, unreadApprovals);
    let comment = first;
    for (const move of moves) {
      const { from, to } = move;
      if (!isCommentAbout(comment, from) || isEarlier(first, move)) continue;
      if (!canMove || !listed.has(to)) return comment;
      comment = renameInComment(comment, from, to);
    }
    return comment;
  };
  const followed = comments.map(follow);
  return followed.some((comment, index) => comment !== comments[index])
    ? followed
    : comments;
}

type MoveFacts = Pick<Facts, "items" | "approvals" | "unreadApprovals">;
