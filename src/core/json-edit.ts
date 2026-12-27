/** Edits JSON files that people also edit, so comments and layout stay. */
import { isDeepStrictEqual } from "node:util";
import {
  applyEdits,
  createScanner,
  type Edit,
  getNodeValue,
  type Node as JsonNode,
  parseTree,
} from "jsonc-parser";

/**
 * Deletes one item of an array or one property of an object, with its comma and
 * the comments after it on its line. It keeps every other comment, and the line
 * break that ends a `//` comment. `modify` from jsonc-parser also deletes the
 * comments before the item, and it breaks a one-line array when it removes the
 * last item.
 */
export function removeChild(
  text: string,
  children: readonly JsonNode[],
  index: number,
): string {
  const { offset, length, parent } = children[index]!;
  const previous = children[index - 1];
  const gapStart = previous
    ? previous.offset + previous.length
    : parent!.offset + 1;
  const gap = readGap(text, gapStart, offset);
  const after = readGap(text, offset + length);

  const edits: Edit[] = [];
  const remove = (from: number, to: number) =>
    edits.push({ offset: from, length: to - from, content: "" });

  let start = offset;
  if (!after.comma || after.comma.line > 0) {
    // The comma before the item goes when no comma follows, or when the list
    // starts its lines with commas.
    const isAdjacent =
      gap.comma !== undefined &&
      text.slice(gap.comma.offset + 1, offset).trim() === "";
    if (isAdjacent) start = gap.comma!.offset;
    else if (!after.comma && gap.comma) {
      remove(gap.comma.offset, gap.comma.offset + 1);
    }
    if (after.comma && !isAdjacent) {
      const { offset: comma } = after.comma;
      remove(
        comma,
        comma + 1 + /^[ \t]*/.exec(text.slice(comma + 1))![0].length,
      );
    }
  }

  const before = /(\r?\n)?[ \t]*$/.exec(text.slice(0, start))!;
  const lineBreak = before[1] ?? "";
  if (lineBreak && after.endsLine) {
    // The item has its own line. The line break after it stays.
    remove(before.index, after.end);
  } else if (after.comma?.line === 0) {
    remove(start, after.end);
  } else {
    const endsComment = gap.commentBreaks.has(before.index);
    remove(before.index + (endsComment ? lineBreak.length : 0), after.end);
  }
  return applyEdits(text, edits);
}

interface Gap {
  /** The first comma, and the number of line breaks before it. */
  comma?: { offset: number; line: number };
  /**
   * End of what belongs to the item before the gap: spaces, comments, and its
   * comma, all on the line of that item. A comment between the comma and
   * another item on the same line belongs to the other item.
   */
  end: number;
  /** True when a line break is at `end`. */
  endsLine: boolean;
  /** Offsets of the line breaks that end a `//` comment. */
  commentBreaks: Set<number>;
}

/** Reads the text between two items, up to `limit` or the next value. */
function readGap(text: string, start: number, limit = text.length): Gap {
  const scanner = createScanner(text, false);
  scanner.setPosition(start);
  const gap: Gap = {
    end: start,
    endsLine: false,
    commentBreaks: new Set(),
  };
  let line = 0;
  let afterLineComment = false;
  for (;;) {
    scanner.scan();
    const offset = scanner.getTokenOffset();
    const end = offset + scanner.getTokenLength();
    // getTokenValue() is empty for a comma or a bracket.
    const token = text.slice(offset, end);
    // The token at the end of the text is empty.
    if (token === "" || offset >= limit) return gap;

    const isLineComment = token.startsWith("//");
    if (/^[\r\n]/.test(token)) {
      if (line === 0) Object.assign(gap, { end: offset, endsLine: true });
      if (afterLineComment) gap.commentBreaks.add(offset);
      line += 1;
    } else if (token === ",") {
      gap.comma = { offset, line };
      if (line === 0) gap.end = end;
    } else if (isLineComment || token.startsWith("/*")) {
      if (line === 0 && !gap.comma) gap.end = end;
      line += token.split("\n").length - 1;
    } else if (/^[ \t]/.test(token)) {
      // Spaces before a bracket stay, and spaces after the comma go.
      if (line === 0 && gap.comma && gap.end === offset) gap.end = end;
    } else {
      return gap;
    }
    afterLineComment = isLineComment;
  }
}

