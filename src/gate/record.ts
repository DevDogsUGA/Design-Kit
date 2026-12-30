/**
 * The record of one person's design review. It is a JSON block in a comment on
 * the pull request. Anyone can write a comment, so `readRecord` trusts nothing in
 * it. This file runs in a browser too.
 */
import { isRecord } from "../host/values";

export interface ReviewRecord {
  /** The commit that the person looked at. It is only shown, and decides nothing. */
  head: string | null;
  items: RecordItem[];
}

export type RecordItem =
  | { story: string; verdict: "approved"; hash: string }
  | { story: string; verdict: "changes"; comments: RecordComment[] };

export interface RecordComment {
  text: string;
  variation?: string;
}

export type ReadRecord =
  | { kind: "record"; record: ReviewRecord }
  | { kind: "none" }
  /** `reason` is a sentence. */
  | { kind: "damaged"; reason: string }
  | { kind: "unknown-version"; version: number };

export type WrittenRecord =
  | { kind: "text"; text: string }
  /** The number of characters that it would need. */
  | { kind: "too-long"; length: number }
  | { kind: "invalid"; reason: string };

const KEY = "designKitReview";
const VERSION = 1;
/** GitHub takes 65,536 characters. */
export const MAX_RECORD_LENGTH = 60_000;

const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const REVIEW_HASH = /^[0-9a-f]{64}$/;

// ---- Write

/**
 * The whole comment: a text for people, then the block. GitLab runs a line that
 * starts with a command such as `/merge`, so no line starts with a slash. Every
 * text from a person or from a file name is code there. Nothing in code is a
 * link, a mention or HTML.
 */
export function formatRecord(record: ReviewRecord): WrittenRecord {
  const block = formatBlock(record);
  const read = readRecord(block);
  if (read.kind !== "record")
    return {
      kind: "invalid",
      reason: read.kind === "damaged" ? read.reason : "Nothing can read it.",
    };
  const start = `${describeReview(record)}\n\n`;
  const end = `Post a new comment to change this review. An edited comment does not count.\n\n${block}`;
  const list = record.items.map(describeItem).join("\n");
  const full = `${start}${list}${list && "\n\n"}${end}`;
  if (full.length <= MAX_RECORD_LENGTH) return { kind: "text", text: full };
  const text = `${start}The list is too long for this text. It is in the block below.\n\n${end}`;
  return text.length <= MAX_RECORD_LENGTH
    ? { kind: "text", text }
    : { kind: "too-long", length: text.length };
}

