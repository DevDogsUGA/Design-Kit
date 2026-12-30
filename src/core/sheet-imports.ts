/**
 * Finds the files that a Sass or a Less file loads. This is no parser of either
 * language. It knows comments, texts, `url()` and code inside a text, because an
 * import can stand in or behind each of them. The test `sheet-compilers.test.ts`
 * compares the result with the files that the real compilers load.
 */
import type { ModuleSpecifier } from "./stories";

/** `.sass` has no braces and no semicolons, so a line ends a statement. */
export type SheetSyntax = "scss" | "sass" | "less";

/** `@import "x"`, `url("x")`, and `url(x)`. A path with an escape is left out. */
const CSS_PATH =
  /(@(?:import|reference|config|plugin|source)\s+(?:url\(\s*)?|\burl\(\s*)(?:(["'])([^"'\n]+)\2|([^\s"'()\\;]+)(?=\s*\)))/g;

/** Finds `@import`, `@reference`, `@config`, `@plugin`, `@source` and `url()` in CSS. */
export function cssSpecifiers(
  content: string,
  pattern = CSS_PATH,
): ModuleSpecifier[] {
  return [...content.matchAll(pattern)].flatMap((match) => {
    const [, before = "", quote = "", quoted, plain] = match;
    const text = quoted ?? plain ?? "";
    // An address or a data URL is no file. `#x` can be an element of the page,
    // or an import through package.json.
    if (/^(\/\/|[a-z][a-z\d+.-]*:)/i.test(text)) return [];
    const start = match.index + before.length + quote.length;
    const end = start + text.length;
    const specifier: ModuleSpecifier = { text, start, end };
    if (/^@source/i.test(before)) specifier.isSearched = true;
    if (/^url\(/i.test(before)) specifier.rule = "asset";
    return [specifier];
  });
}

/** Also `@IMPORT "x"` and `@import"x"`, which `CSS_PATH` leaves out. */
const ANY_CSS_PATH = new RegExp(CSS_PATH.source.replace("\\s+", "\\s*"), "gi");

/**
 * The same for a `<style>` block, also with a comment before the path. An approval
 * from 0.5.0 has the hash of a `.css` file without those paths, so `cssSpecifiers`
 * leaves them out. A comment sign can be part of a path, so both texts count, and
 * a path can be in the result twice.
 */
export function componentCssSpecifiers(content: string): ModuleSpecifier[] {
  const plain = withoutComments(content);
  return [content, ...(plain === content ? [] : [plain])].flatMap((text) =>
    cssSpecifiers(text, ANY_CSS_PATH),
  );
}

/** Puts spaces in the place of each comment, so every position stays. */
function withoutComments(css: string): string {
  const parts: string[] = [];
  let from = 0;
  for (;;) {
    const start = css.indexOf("/*", from);
    const end = start === -1 ? -1 : css.indexOf("*/", start + 2);
    if (end === -1) return parts.join("") + css.slice(from);
    parts.push(css.slice(from, start), " ".repeat(end + 2 - start));
    from = end + 2;
  }
}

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
  /** Only for `url()`. In quotes, a space or a bracket belongs to the path. */
  isQuoted?: boolean;
}

const WORD = /(?:(?!\/[/*]|(?<![\w-])url\(|[#@]\{)[^\s"';,{}()])+/iy;
const URL_START = /(?<![\w-])url\(\s*/iy;
/** An address, a data URL, or a module of Sass such as "sass:math". */
const ADDRESS = /^(\/\/|[a-z][a-z\d+.-]*:)/i;
const CODE_IN_PATH = /[#@]\{/;
/** In Sass, `_` and `-` are the same in the name of a mixin. */
const LOAD_CSS = /^\+?(?:([^.]+)\.)?load[-_]css$/;
/** These take the path of an image as a text. Less puts the image into the CSS. */
const IMAGE_SET = /^(?:-webkit-)?image-set$/i;
const LESS_IMAGE = /^(?:data-uri|image-(?:size|width|height))$/i;
const MAY_LOAD =
  /@(?:use|forward|import)|load[-_]css|url\(|image-(?:set|size|width|height)|data-uri/i;

export function sheetImports(
  text: string,
  syntax: SheetSyntax,
): ModuleSpecifier[] {
  // Most files import nothing.
  if (!MAY_LOAD.test(text)) return [];
  const tokens = readTokens(text, syntax);
  const found: ModuleSpecifier[] = [];
  /** Each `url()` of an `@import`. Any other one is an image or a font. */
  const imported = new Set<Token>();

  function add(
    { content, start, end }: Pick<Token, "content" | "start" | "end">,
    rule: NonNullable<ModuleSpecifier["rule"]>,
    more: Pick<ModuleSpecifier, "isUnclear" | "isOptional"> = {},
  ) {
    // Node's own way to name a package in Sass.
    const skipped = /^pkg:/.exec(content)?.[0].length ?? 0;
    const path = content.slice(skipped);
    if (path === "" || ADDRESS.test(path)) return;
    const isUnclear = more.isUnclear ?? CODE_IN_PATH.test(path);
    found.push({
      ...{ text: isUnclear ? path : decodePath(path), rule },
      ...{ start: start + skipped, end },
      ...(isUnclear && { isUnclear }),
      ...(more.isOptional && { isOptional: true }),
    });
  }

  /** As in CSS, an image that is gone or that only code can name blocks nobody. */
  function addAsset(token: Token, offset = 0) {
    const { content, start, end } = token;
    if (CODE_IN_PATH.test(content) || isExpression(token, syntax)) return;
    const place = { start: start + offset, end: end + offset };
    add({ content, ...place }, "asset", { isOptional: true });
  }

  /** `~"url(a.png)"` is an image too, and Vite looks into every text for one. */
  function addAssetsIn({ content, start }: Token) {
    if (!/url\(/i.test(content)) return;
    for (const token of readTokens(content, syntax))
      if (token.kind === "url") addAsset(token, start);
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
      // Without braces, the path can be on the next line. In Less, `~"a"` is the
      // text without a change.
      if (isNext && (isMark(token, "\n") || token.content === "~")) continue;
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
        add(token, "import", {
          isOptional: isOptional || undefined,
          isUnclear: isExpression(token, syntax) || undefined,
        });
        if (syntax === "less") return;
      }
    }
  }

  /** The arguments of a call. `start` is the place behind its first bracket. */
  function readArguments(start: number): Token[][] {
    const all: Token[][] = [[]];
    let depth = 0;
    for (let at = start; at < tokens.length; at += 1) {
      const token = tokens[at]!;
      if (depth === 0 && isMark(token, ")")) break;
      if (depth === 0 && isMark(token, ",")) {
        all.push([]);
        continue;
      }
      if (isMark(token, "(")) depth += 1;
      else if (isMark(token, ")")) depth -= 1;
      all.at(-1)!.push(token);
    }
    return all;
  }

  /** The first argument, or the one with the name `$url`. */
  function readLoadCss(start: number, isSure: boolean) {
    const all = readArguments(start);
    const named = all.find(([name]) => /^\$url:?$/.test(name?.content ?? ""));
    const argument = named ?? all[0] ?? [];
    const names = named ? (named[1]?.content === ":" ? 2 : 1) : 0;
    const [token, ...others] = argument.slice(names);
    if (!token) return;
    const isText = others.length === 0 && token.kind === "text";
    if (!isSure) {
      if (isText && !CODE_IN_PATH.test(token.content))
        add(token, "guess", { isOptional: true });
      return;
    }
    if (isText) return add(token, "use");
    const [from, to] = [token.from, (others.at(-1) ?? token).to];
    add({ content: text.slice(from, to), start: from, end: to }, "use", {
      isUnclear: true,
    });
  }

  /** The names that `sass:meta` has in this file, and "*" for none. */
  const metaNames = new Set<string>();
  let hasOwnLoadCss = false;
  for (const [index, { kind, content }] of tokens.entries()) {
    if (kind !== "word") continue;
    const [first, second, third] = tokens.slice(index + 1, index + 4);
    if (content === "@use" && first?.content === "sass:meta")
      metaNames.add(second?.content === "as" ? (third?.content ?? "") : "meta");
    const name = content === "@mixin" ? `=${first?.content}` : content;
    hasOwnLoadCss ||= /^=load[-_]css$/.test(name);
  }

  /**
   * Who has the mixin `load-css`. A module can pass on the one of `sass:meta`, so
   * for a name from elsewhere the argument may be a path, and may be anything.
   */
  function readMixin(content: string, start: number) {
    const [isLoad, module = "*"] = LOAD_CSS.exec(content) ?? [];
    if (!isLoad) return;
    const isMeta = metaNames.has(module);
    // Sass takes the mixin of the file before the one of a module.
    const isOwn = module === "*" && hasOwnLoadCss;
    if (isMeta || !isOwn) readLoadCss(start, isMeta && !isOwn);
  }

  for (const [index, token] of tokens.entries()) {
    const { kind, content } = token;
    if (kind === "url" && !imported.has(token)) addAsset(token);
    if (kind === "text") addAssetsIn(token);
    if (kind !== "word") continue;
    const next = tokens[index + 1];
    const isCall = isMark(next, "(");
    if (content === "@import") readImport(index + 1);
    if (isCall && IMAGE_SET.test(content))
      for (const token of readArguments(index + 2).flatMap(withoutCalls))
        if (token.kind === "text") addAsset(token);
    if (syntax === "less") {
      // The first text can be the type of the image.
      const last = isCall && LESS_IMAGE.test(content);
      const path = last ? readArguments(index + 2).at(-1)?.[0] : undefined;
      if (path?.kind === "text") addAsset(path);
      continue;
    }
    if (/^@(use|forward)$/.test(content)) {
      const path = tokens.slice(index + 1).find((one) => !isMark(one, "\n"));
      if (path?.kind === "text") add(path, "use");
    }
    const isIncluded =
      content.startsWith("+") || tokens[index - 1]?.content === "@include";
    if (isCall && isIncluded) readMixin(content, index + 2);
  }
  return found;
}

/** The texts of `type("image/png")` in an `image-set()` are no paths. */
function withoutCalls(argument: readonly Token[]): Token[] {
  const end = argument.findIndex(
    ({ kind, content }) => kind === "mark" && content === "(",
  );
  return argument.slice(0, end === -1 ? undefined : end);
}

/** `url($base)`, `url(@base)` or `url($base + "/a.css")`. */
function isExpression(
  { kind, content, isQuoted }: Token,
  syntax: SheetSyntax,
): boolean {
  if (kind !== "url" || isQuoted) return false;
  const plain = content.replace(/\\./gs, "");
  // Less leaves a path with spaces as it is, and Vite loads the file.
  return syntax === "less"
    ? /^@[\w-]+$|["']/.test(plain)
    : /[$"'\s]/.test(plain);
}

/**
 * The name of the file, as Sass and Vite read it. `\ ` is a space, `\28` is a
 * bracket, and `%20` is a space.
 */
function decodePath(path: string): string {
  const name = path.replace(
    /\\(?:([\da-f]{1,6})\s?|(\r?\n)|(.))/gi,
    (_, code: string | undefined, line: string | undefined, sign: string) => {
      if (code === undefined) return line === undefined ? sign : "";
      const point = Number.parseInt(code, 16);
      return point > 0x10ffff ? "\ufffd" : String.fromCodePoint(point);
    },
  );
  try {
    return decodeURI(name);
  } catch {
    // The percent sign is a part of the name, as in "100%.svg".
    return name;
  }
}

/** Leaves out comments and spaces. */
function readTokens(text: string, syntax: SheetSyntax): Token[] {
  const tokens: Token[] = [];
  const opening = syntax === "less" ? "@{" : "#{";
  const push = (
    kind: Token["kind"],
    [start, end]: readonly [number, number],
    [from, to]: readonly [number, number] = [start, end],
    isQuoted = false,
  ) =>
    tokens.push({
      ...{ kind, content: text.slice(start, end), start, end, from, to },
      ...(isQuoted && { isQuoted }),
    });

  function readUrl(from: number, start: number): number {
    const end = endOfUrl(text, start, opening);
    const last = start + text.slice(start, end).trimEnd().length - 1;
    // In Less, `~"a"` is the text without a change.
    const quote = start + (syntax === "less" && text[start] === "~" ? 1 : 0);
    const isQuoted =
      /["']/.test(text[quote] ?? "") &&
      quote < last &&
      endOfText(text, quote, opening) === last;
    const path: readonly [number, number] = isQuoted
      ? [quote + 1, last]
      : [start, last + 1];
    push("url", path, [from, end + 1], isQuoted);
    return end + 1;
  }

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
      at = readUrl(at, at + matchAt(URL_START, text, at)!.length);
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