// ---- Single settings

/** Keys from the root of the file to one value. */
export type KeyPath = readonly [string, ...string[]];

/** The default `printWidth` of Prettier. */
const PRINT_WIDTH = 80;
/** One more level of indentation in a file that has no other. */
const STEP = "  ";

/**
 * Sets one value, and changes no other text. An object only gets the keys that
 * `value` has, and a missing object is created. A line that the value makes too
 * long breaks as Prettier breaks it. `modify` from jsonc-parser moves a comment
 * behind the last property to the new one, and it formats the line before it.
 */
export function setValue(text: string, path: KeyPath, value: unknown): string {
  return breakLongLine(replaceValue(text, path, value), path);
}

function replaceValue(text: string, path: KeyPath, value: unknown): string {
  const root = parseRoot(text);
  const node = findValue(root, path);
  if (node?.type === "object" && isRecord(value)) {
    return Object.entries(value).reduce(
      (result, [key, entry]) => replaceValue(result, [...path, key], entry),
      text,
    );
  }
  if (node) {
    return isDeepStrictEqual(getNodeValue(node), value)
      ? text
      : splice(text, node, printInline(value));
  }
  const [first, ...rest] = path.slice(0, -1);
  const key = path.at(-1) ?? path[0];
  if (first === undefined) return addProperty(text, root, key, value);
  const parent = findValue(root, [first, ...rest]);
  return parent?.type === "object"
    ? addProperty(text, parent, key, value)
    : replaceValue(text, [first, ...rest], { [key]: value });
}

/**
 * Deletes one property, and then each object above it that has nothing left. An
 * object stays when a comment is in it or behind it on its line.
 */
export function removeValue(text: string, path: KeyPath): string {
  let result = removeProperty(text, path);
  if (result === text) return text;
  for (let length = path.length - 1; length > 0; length -= 1) {
    const above = path.slice(0, length);
    const parent = findValue(parseRoot(result), above);
    if (!parent || !/^\{\s*\}$/.test(sourceOf(result, parent))) break;
    // An object above it with the same key would count in its place.
    if (countKeys(parent) > 1) break;
    const without = removeProperty(result, above);
    if (losesComment(result, without)) break;
    result = without;
  }
  return result;
}

/**
 * Deletes a key of the file for which no value says the same. A comment behind
 * it on its line stays.
 */
export const removeKey = (text: string, key: string): string =>
  removeProperty(text, [key], removeBeforeComment);

/** Deletes every property with this key, because the last one hides the others. */
function removeProperty(
  text: string,
  path: readonly string[],
  remove = removeChild,
): string {
  const property = findValue(parseRoot(text), path)?.parent;
  const siblings = property?.parent?.children;
  if (!property || !siblings) return text;
  const next = remove(text, siblings, siblings.indexOf(property));
  return removeProperty(next, path, remove);
}

/** How many properties of the object around `value` have its key. */
function countKeys({ parent: property }: JsonNode): number {
  const siblings = property?.parent?.children ?? [];
  return siblings.filter((one) => keyOf(one) === keyOf(property)).length;
}

/** Deletes the items of an array that `isKept` refuses, and no comment. */
export function filterItems(
  text: string,
  path: KeyPath,
  isKept: (value: unknown) => boolean,
): string {
  const items = findValue(parseRoot(text), path)?.children ?? [];
  const index = items.findIndex((item) => !isKept(getNodeValue(item)));
  return index < 0
    ? text
    : filterItems(removeBeforeComment(text, items, index), path, isKept);
}

