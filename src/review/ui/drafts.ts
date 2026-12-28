/** Text that the reviewer has written and that is not saved yet. */
import type { Comment, Severity } from "../comments";
import type { ReviewState } from "../contract";
import { isOnPage, strayComments, threadsOf } from "../places";

export interface Written {
  text: string;
  severity: Severity;
}

/** An edit of a comment, or a reply to it. */
export interface Draft extends Written {
  /** The comment that the reviewer saw when they began. */
  comment: Comment;
  /** What the next save is about. Agents can read a reply to a sent comment. */
  base: Pick<Comment, "severity" | "version" | "isSent">;
}

const baseOf = ({ severity, version, isSent }: Comment): Draft["base"] => ({
  ...{ severity, version, isSent },
});

export const draftOf = (comment: Comment, text: string): Draft => ({
  ...{ text, severity: comment.severity, comment },
  base: baseOf(comment),
});

/**
 * After a refused save, the draft is about the comment as it is now. A severity
 * that the reviewer did not touch is the new one, so a second save keeps it.
 */
export function takeOver(draft: Draft, comment: Comment): Draft {
  const isChosen = draft.severity !== draft.base.severity;
  return {
    ...draft,
    severity: isChosen ? draft.severity : comment.severity,
    base: baseOf(comment),
  };
}

/**
 * What the reviewer typed while `sent` was on its way. Empty when they typed
 * nothing. Text after the sent one stands alone, and a changed text stays whole.
 */
export function typedSince(sent: string, now: string): string {
  const [before, after] = [sent.trim(), now.trim()];
  if (!after.startsWith(before)) return after;
  const rest = after.slice(before.length);
  return /^\S/.test(rest) ? after : rest.trim();
}

/** What stays in the editor after a save. Null when nothing does. */
export function draftAfterSave(
  sent: Written,
  now: Draft,
  /** With the saved edit or reply. */
  saved: Comment,
  isEdit: boolean,
): Draft | null {
  if (!isEdit) {
    const text = typedSince(sent.text, now.text);
    return text ? draftOf(saved, text) : null;
  }
  const isSame =
    now.text.trim() === sent.text.trim() && now.severity === sent.severity;
  return isSame
    ? null
    : { ...draftOf(saved, now.text), severity: now.severity };
}

/**
 * Drafts whose comment is gone, so no thread shows them. An edit counts when it
 * has a text of its own.
 */
const lostIn = (
  drafts: ReadonlyMap<DraftKey, Draft>,
  comments: readonly Comment[],
  /** True for a comment that the asking panel would list. */
  isListed: (comment: Comment) => boolean,
): [DraftKey, Draft][] =>
  [...drafts].filter(([key, { comment, text }]) => {
    const before = key.startsWith("edit") ? comment.text : "";
    if (text.trim() === before.trim() || text.trim() === "") return false;
    if (comments.some(({ id }) => id === comment.id)) return false;
    return isListed(comment);
  });

export const lostDrafts = (
  drafts: ReadonlyMap<DraftKey, Draft>,
  { comments, project }: Pick<ReviewState, "comments" | "project">,
  /** Null for the comments that no panel lists. */
  item: string | null,
): [DraftKey, Draft][] =>
  lostIn(drafts, comments, (comment) => {
    const found =
      item === null
        ? strayComments(project.items, [comment])
        : threadsOf(item, [comment]);
    return found.length > 0;
  });

/** Of the comments on every page of the site. */
export const lostPageDrafts = (
  drafts: ReadonlyMap<DraftKey, Draft>,
  { comments }: Pick<ReviewState, "comments">,
): [DraftKey, Draft][] => lostIn(drafts, comments, isOnPage);

// ---- The drafts of this page. They outlive the editor that shows them.

export type DraftKey = `${"edit" | "reply"} ${string}`;

let drafts: ReadonlyMap<DraftKey, Draft> = new Map();
const listeners = new Set<() => void>();

export const readDrafts = () => drafts;

export function watchDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setDraft(key: DraftKey, draft: Draft | null): void {
  const next = new Map(drafts);
  if (draft) next.set(key, draft);
  else next.delete(key);
  drafts = next;
  for (const listener of listeners) listener();
}
