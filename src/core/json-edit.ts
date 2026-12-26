/** Edits JSON files that people also edit, so comments and layout stay. */
import {
  applyEdits,
  createScanner,
  type Edit,
  type Node as JsonNode,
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