/** As `removeChild`, but a comment in the child or behind it on its line stays. */
export function removeBeforeComment(
  text: string,
  children: readonly JsonNode[],
  index: number,
): string {
  const removed = removeChild(text, children, index);
  if (!losesComment(text, removed)) return removed;
  const { offset, length, parent } = children[index]!;
  const previous = children[index - 1];
  const end = offset + length;
  const comma =
    readGap(text, end).comma ??
    readGap(
      text,
      previous ? previous.offset + previous.length : parent!.offset + 1,
      offset,
    ).comma;
  const edits: Edit[] = [];
  if (comma) edits.push({ offset: comma.offset, length: 1, content: "" });
  // The comment starts where the child was.
  const from = comma?.offset === end ? end + 1 : end;
  const spaces = /^[ \t]*/.exec(text.slice(from))![0].length;
  edits.push({ offset: from, length: spaces, content: "" });
  // The line break ends a `//` comment.
  const inside = commentsIn(text.slice(offset, end))
    .map((comment) => comment + (comment.startsWith("//") ? "\n" : " "))
    .join("");
  const endsLine = /^\r?(\n|$)/.test(text.slice(from + spaces));
  edits.push({ offset, length, content: endsLine ? inside.trimEnd() : inside });
  return applyEdits(text, edits);
}

/** True when an edit took a comment with it. */
export const losesComment = (before: string, after: string): boolean =>
  countComments(after) < countComments(before);

/** True when the value at `path` has a comment in it. */
export function hasCommentAt(text: string, path: KeyPath): boolean {
  const node = findValue(parseRoot(text), path);
  return node !== undefined && hasComment(sourceOf(text, node));
}

/** Adds a value at the end of an array. The array must exist. */
export function addItem(text: string, path: KeyPath, value: unknown): string {
  const list = findValue(parseRoot(text), path);
  if (list?.type !== "array") throw new Error("There is no such array.");
  return addChild(text, list, () => printInline(value));
}

const addProperty = (
  text: string,
  object: JsonNode,
  key: string,
  value: unknown,
): string =>
  addChild(
    text,
    object,
    (layout) =>
      `${JSON.stringify(key)}: ${layout ? printLines(value, layout) : printInline(value)}`,
  );

/** `lineBreak` includes the indentation of the line that a value starts on. */
interface Layout {
  lineBreak: string;
  step: string;
}

/**
 * Puts a child behind the last one, in the layout of that one. A comment behind
 * the last one stays with it. `print` gets no layout for a list on one line.
 */
function addChild(
  text: string,
  parent: JsonNode,
  print: (layout: Layout | null) => string,
): string {
  const newLine = text.includes("\r\n") ? "\r\n" : "\n";
  const outer = indentAt(text, parent.offset);
  const last = parent.children?.at(-1);
  if (!last) {
    // The comments in it stay above the new child.
    const source = sourceOf(text, parent);
    const step = outer.includes("\t") ? "\t" : STEP;
    const lineBreak = newLine + outer + step;
    return splice(
      text,
      parent,
      `${source.slice(0, -1).trimEnd()}${lineBreak}${print({ lineBreak, step })}${newLine}${outer}${source.slice(-1)}`,
    );
  }
  const from = last.offset + last.length;
  const { end, hasComma, hasLineComment } = readLineEnd(text, from);
  const isOnOwnLine = /\n[ \t]*$/.test(text.slice(0, last.offset));
  const indent = indentAt(text, last.offset);
  const lineBreak = newLine + indent;
  const child =
    isOnOwnLine || hasLineComment
      ? `${lineBreak}${print({ lineBreak, step: stepBetween(outer, indent) })}`
      : ` ${print(null)}`;
  return [
    text.slice(0, from),
    hasComma ? "" : ",",
    text.slice(from, end),
    child,
    hasComma ? "," : "",
    text.slice(end),
  ].join("");
}

/** What follows a value on its line and belongs to it. */
function readLineEnd(
  text: string,
  start: number,
): { end: number; hasComma: boolean; hasLineComment: boolean } {
  const scanner = createScanner(text, false);
  scanner.setPosition(start);
  let end = start;
  let hasComma = false;
  for (;;) {
    scanner.scan();
    const from = scanner.getTokenOffset();
    const to = from + scanner.getTokenLength();
    const token = text.slice(from, to);
    if (token.startsWith("//"))
      return { end: to, hasComma, hasLineComment: true };
    if (token === "," || token.startsWith("/*")) {
      end = to;
      hasComma ||= token === ",";
    } else if (!/^[ \t]+$/.test(token))
      return { end, hasComma, hasLineComment: false };
  }
}

/**
 * An edit can make a line longer than Prettier allows. The outermost object on
 * `path` that is on this line then gets more lines. Prettier keeps an object
 * that already has some.
 */