function formatBlock({ head, items }: ReviewRecord): string {
  const value = {
    [KEY]: VERSION,
    ...(head !== null && { head }),
    items: items.map((item) =>
      item.verdict === "approved"
        ? { story: item.story, verdict: item.verdict, hash: item.hash }
        : {
            story: item.story,
            verdict: item.verdict,
            comments: item.comments.map(({ text, variation }) => ({
              text,
              ...(variation !== undefined && { variation }),
            })),
          },
    ),
  };
  // JSON may have these as they are, but some programs end a line there.
  const json = JSON.stringify(value, null, 2).replace(
    /[\u0085\u2028\u2029]/g,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return `\`\`\`json\n${json}\n\`\`\``;
}

function describeReview({ head, items }: ReviewRecord): string {
  const approved = items.filter(({ verdict }) => verdict === "approved").length;
  const changes = items.length - approved;
  const counts = [
    ...(approved > 0
      ? [`${approved} ${approved === 1 ? "component" : "components"} approved`]
      : []),
    ...(changes > 0
      ? [`${changes} ${changes === 1 ? "needs" : "need"} a change`]
      : []),
  ];
  const place = head === null ? "" : ` of the commit ${asCode(head)}`;
  return `Design review${place}. ${counts.join(", ") || "It names no component"}.`;
}

function describeItem(item: RecordItem): string {
  if (item.verdict === "approved") return `- ${asCode(item.story)}: approved`;
  const comments = item.comments.map(({ text, variation }) => {
    const lines = text.split(LINE_END).filter((line) => line.trim() !== "");
    const place = variation?.trim() ? `${asCode(variation)}: ` : "";
    return `  - ${place}${lines.map(asCode).join("\n    ") || "No text."}`;
  });
  return [`- ${asCode(item.story)}: needs a change`, ...comments].join("\n");
}

const LINE_END = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;

/** Markdown for text on one line that shows exactly as it is. */
export function asCode(text: string): string {
  const line = text.split(LINE_END).join(" ");
  const longest = (line.match(/`+/g) ?? []).reduce(
    (length, run) => Math.max(length, run.length),
    0,
  );
  const ticks = "`".repeat(longest + 1);
  const space = line.startsWith("`") || line.endsWith("`") ? " " : "";
  return `${ticks}${space}${line}${space}${ticks}`;
}

// ---- Read

/**
 * A comment is a record when a `json` block in it is an object with the key
 * `designKitReview`. A block that tries to be one and has a mistake is damaged,
 * because a request for changes could be in it.
 */
export function readRecord(body: string): ReadRecord {
  const found = listJsonBlocks(body).flatMap((block) => {
    const result = readBlock(block);
    return result.kind === "none" ? [] : [result];
  });
  if (found.length > 1)
    return damaged(
      "It has two blocks with a review, and nobody can tell which one counts.",
    );
  return found[0] ?? { kind: "none" };
}

const damaged = (reason: string): ReadRecord => ({ kind: "damaged", reason });

interface JsonBlock {
  text: string;
  hasEnd: boolean;
  /** It is in HTML, such as a comment, where it is no block for Markdown. */
  isHidden: boolean;
}

/** HTML whose content is no Markdown, by its start. It ends at `end`. */
const HTML_BLOCKS: readonly { start: RegExp; end: RegExp }[] = [
  { start: /^<!--/, end: /-->/ },
  { start: /^<\?/, end: /\?>/ },
  { start: /^<!\[CDATA\[/, end: /\]\]>/ },
  { start: /^<![a-z]/i, end: />/ },
  {
    start: /^<(?:pre|script|style|textarea)(?:[\s>]|$)/i,
    end: /<\/(?:pre|script|style|textarea)>/i,
  },
  // Any other tag. Markdown starts again after an empty line.
  { start: /^<\/?[a-z][a-z\d-]*(?:[\s/>]|$)/i, end: /^\s*$/ },
];

/** Such HTML can start a line, and also the text of an entry in a list. */
const LINE_START = /^\s*(?:(?:[-+*]|\d{1,9}[.)])\s+)*/;

/**
 * The fenced `json` blocks, by the rules of Markdown. A line in a quote starts
 * with ">", so it opens none, and neither does a line inside another block. In
 * GitLab, everything between two lines with only ">>>" is a quote too.
 *
 * A block in HTML is in the list, because its author may not know that nobody
 * sees it as a block. This reads a tag in an indented example as HTML too. Then a
 * review waits that could count, and its author can post it again without that.
 */
function listJsonBlocks(body: string): JsonBlock[] {
  const blocks: JsonBlock[] = [];
  let open: { mark: string; isJson: boolean; lines: string[] } | null = null;
  /** The end of the HTML around this line. */
  let htmlEnd: RegExp | null = null;
  const close = (hasEnd: boolean) => {
    if (open?.isJson)
      blocks.push({
        ...{ text: open.lines.join("\n"), hasEnd },
        isHidden: htmlEnd !== null,
      });
    open = null;
  };
  const lines = body.split(/\r\n|\n|\r/);
  const lastQuoteMark = lines.findLastIndex(isQuoteMark);
  let isQuoted = false;
  for (const [index, line] of lines.entries()) {
    // The first mark of a pair counts only when a second one follows.
    if (!open && isQuoteMark(line))
      isQuoted = !isQuoted && index < lastQuoteMark;
    if (isQuoted) continue;
    if (!open && htmlEnd === null) {
      const text = line.slice(LINE_START.exec(line)?.[0].length ?? 0);
      htmlEnd = HTML_BLOCKS.find(({ start }) => start.test(text))?.end ?? null;
    }
    // The end counts in a block too, because that block is only text there.
    if (htmlEnd?.test(line)) {
      close(false);
      htmlEnd = null;
      continue;
    }
    const [, mark, rest = ""] = /^ {0,3}(`{3,}|~{3,})(.*)$/s.exec(line) ?? [];
    if (open) {
      const isEnd =
        mark !== undefined && mark.startsWith(open.mark) && rest.trim() === "";
      if (isEnd) close(true);
      else open.lines.push(line);
    } else if (
      mark !== undefined &&
      !(mark.startsWith("`") && rest.includes("`"))
    ) {
      const [language = ""] = rest.trim().split(/\s/, 1);
      open = { mark, isJson: language.toLowerCase() === "json", lines: [] };
    }
  }
  close(false);
  return blocks;
}

const isQuoteMark = (line: string): boolean => /^ {0,3}>>>\s*$/.test(line);

/** The key in JSON that nobody can parse: in quotes, before a colon, or cut off. */
const BROKEN_KEY = new RegExp(
  `(["'])${KEY}\\1|(?:^|[{,])\\s*${KEY}\\s*:|["']${KEY}\\s*$`,
);

const HIDDEN =
  "Its block is inside HTML, so the page does not show it as a block. Post it without the HTML around it.";

function readBlock({ text, hasEnd, isHidden }: JsonBlock): ReadRecord {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    const plain = text.replace(/\\u([0-9a-f]{4})/gi, (_, code: string) =>
      String.fromCharCode(Number.parseInt(code, 16)),
    );
    if (!BROKEN_KEY.test(plain)) return { kind: "none" };
    if (isHidden) return damaged(HIDDEN);
    return damaged(
      hasEnd ? "Its block is not valid JSON." : "Its block has no end.",
    );
  }
  if (!isRecord(value) || !Object.hasOwn(value, KEY)) return { kind: "none" };
  if (isHidden) return damaged(HIDDEN);
  if (!hasEnd) return damaged("Its block has no end.");
  const repeated = findRepeatedKey(text);
  if (repeated !== null)
    return damaged(`It has the key ${JSON.stringify(repeated)} twice.`);
  const version = value[KEY];
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1)
    return damaged(`The version in "${KEY}" is not a whole number.`);
  if (version !== VERSION) return { kind: "unknown-version", version };
  return readValue(value);
}

function readValue(value: Record<string, unknown>): ReadRecord {
  const head = value.head ?? null;
  if (head !== null && !(typeof head === "string" && COMMIT.test(head)))
    return damaged('The commit in "head" is not a full hash.');
  if (!Array.isArray(value.items)) return damaged("It has no list of items.");
  const items = new Map<string, RecordItem>();
  for (const [index, entry] of value.items.entries()) {
    const item = readItem(entry);
    if (typeof item === "string") return damaged(`Item ${index + 1} ${item}.`);
    if (items.has(item.story))
      return damaged(`It has two entries for ${JSON.stringify(item.story)}.`);
    items.set(item.story, item);
  }
  return { kind: "record", record: { head, items: [...items.values()] } };
}

/** Returns what is wrong as the end of a sentence. */
function readItem(entry: unknown): RecordItem | string {
  if (!isRecord(entry)) return "is no object";
  const { story, verdict, hash } = entry;
  if (typeof story !== "string" || !isStoryPath(story))
    return 'has no path of a story from the root of the repository in "story"';
  if (verdict === "approved")
    return typeof hash === "string" && REVIEW_HASH.test(hash)
      ? { story, verdict, hash }
      : 'is approved without a review hash in "hash"';
  if (verdict !== "changes")
    return 'has another verdict than "approved" or "changes"';
  const comments = readComments(entry.comments ?? []);
  return comments
    ? { story, verdict, comments }
    : 'has "comments" that are no list of texts';
}

function readComments(value: unknown): RecordComment[] | null {
  if (!Array.isArray(value)) return null;
  const comments: RecordComment[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const { text, variation } = entry;
    if (typeof text !== "string") return null;
    if (variation === undefined) comments.push({ text });
    else if (typeof variation === "string") comments.push({ text, variation });
    else return null;
  }
  return comments;
}

/** One path for each file, so without ".", ".." and empty parts. */
function isStoryPath(path: string): boolean {
  return (
    !/[\\\p{Cc}\u2028\u2029]|^[A-Za-z]:/u.test(path) &&
    path
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

/**
 * `JSON.parse` keeps the last one of two equal keys, and a person may read the
 * first. `json` is valid, so a text before a colon is a key.
 */
function findRepeatedKey(json: string): string | null {
  const open: (Set<string> | null)[] = [];
  let last = "";
  for (const [token] of json.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:]/g)) {
    if (token === "{") open.push(new Set());
    else if (token === "[") open.push(null);
    else if (token === "}" || token === "]") open.pop();
    else if (token === ":") {
      const keys = open.at(-1);
      if (keys?.has(last)) return last;
      keys?.add(last);
    } else {
      const text: unknown = JSON.parse(token);
      last = String(text);
    }
  }
  return null;
}
