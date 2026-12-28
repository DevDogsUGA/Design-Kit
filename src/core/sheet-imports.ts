/**
 * Finds the files that a Sass or a Less file loads. This is no parser of either
 * language. It knows comments, texts, `url()` and code inside a text, because an
 * import can stand in or behind each of them.
 */
import type { ModuleSpecifier } from "./stories";

/** `.sass` has no braces and no semicolons, so a line ends a statement. */
export type SheetSyntax = "scss" | "sass" | "less";

/**
 * `start` and `end` are the content, without quotes or `url()`. `from` and `to`
 * are everything.
 */
interface Token {
  kind: "text" | "url" | "word" | "mark";
  content: string;
  start: number;
  end: number;
  from: number;
  to: number;
}

const WORD = /(?:(?!\/[/*]|url\(|[#@]\{)[^\s"';,{}()])+/iy;
const URL_START = /url\(\s*/iy;
/** An address, a data URL, or a module of Sass such as "sass:math". */
const ADDRESS = /^(\/\/|[a-z][a-z\d+.-]*:)/i;
/** With code or an escape in it. */
const NO_PLAIN_PATH = /[#@]\{|\\/;
const LOAD_CSS = /^(\+?)(?:[^.]+\.)?load-css$/;

export function sheetImports(
  text: string,
  syntax: SheetSyntax,
): ModuleSpecifier[] {
  // Most files import nothing.
  if (!/@(?:use|forward|import)|load-css|url\(/i.test(text)) return [];
  const tokens = readTokens(text, syntax);
  const found: ModuleSpecifier[] = [];
  /** Each `url()` of an `@import`. Any other one is an image or a font. */
  const imported = new Set<Token>();

  function add(
    { content, start, end }: Pick<Token, "content" | "start" | "end">,
    more: Pick<ModuleSpecifier, "isUnclear" | "isOptional"> = {},
  ) {
    // Node's own way to name a package in Sass.
    const skipped = /^pkg:/.exec(content)?.[0].length ?? 0;
    const path = content.slice(skipped);
    if (path === "" || ADDRESS.test(path)) return;
    const isUnclear = more.isUnclear ?? NO_PLAIN_PATH.test(path);
    found.push({
      ...{ text: path, start: start + skipped, end },
      ...(isUnclear && { isUnclear }),
      ...(more.isOptional && { isOptional: true }),
    });
  }

  const isMark = (token: Token | undefined, ...marks: string[]) =>
    token?.kind === "mark" && marks.includes(token.content);

  /** `@import "a", url(b) screen`. Less has options, and only one path. */
  function readImport(start: number) {
    let at = start;
    let isOptional = false;
    if (syntax === "less" && isMark(tokens[at], "(")) {
      for (; at < tokens.length && !isMark(tokens[at], ")"); at += 1)
        isOptional ||= tokens[at]!.content === "optional";
      at += 1;
    }
    let depth = 0;
    let isNext = true;
    let hasMedia = false;
    for (; at < tokens.length; at += 1) {
      const token = tokens[at]!;
      if (isMark(token, ";", "{", "}", "\n")) return;
      if (isMark(token, "(")) depth += 1;
      else if (isMark(token, ")")) depth -= 1;
      else if (depth > 0) continue;
      else if (isMark(token, ",")) isNext = true;
      else {
        // A comma can also stand between two kinds of media.
        const isPath =
          isNext && (token.kind !== "word" || (syntax === "sass" && !hasMedia));
        isNext = false;
        if (!isPath) {
          hasMedia = true;
          continue;
        }
        imported.add(token);
        add(token, {
          isOptional: isOptional || undefined,
          isUnclear: (token.kind === "url" && isExpression(token)) || undefined,
        });
        if (syntax === "less") return;
      }
    }
  }

  /** The first argument, or the one with the name `$url`. */
  function readLoadCss(start: number) {
    let depth = 0;
    let end = start;
    let first = start;
    const commas: number[] = [];
    for (; end < tokens.length; end += 1) {
      const token = tokens[end]!;
      if (depth === 0 && isMark(token, ")")) break;
      if (isMark(token, "(")) depth += 1;
      else if (isMark(token, ")")) depth -= 1;
      else if (depth === 0 && isMark(token, ",")) commas.push(end);
      else if (depth === 0 && token.content === "$url:") first = end + 1;
    }
    const last = commas.find((comma) => comma > first) ?? end;
    const [token] = tokens.slice(first, last);
    const final = tokens[last - 1];
    if (!token || !final) return;
    if (token === final && token.kind === "text") return add(token);
    const [from, to] = [token.from, final.to];
    add(
      { content: text.slice(from, to), start: from, end: to },
      { isUnclear: true },
    );
  }

  for (const [index, token] of tokens.entries()) {
    const { kind, content } = token;
    // As in CSS, an image that is gone or that only Sass can name blocks nobody.
    const isAsset =
      kind === "url" &&
      !imported.has(token) &&
      !isExpression(token) &&
      !NO_PLAIN_PATH.test(content);
    if (isAsset) add(token, { isOptional: true });
    if (kind !== "word") continue;
    const next = tokens[index + 1];
    if (content === "@import") readImport(index + 1);
    if (syntax === "less") continue;
    if (/^@(use|forward)$/.test(content) && next?.kind === "text") add(next);
    const [isLoad, plus] = LOAD_CSS.exec(content) ?? [];
    const isIncluded =
      plus === "+" || tokens[index - 1]?.content === "@include";
    if (isLoad && isIncluded && isMark(next, "(")) readLoadCss(index + 2);
  }
  return found;
}

/** `url($base)`, `url(@base)` or `url($base + "/a.css")`. */
const isExpression = ({ content }: Token): boolean =>
  /^\$|^@[\w-]+$|["'\s]/.test(content);

/** Leaves out comments and spaces. */
function readTokens(text: string, syntax: SheetSyntax): Token[] {
  const tokens: Token[] = [];
  const opening = syntax === "less" ? "@{" : "#{";
  const push = (
    kind: Token["kind"],
    [start, end]: readonly [number, number],
    [from, to]: readonly [number, number] = [start, end],
  ) =>
    tokens.push({
      ...{ kind, content: text.slice(start, end), start, end, from, to },
    });

  let at = 0;
  while (at < text.length) {
    const character = text[at]!;
    if (text.startsWith("//", at) || text.startsWith("/*", at)) {
      at = endOfComment(text, at, syntax === "sass");
    } else if (character === "\n") {
      if (syntax === "sass") push("mark", [at, at + 1]);
      at += 1;
    } else if (/\s/.test(character)) {
      at += 1;
    } else if (character === '"' || character === "'") {
      const end = endOfText(text, at, opening);
      push("text", [at + 1, end], [at, end + 1]);
      at = end + 1;
    } else if (matchAt(URL_START, text, at) !== null) {
      const start = at + matchAt(URL_START, text, at)!.length;
      const end = endOfUrl(text, start, opening);
      const raw = text.slice(start, end).trimEnd();
      const isQuoted = /^(["'])[^"']*\1$/.test(raw);
      const range = [start, start + raw.length] as const;
      push("url", isQuoted ? [range[0] + 1, range[1] - 1] : range, [
        at,
        end + 1,
      ]);
      at = end + 1;
    } else {
      const isCode = text.startsWith(opening, at);
      const word = isCode ? null : matchAt(WORD, text, at);
      const end = isCode
        ? endOfCode(text, at + opening.length, opening)
        : at + (word?.length ?? 1);
      const last = tokens.at(-1);
      if (!isCode && word === null) push("mark", [at, end]);
      else if (last?.kind === "word" && last.end === at) {
        // `themes/#{$name}` is one word.
        tokens.pop();
        push("word", [last.start, end]);
      } else push("word", [at, end]);
      at = end;
    }
  }
  return tokens;
}

function matchAt(pattern: RegExp, text: string, at: number): string | null {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? null;
}

/**
 * Without braces, a comment that starts a line goes on for as long as the next
 * lines are indented further, also without an end mark.
 */
function endOfComment(text: string, at: number, isIndented: boolean): number {
  const lineEnd = indexOrEnd(text, "\n", at);
  const lineStart = text.lastIndexOf("\n", at - 1) + 1;
  if (isIndented && text.slice(lineStart, at).trim() === "") {
    let end = lineEnd;
    while (end < text.length) {
      const next = indexOrEnd(text, "\n", end + 1);
      const line = text.slice(end + 1, next);
      const indent = line.length - line.trimStart().length;
      if (line.trim() !== "" && indent <= at - lineStart) break;
      end = next;
    }
    return end;
  }
  if (text.startsWith("//", at)) return lineEnd;
  return indexOrEnd(text, "*/", at + 2) + 2;
}

/**
 * The place of the quote that ends a text. As in CSS, a text without one ends
 * with its line.
 */
function endOfText(text: string, start: number, opening: string): number {
  let at = start + 1;
  while (at < text.length) {
    if (text[at] === text[start] || text[at] === "\n") return at;
    if (text[at] === "\\") at += text.startsWith("\r\n", at + 1) ? 3 : 2;
    else if (text.startsWith(opening, at))
      at = endOfCode(text, at + opening.length, opening);
    else at += 1;
  }
  return text.length;
}

/** The place behind the brace that ends `#{...}` or `@{...}`. */
function endOfCode(text: string, start: number, opening: string): number {
  let depth = 1;
  let at = start;
  while (at < text.length && depth > 0) {
    if (text[at] === '"' || text[at] === "'") at = endOfText(text, at, opening);
    else if (text[at] === "{") depth += 1;
    else if (text[at] === "}") depth -= 1;
    at += 1;
  }
  return at;
}

/** The place of the bracket that ends `url(`. */
function endOfUrl(text: string, start: number, opening: string): number {
  let at = start;
  while (at < text.length && text[at] !== ")") {
    if (text[at] === '"' || text[at] === "'")
      at = endOfText(text, at, opening) + 1;
    else if (text[at] === "\\") at += 2;
    else if (text.startsWith(opening, at))
      at = endOfCode(text, at + opening.length, opening);
    else at += 1;
  }
  return Math.min(at, text.length);
}

function indexOrEnd(text: string, part: string, from: number): number {
  const index = text.indexOf(part, from);
  return index === -1 ? text.length : index;
}
