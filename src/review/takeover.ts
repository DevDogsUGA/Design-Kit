/** Says which files can answer the same import. It reads no files. */

/** Vite's own list. An app can set another one in `resolve.extensions`. */
const VITE_EXTENSIONS = [
  ...[".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"],
];
const SHEET_EXTENSIONS = [
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".pcss",
  ".postcss",
  ".styl",
  ".stylus",
];

export interface TakeOverOptions {
  /** Pairs of folders that hold drafts and their approved files, never rivals. */
  separateFolders?: readonly (readonly [string, string])[];
  /** True on Windows, where file paths ignore case. */
  ignoreCase?: boolean;
}

/** The longest one first, because `.web.js` also ends with `.js`. */
export const listExtensions = (own?: readonly string[]): readonly string[] =>
  [...new Set([...VITE_EXTENSIONS, ...(own ?? [])])].sort(
    (a, b) => b.length - a.length,
  );

type ImportTarget =
  | { group: "script"; parts: string[]; isPackage: boolean }
  | { group: "sheet"; parts: string[] };

/**
 * The path that an import without an extension names, in its parts. Null for a
 * file that such an import never leads to.
 */
function importTargetOf(
  file: string,
  extensions: readonly string[],
): ImportTarget | null {
  const parts = file.split("/").filter((part) => part !== "");
  const name = parts.pop() ?? "";
  // It can name another file of its folder.
  if (name === "package.json")
    return { group: "script", parts, isPackage: true };
  const scriptExt = extensions.find((one) => name.endsWith(one));
  if (scriptExt !== undefined) {
    if (/\.(?:stories|test|spec|d)\./.test(name)) return null;
    const [stem = ""] = name.slice(0, -scriptExt.length).split(".");
    if (stem === "") return null;
    return {
      group: "script",
      parts: stem === "index" ? parts : [...parts, stem],
      isPackage: false,
    };
  }
  const sheetExt = SHEET_EXTENSIONS.find((one) => name.endsWith(one));
  if (sheetExt !== undefined) {
    const rawStem = name.slice(0, -sheetExt.length);
    if (rawStem === "" || rawStem.startsWith(".")) return null;
    // Sass partials omit the leading underscore when imported.
    const stem = rawStem.startsWith("_") ? rawStem.slice(1) : rawStem;
    if (stem === "") return null;
    return {
      group: "sheet",
      parts: stem === "index" ? parts : [...parts, stem],
    };
  }
  return null;
}

function normalizeFolder(folder: string): string {
  return folder.replace(/^\.\/+/, "").replace(/\/+$/, "");
}

function isUnder(file: string, folder: string): boolean {
  const clean = normalizeFolder(folder);
  return clean !== "" && (file === clean || file.startsWith(`${clean}/`));
}

/** Which folder of a pair owns `path`, picking the more specific one when nested. */
function sideOf(path: string, a: string, b: string): "a" | "b" | null {
  const cleanA = normalizeFolder(a);
  const cleanB = normalizeFolder(b);
  const inA = isUnder(path, cleanA);
  const inB = isUnder(path, cleanB);
  if (inA && inB) return cleanA.length >= cleanB.length ? "a" : "b";
  if (inA) return "a";
  if (inB) return "b";
  return null;
}

function areSeparated(
  file: string,
  other: string,
  pairs: readonly (readonly [string, string])[],
): boolean {
  return pairs.some(([a, b]) => {
    const sideFile = sideOf(file, a, b);
    const sideOther = sideOf(other, a, b);
    return sideFile !== null && sideOther !== null && sideFile !== sideOther;
  });
}

/**
 * True when a new or a deleted `file` can change where an import of `other`
 * leads. Both paths start at the folder of the app and have forward slashes. The
 * import itself does not change, so the builder does not look at it again.
 *
 * Two files in different folders count when an alias with several folders could
 * lead to both. That is so when their paths end with the same folder and name,
 * and also when both are in a folder at the top. In doubt, the answer is true.
 */
export function canTakeOver(
  file: string,
  other: string,
  extensions: readonly string[],
  {
    separateFolders = [],
    ignoreCase = process.platform === "win32",
  }: TakeOverOptions = {},
): boolean {
  const left = ignoreCase ? file.toLowerCase() : file;
  const right = ignoreCase ? other.toLowerCase() : other;
  if (left === right) return false;
  const pairs = ignoreCase
    ? separateFolders.map(
        ([a, b]) => [a.toLowerCase(), b.toLowerCase()] as const,
      )
    : separateFolders;
  if (areSeparated(left, right, pairs)) return false;
  const exts = ignoreCase
    ? extensions.map((one) => one.toLowerCase())
    : extensions;
  const targetA = importTargetOf(left, exts);
  const targetB = importTargetOf(right, exts);
  if (!targetA || !targetB || targetA.group !== targetB.group) return false;
  const a = targetA.parts;
  const b = targetB.parts;
  if (a.join("/") === b.join("/")) return true;
  // A file like `src/card.ts` beside `src/card/entry.ts` can take over `src/card/package.json`.
  if (
    targetA.group === "script" &&
    a.length > 0 &&
    a.length < b.length &&
    a.every((part, index) => part === b[index])
  )
    return true;
  const same = a
    .toReversed()
    .findIndex((part, index) => part !== b.at(-1 - index));
  const count = same === -1 ? a.length : same;
  return count >= 2 || (count === 1 && a.length === 2 && b.length === 2);
}