function breakLongLine(text: string, path: KeyPath): string {
  const root = parseRoot(text);
  for (const [index] of path.entries()) {
    const node = findValue(root, path.slice(0, index + 1));
    if (node?.type !== "object") return text;
    const source = sourceOf(text, node);
    if (source.includes("\n")) continue;
    const start = text.lastIndexOf("\n", node.offset) + 1;
    const line = text.slice(start).split(/\r?\n/, 1)[0] ?? "";
    if (line.length <= PRINT_WIDTH || hasComment(source)) return text;
    const indent = indentAt(text, node.offset);
    const lineBreak = text.includes("\r\n") ? "\r\n" : "\n";
    return splice(
      text,
      node,
      printFitting(getNodeValue(node), {
        used: node.offset - start,
        lineBreak: lineBreak + indent,
        step: indent.includes("\t") ? "\t" : STEP,
      }),
    );
  }
  return text;
}

/** Prints each object with one line for each key. */
function printLines(value: unknown, { lineBreak, step }: Layout): string {
  if (!isRecord(value)) return printInline(value);
  const inner = lineBreak + step;
  const entries = Object.entries(value).map(
    ([key, entry]) =>
      `${inner}${JSON.stringify(key)}: ${printLines(entry, { lineBreak: inner, step })}`,
  );
  return `{${entries.join(",")}${lineBreak}}`;
}

/** Prints an object on one line where it fits. `used` is what is before it. */
function printFitting(
  value: unknown,
  { used, lineBreak, step }: Layout & { used: number },
): string {
  const inline = printInline(value);
  // One column is for the comma after it.
  if (!isRecord(value) || used + inline.length < PRINT_WIDTH) return inline;
  const inner = lineBreak + step;
  const indent = inner.replace(/^\r?\n/, "").length;
  const entries = Object.entries(value).map(([key, entry]) => {
    const name = `${JSON.stringify(key)}: `;
    return `${inner}${name}${printFitting(entry, { used: indent + name.length, lineBreak: inner, step })}`;
  });
  return `{${entries.join(",")}${lineBreak}}`;
}

function printInline(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(printInline).join(", ")}]`;
  if (!isRecord(value)) return JSON.stringify(value);
  const entries = Object.entries(value).map(
    ([key, entry]) => `${JSON.stringify(key)}: ${printInline(entry)}`,
  );
  return entries.length === 0 ? "{}" : `{ ${entries.join(", ")} }`;
}

function parseRoot(text: string): JsonNode {
  const root = parseTree(text, [], { allowTrailingComma: true });
  if (root?.type !== "object") throw new Error("The file is no JSON object.");
  return root;
}

const keyOf = (property: JsonNode | undefined): unknown =>
  property?.children?.[0]?.value;

/**
 * The value at `path`. The last of two properties with one key counts, as in
 * `JSON.parse`. `findNodeAtLocation` from jsonc-parser takes the first.
 */
export function findValue(
  root: JsonNode,
  path: readonly string[],
): JsonNode | undefined {
  let node: JsonNode | undefined = root;
  for (const key of path) {
    if (node?.type !== "object") return undefined;
    node = node.children?.findLast((one) => keyOf(one) === key)?.children?.[1];
  }
  return node;
}

const sourceOf = (text: string, { offset, length }: JsonNode): string =>
  text.slice(offset, offset + length);

const splice = (
  text: string,
  { offset, length }: JsonNode,
  content: string,
): string => text.slice(0, offset) + content + text.slice(offset + length);

function indentAt(text: string, offset: number): string {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*/.exec(text.slice(start))?.[0] ?? "";
}

const stepBetween = (outer: string, inner: string): string =>
  inner.length > outer.length && inner.startsWith(outer)
    ? inner.slice(outer.length)
    : STEP;

const hasComment = (source: string): boolean => countComments(source) > 0;

const countComments = (source: string): number => commentsIn(source).length;

/** The source can be a part of a file, such as one property. */
function commentsIn(source: string): string[] {
  const scanner = createScanner(source, false);
  const comments: string[] = [];
  for (;;) {
    scanner.scan();
    const offset = scanner.getTokenOffset();
    const token = source.slice(offset, offset + scanner.getTokenLength());
    if (token === "") return comments;
    if (/^\/[/*]/.test(token)) comments.push(token);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
