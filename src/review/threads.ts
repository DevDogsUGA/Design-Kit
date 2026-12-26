/**
 * The saved comments, and what an action does to them. Nothing here changes an
 * approval. The rules work out what a comment holds up each time, so an approval
 * counts again when its last comment is resolved.
 */
import { randomUUID } from "node:crypto";
import { sha256 } from "../core/transaction";
import type { Author, Comment, CommentPlace, Reply } from "./comments";

/** The rules add the version when they read it. */
export type SavedComment = Omit<Comment, "version">;

export interface SavedThreads {
  comments: SavedComment[];
  /** Of the newest comment, also after someone deleted it. */
  lastNumber: number;
}

const MAX_COMMENTS = 2000;
const MAX_REPLIES = 200;

export const versionOf = ({
  isSent,
  text,
  severity,
  replies,
  addressed,
  isResolved,
}: SavedComment): string =>
  sha256(
    JSON.stringify([isSent, text, severity, replies, addressed, isResolved]),
  );

/** Changes when the reviewer asks for something else, or answers. */
export const askedIn = ({ text, severity, replies }: SavedComment): string =>
  sha256(
    JSON.stringify([
      ...[text, severity],
      replies.filter(({ by }) => by.role === "human").map(({ id }) => id),
    ]),
  ).slice(0, 16);

/** The comments that hold up an item. */
export const openComments = (
  comments: readonly SavedComment[],
  item: string,
): SavedComment[] =>
  comments.filter(
    (comment) =>
      comment.item === item &&
      comment.severity === "blocking" &&
      !comment.isResolved,
  );

/**
 * The story of the item that a comment is about. Null for a comment on a design,
 * on the whole item, or on this item inside another one.
 */
export function storyOf({ item, place }: SavedComment): string | null {
  return place?.view === "library" &&
    place.item === item &&
    place.design === null
    ? place.story
    : null;
}

/** "comment 3" or "comments 3 and 5". */
export function nameComments(comments: readonly SavedComment[]): string {
  const numbers = comments.map(({ number }) => String(number));
  return `comment${numbers.length === 1 ? "" : "s"} ${new Intl.ListFormat("en").format(numbers)}`;
}

/** What an item still needs because of its open comments. */
export function commentTexts(open: readonly SavedComment[]): string[] {
  const addressed = open.filter((comment) => comment.addressed);
  const others = open.filter((comment) => !comment.addressed);
  return [
    ...(others.length > 0 ? [`Resolve ${nameComments(others)}.`] : []),
    ...(addressed.length > 0
      ? [`Check the fix for ${nameComments(addressed)}, then resolve it.`]
      : []),
  ];
}

// ---- Changes. Each one returns the new comments, or the reason for a refusal.

type Changed<T> = T | { error: string };

export function addComment<T extends SavedThreads>(
  saved: T,
  given: Pick<
    SavedComment,
    | "item"
    | "place"
    | "element"
    | "text"
    | "severity"
    | "isAboutOldCode"
    | "earlierMoves"
  >,
  by: Author,
  now: number,
): Changed<T> {
  if (saved.comments.length >= MAX_COMMENTS)
    return {
      error: `The review already has ${MAX_COMMENTS} comments. Delete some that are resolved.`,
    };
  const number = saved.lastNumber + 1;
  return {
    ...saved,
    lastNumber: number,
    comments: [
      ...saved.comments,
      {
        id: randomUUID(),
        number,
        ...given,
        by,
        at: now,
        // Only the reviewer has drafts.
        isSent: by.role === "agent",
        replies: [],
        addressed: null,
        isResolved: false,
      },
    ],
  };
}

export function deleteComment<T extends SavedThreads>(saved: T, id: string): T {
  return {
    ...saved,
    comments: saved.comments.filter((comment) => comment.id !== id),
  };
}

/** Another text or severity asks for something else, so the fix may not fit. */
export function editComment<T extends SavedThreads>(
  saved: T,
  comment: SavedComment,
  { text, severity }: Pick<SavedComment, "text" | "severity">,
): Changed<T> {
  if (text === comment.text && severity === comment.severity) return saved;
  if (comment.by.role === "agent" && text !== comment.text)
    return {
      error: `${comment.by.name} wrote comment ${comment.number}. Reply to it, or change only its severity.`,
    };
  return replace(saved, { ...comment, text, severity, addressed: null });
}

export function addReply<T extends SavedThreads>(
  saved: T,
  comment: SavedComment,
  text: string,
  by: Author,
  now: number,
): Changed<T> {
  if (comment.replies.length >= MAX_REPLIES)
    return {
      error: `Comment ${comment.number} already has ${MAX_REPLIES} replies. Write a new comment.`,
    };
  const reply: Reply = { id: randomUUID(), by, text, at: now };
  return replace(saved, {
    ...comment,
    replies: [...comment.replies, reply],
    // The reviewer answered the fix, so an agent has to look again.
    addressed: by.role === "human" ? null : comment.addressed,
  });
}

export function resolveComment<T extends SavedThreads>(
  saved: T,
  comment: SavedComment,
  isResolved: boolean,
): T {
  if (comment.isResolved === isResolved) return saved;
  return replace(saved, {
    ...comment,
    isResolved,
    addressed: isResolved ? comment.addressed : null,
  });
}

export function addressComment<T extends SavedThreads>(
  saved: T,
  comment: SavedComment,
  text: string,
  by: Author,
  now: number,
): Changed<T> {
  if (comment.isResolved)
    return {
      error: `The reviewer already resolved comment ${comment.number}.`,
    };
  return replace(saved, {
    ...comment,
    addressed: { by: by.name, text, at: now },
  });
}

export function sendComments<T extends SavedThreads>(
  saved: T,
  ids: ReadonlySet<string>,
): T {
  return {
    ...saved,
    comments: saved.comments.map((comment) =>
      ids.has(comment.id) ? { ...comment, isSent: true } : comment,
    ),
  };
}

function replace<T extends SavedThreads>(saved: T, next: SavedComment): T {
  return {
    ...saved,
    comments: saved.comments.map((comment) =>
      comment.id === next.id ? next : comment,
    ),
  };
}

/** True for a comment on the item, and for one made in its preview. */
export const isCommentAbout = (
  { item, place }: SavedComment,
  id: string,
): boolean => item === id || (place?.view === "library" && place.item === id);

/** The comments of an item that has another id now. */
export function renameInComments(
  comments: readonly SavedComment[],
  from: string,
  to: string,
): SavedComment[] {
  const rename = (place: CommentPlace | null): CommentPlace | null =>
    place?.view === "library" && place.item === from
      ? { ...place, item: to }
      : place;
  return comments.map((comment) => ({
    ...comment,
    item: comment.item === from ? to : comment.item,
    place: rename(comment.place),
  }));
}
