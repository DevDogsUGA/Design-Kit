/**
 * Reads values from the answer of a host or from a file. Each function returns
 * the value, or throws a `HostError` that names what is wrong. It never returns
 * a default, because a missing comment could be an objection.
 */
import { type HostComment, invalid } from "./types";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const wrong = (what: string) => invalid(`The answer has no valid ${what}.`);

export function recordOf(
  value: unknown,
  what: string,
): Record<string, unknown> {
  if (!isRecord(value)) throw wrong(what);
  return value;
}

export function listOf(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw wrong(what);
  return value;
}

export function textOf(value: unknown, what: string): string {
  if (typeof value !== "string") throw wrong(what);
  return value;
}

/** A name, a branch or a URL. */
export function nameOf(value: unknown, what: string): string {
  const text = textOf(value, what);
  if (text === "") throw wrong(what);
  return text;
}

/** A positive number, which some answers hold as text. */
export function idOf(value: unknown, what: string): string {
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !/^[1-9]\d*$/.test(text)) throw wrong(what);
  return text;
}

export function timeOf(value: unknown, what: string): string {
  const time = Date.parse(textOf(value, what));
  if (Number.isNaN(time)) throw wrong(what);
  return new Date(time).toISOString();
}

/** SHA-1 or SHA-256. */
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

export function commitOf(value: unknown, what: string): string {
  const text = textOf(value, what);
  if (!COMMIT.test(text)) throw wrong(what);
  return text;
}

/** The full hash of a commit from the caller. It becomes a part of a URL. */
export function checkCommit(head: string | null): string {
  if (head === null || !COMMIT.test(head))
    throw invalid("This host needs the full hash of a commit.");
  return head;
}

export function checkBody(body: string, longest: number): string {
  if (body.trim() === "") throw invalid("The comment has no text.");
  if (body.length > longest)
    throw invalid(
      `The comment has ${body.length} characters, and the host takes ${longest}.`,
    );
  return body;
}

/** One line of at most `longest` characters. */
export function cutText(text: string, longest: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= longest) return line;
  // A cut can leave the first half of a character that has two.
  return `${line.slice(0, longest - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** Oldest first. In the same moment, the higher id is newer. */
export function sortComments<T extends HostComment>(comments: readonly T[]) {
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...comments].sort(
    (a, b) =>
      compare(a.createdAt, b.createdAt) ||
      a.id.length - b.id.length ||
      compare(a.id, b.id),
  );
}
