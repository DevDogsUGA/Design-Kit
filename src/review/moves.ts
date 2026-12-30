/**
 * Which draft a comment is about. An approval gives a draft another id, and a
 * later draft can get the old one. So a comment saves the approvals that gave
 * this id away before its draft came, and follows only the others.
 *
 * Storybook can list a draft for a moment after its file is gone. The approvals
 * from before that draft are then the ones from when the studio last saw its
 * file. A studio that never saw it, or a second file with the same id, makes the
 * draft unclear, and then the studio saves no comment on it.
 */
import type { ApprovalFile } from "./contract";
import type { Facts, SavedReview } from "./rules";
import { isCommentAbout, renameInComment, type SavedComment } from "./threads";
import { own } from "./values";

/** Says that an approval gave a draft another id. */
export interface SavedMove {
  /** The new id. */
  item: string;
  movedFrom: string;
  /** ISO 8601. */
  movedAt: string;
}

/** Null when the approval moved nothing. */
function moveOf(approval: ApprovalFile): SavedMove | null {
  const { item, movedFrom, approvedAt } = approval;
  // A second approval has another time, and moved nothing.
  const { movedAt = approvedAt } = approval;
  return movedFrom === undefined ? null : { item, movedFrom, movedAt };
}

/**
 * A withdrawal deletes the approval file, and the item keeps its new id. So the
 * saved review remembers the move, for a comment that comes later.
 */
export function rememberMove(
  moves: SavedMove[],
  approval: ApprovalFile | undefined,
): SavedMove[] {
  const move = approval ? moveOf(approval) : null;
  if (!move || moves.some((known) => moveKey(known) === moveKey(move)))
    return moves;
  return [...moves, move];
}

const moveKey = ({ item, movedAt }: SavedMove): string => `${item} ${movedAt}`;
/** Nobody knows which draft an approval moved that cannot be read. */
const unreadKey = (item: string): string => `${item} unread`;
/** Nobody knows which draft Storybook listed. No comment is saved with it. */
const UNCLEAR = " unclear";

export interface Move {
  from: string;
  to: string;
  at: number;
  key: string;
}

/** The first one first. */
export function listMoves(
  approvals: Facts["approvals"],
  remembered: readonly SavedMove[],
): Move[] {
  const found = Object.values(approvals).flatMap((approval) => {
    const move = moveOf(approval);
    return move ? [move] : [];
  });
  // Git can bring a file back that someone withdrew.
  const moves = new Map(
    [...remembered, ...found].map((move) => [moveKey(move), move]),
  );
  return (
    [...moves]
      .map(([key, { item: to, movedFrom: from, movedAt }]) => ({
        ...{ from, to, key },
        at: Date.parse(movedAt),
      }))
      // As times, because an approval from Git can have a time zone.
      .toSorted((a, b) => a.at - b.at)
  );
}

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
  { comments, moves: remembered }: MovesOfReview,
  from: string,
  { approvals, unreadApprovals }: Omit<MoveFacts, "items">,
): Set<string> => {
  const moves = listMoves(approvals, remembered).filter(
    (move) => move.from === from,
  );
  const isWaiting = (comment: SavedComment) =>
    isCommentAbout(comment, from) &&
    (!isOrderKnown(comment, unreadApprovals) ||
      moves.some((move) => !isEarlier(comment, move)));
  return new Set(comments.filter(isWaiting).map(({ id }) => id));
};

/** `ItemReview.earlierMoves` of the item with this id. */
export function findEarlierMoves(
  id: string,
  moves: readonly Move[],
  { goneItems = {}, unreadApprovals = [] }: Facts,
): string[] {
  const now = [
    ...moves.filter(({ from }) => from === id).map(({ key }) => key),
    ...unreadApprovals.map(unreadKey),
  ];
  const gone = own(goneItems, id);
  // Without an approval there is only one draft that a comment can be about.
  if (!gone || now.length === 0) return now;
  return gone.earlierMoves ?? [id + UNCLEAR];
}

/**
 * What a new comment saves of the `earlierMoves` that were on screen. When the
 * draft was unclear, the author has to look again. `error` says why, and the
 * caller adds what to do.
 */
export function settleEarlierMoves(
  seen: readonly string[],
): { earlierMoves: string[] } | { error: string } {
  const unclear = seen.find((key) => key.endsWith(UNCLEAR));
  if (unclear === undefined) return { earlierMoves: [...seen] };
  const id = unclear.slice(0, -UNCLEAR.length);
  return {
    error: `Storybook listed a story file with the id "${id}" that is gone, and an approval can have moved it. So nobody can tell which draft the comment is about. Wait until Storybook lists only files that exist.`,
  };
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
  { comments, moves: remembered }: MovesOfReview,
  { items, approvals, unreadApprovals }: MoveFacts,
): SavedComment[] {
  const listed = new Set(items.map(({ id }) => id));
  const moves = listMoves(approvals, remembered);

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

type MovesOfReview = Pick<SavedReview, "comments" | "moves">;
type MoveFacts = Pick<Facts, "items" | "approvals" | "unreadApprovals">;
