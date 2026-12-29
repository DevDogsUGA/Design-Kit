/**
 * What the person has marked, and the record that it becomes. The marks are in
 * the storage of the tab. Another page of the same origin could write there, so
 * they count as unknown data when they come back.
 */
import { plainText } from "../../gate/decide";
import type { GateFile } from "../../gate/gate-file";
import {
  formatRecord,
  type RecordComment,
  type RecordItem,
  type ReviewRecord,
} from "../../gate/record";
import { isRecord } from "../../host/values";
import { hashOf, type PageItem } from "./items";

export type Mark =
  /** `hash` is the one of `gate.json` when the person approved. */
  | { verdict: "approved"; hash: string }
  | { verdict: "changes"; comments: PageComment[] };

export interface PageComment extends RecordComment {
  /**
   * The element for the outline in the preview: its selector, its tag, and the
   * version of the preview that the person picked it in. The record leaves it
   * out, because `text` names the element in words.
   */
  pin?: { path: string; name: string; version: string };
}

/** By `story`. A story of an older review can be missing in the page. */
export type Marks = ReadonlyMap<string, Mark>;

/** The changed items that the person still has to look at, in their order. */
export const listOpen = (
  items: readonly PageItem[],
  marks: Marks,
): PageItem[] =>
  items.filter(
    ({ place, story, approvedBelow }) =>
      place === "review" && approvedBelow.length === 0 && !marks.has(story),
  );

export const LONGEST_COMMENT = 5000;

// ---- Changes

/** Nothing changes when the item is closed or has comments of the person. */
export function approve(marks: Marks, { story, approval }: PageItem): Marks {
  if (approval.kind === "closed" || marks.get(story)?.verdict === "changes")
    return marks;
  return new Map(marks).set(story, {
    verdict: "approved",
    hash: approval.hash,
  });
}

/** A comment is a request for a change, so it replaces an approval. */
export function addComment(
  marks: Marks,
  { story, canRequest }: PageItem,
  comment: PageComment,
): Marks {
  if (!canRequest) return marks;
  const before = marks.get(story);
  const comments = before?.verdict === "changes" ? before.comments : [];
  return new Map(marks).set(story, {
    verdict: "changes",
    comments: [...comments, comment],
  });
}

export function removeComment(
  marks: Marks,
  story: string,
  index: number,
): Marks {
  const before = marks.get(story);
  if (before?.verdict !== "changes") return marks;
  const comments = before.comments.filter((_, at) => at !== index);
  return comments.length === 0
    ? withdraw(marks, story)
    : new Map(marks).set(story, { verdict: "changes", comments });
}

export function withdraw(marks: Marks, story: string): Marks {
  const next = new Map(marks);
  next.delete(story);
  return next;
}

// ---- The record

/** In the order of the page. Then come the requests for what is gone. */
export function recordOf(
  { change }: GateFile,
  items: readonly PageItem[],
  marks: Marks,
): ReviewRecord {
  const known = items.map(({ story }) => story);
  const rest = [...marks.keys()].filter((story) => !known.includes(story));
  return {
    head: change.head,
    items: [...known, ...rest].flatMap((story): RecordItem[] => {
      const mark = marks.get(story);
      return mark ? [{ story, ...mark }] : [];
    }),
  };
}

export interface Merged {
  marks: Marks;
  added: number;
  /** The person has marked these again since. */
  kept: string[];
  /** Approvals of another version, which would no longer count. */
  dropped: string[];
}

/** The newest review of a person replaces the older one, so nothing may be lost. */
export function mergeRecord(
  marks: Marks,
  items: readonly PageItem[],
  record: ReviewRecord,
): Merged {
  const next = new Map(marks);
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const { story, ...mark } of record.items) {
    if (marks.has(story)) kept.push(story);
    else if (mark.verdict === "changes")
      next.set(story, {
        verdict: "changes",
        comments:
          mark.comments.length > 0 ? mark.comments : [{ text: "No text." }],
      });
    else if (canApprove(items, story, mark.hash)) next.set(story, mark);
    else dropped.push(story);
  }
  return { marks: next, added: next.size - marks.size, kept, dropped };
}

const canApprove = (
  items: readonly PageItem[],
  story: string,
  hash: string,
): boolean =>
  items.some(
    ({ story: own, approval }) =>
      own === story && approval.kind === "open" && approval.hash === hash,
  );

// ---- Storage

/**
 * The key has no commit, because marks and drafts have to outlive a new one. An
 * approval has its hash, so it cannot count for another version.
 */
export const storageKey = (
  {
    host,
    repository,
    change,
  }: Pick<GateFile, "host" | "repository" | "change">,
  what: "marks" | "drafts",
): string =>
  `design-kit.review-page.${what} ${JSON.stringify([host, repository, change.id])}`;

export const writeMarks = (marks: Marks): string => JSON.stringify([...marks]);

/**
 * Leaves out each mark that the page itself would not have made for this
 * version. The build of a new commit can still run while `gate.json` has it
 * already. So an approval stays when its hash is right, also without a preview.
 * A comment stays too, and `pinsOf` decides whether its element still counts.
 */
export function readMarks(
  text: string | null,
  items: readonly PageItem[],
): Marks {
  const marks = new Map<string, Mark>();
  let entries: unknown;
  try {
    entries = JSON.parse(text ?? "[]");
  } catch {
    return marks;
  }
  if (!Array.isArray(entries)) return marks;
  for (const entry of entries) {
    if (!Array.isArray(entry)) continue;
    const [story, value]: unknown[] = entry;
    if (typeof story !== "string") continue;
    const mark = readMark(value);
    if (mark && isPossible(items, story, mark)) marks.set(story, mark);
  }
  return marks;
}

function readMark(value: unknown): Mark | null {
  if (!isRecord(value)) return null;
  const { verdict, hash, comments } = value;
  if (verdict === "approved")
    return typeof hash === "string" ? { verdict, hash } : null;
  if (verdict !== "changes" || !Array.isArray(comments)) return null;
  const read = comments.flatMap((comment: unknown): PageComment[] => {
    if (!isRecord(comment) || typeof comment.text !== "string") return [];
    const { text, variation, pin } = comment;
    const { path, name, version } = isRecord(pin) ? pin : {};
    return [
      {
        text,
        ...(typeof variation === "string" && { variation }),
        ...(typeof path === "string" &&
          typeof name === "string" &&
          typeof version === "string" && { pin: { path, name, version } }),
      },
    ];
  });
  return read.length > 0 ? { verdict, comments: read } : null;
}

const isPossible = (
  items: readonly PageItem[],
  story: string,
  mark: Mark,
): boolean =>
  mark.verdict === "approved"
    ? items.some(
        (item) => item.story === story && hashOf(item.gate) === mark.hash,
      )
    : formatRecord({ head: null, items: [{ story, ...mark }] }).kind !==
      "invalid";

// ---- Pins

/**
 * The element of a pin in words, so that the comment makes sense without the
 * page. Both texts come from a preview, which can say anything.
 */
export function describePin({
  name,
  text,
}: {
  name: string;
  text: string;
}): string {
  const words = plainText(text, 80);
  return `On the element ${plainText(name, 40)}${words && ` with the text "${words}"`}`;
}
