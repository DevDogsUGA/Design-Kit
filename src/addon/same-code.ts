/**
 * Says whether two texts of a file differ only in comments and in spacing that
 * means nothing. The builder can then give the same answer for both. It is false
 * whenever this is not clear.
 */

const STRICT_SHEET = /^\.css$/i;
const SHEET = /^\.(?:css|scss|less)$/i;
const DATA = /^\.jsonc?$/i;
const SCRIPT = /^\.[cm]?[jt]sx?$/i;

export function isSameCode(
  before: string,
  after: string,
  extension: string,
): boolean {
  const left = codeOf(before, extension);
  return left !== null && left === codeOf(after, extension);
}

/** Null when only a parser could read the text. */
function codeOf(text: string, extension: string): string | null {
  const isScript = SCRIPT.test(extension);
  const isSheet = SHEET.test(extension);
  if (!isScript && !isSheet && !DATA.test(extension)) return null;
  const hasLineComments = !STRICT_SHEET.test(extension);
  let code = "";
  for (let at = 0; at < text.length;) {
    const char = text[at] ?? "";
    const pair = text.slice(at, at + 2);
    if (char === '"' || char === "'") {
      const end = endOfString(text, at);
      if (end === null) return null;
      code += text.slice(at, end);
      at = end;
    } else if (isSheet && /^url\($/i.test(text.slice(at, at + 4))) {
      const end = text.indexOf(")", at);
      if (end === -1) return null;
      code += text.slice(at, end);
      at = end;
    } else if (pair === "/*") {
      const end = text.indexOf("*/", at + 2);
      if (end === -1) return null;
      // A line can end inside it, which counts in a script.
      code += text.slice(at, end).includes("\n") ? "\n" : " ";
      at = end + 2;
    } else if (hasLineComments && pair === "//") {
      const end = text.indexOf("\n", at);
      at = end === -1 ? text.length : end;
    } else if (isScript && (char === "/" || char === "`")) {
      // A regular expression, JSX or a template can contain what looks like a
      // comment or a string.
      return null;
    } else {
      code += char;
      at += 1;
    }
  }
  return squeeze(code, isScript);
}

/** Null when the line ends first. */
function endOfString(text: string, start: number): number | null {
  for (let at = start + 1; at < text.length; at += 1) {
    if (text[at] === "\\") at += 1;
    else if (text[at] === "\n") return null;
    else if (text[at] === text[start]) return at + 1;
  }
  return null;
}

/** Makes one space of several, and leaves the strings as they are. */
function squeeze(code: string, isScript: boolean): string {
  return code
    .split(/("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')/)
    .map((part, index) => {
      if (index % 2 === 1) return part;
      const spaced = part.replace(/\s+/g, (space) =>
        isScript && space.includes("\n") ? "\n" : " ",
      );
      return isScript ? spaced : spaced.replace(/ ?([{};,]) ?/g, "$1");
    })
    .join("")
    .trim();
}
