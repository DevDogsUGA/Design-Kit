/** Says which files can answer the same import. It reads no files. */

/** Vite's own list. An app can set another one in `resolve.extensions`. */
const VITE_EXTENSIONS = [
  ...[".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"],
];

/** The longest one first, because `.web.js` also ends with `.js`. */
export const listExtensions = (own?: readonly string[]): readonly string[] =>
  [...(own ?? VITE_EXTENSIONS)].sort((a, b) => b.length - a.length);

/**
 * The path that an import without an extension names, in its parts. Null for a
 * file that such an import never leads to.
 */
function importPathOf(
  file: string,
  extensions: readonly string[],
): string[] | null {
  const parts = file.split("/").filter((part) => part !== "");
  const name = parts.pop() ?? "";
  // It can name another file of its folder.
  if (name === "package.json") return parts;
  const extension = extensions.find((one) => name.endsWith(one));
  if (extension === undefined) return null;
  const stem = name.slice(0, -extension.length);
  if (stem === "" || stem.startsWith(".")) return null;
  return stem === "index" ? parts : [...parts, stem];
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
): boolean {
  if (file === other) return false;
  const a = importPathOf(file, extensions);
  const b = importPathOf(other, extensions);
  if (!a || !b) return false;
  if (a.join("/") === b.join("/")) return true;
  const same = a
    .toReversed()
    .findIndex((part, index) => part !== b.at(-1 - index));
  const count = same === -1 ? a.length : same;
  return count >= 2 || (count === 1 && a.length === 2 && b.length === 2);
}
