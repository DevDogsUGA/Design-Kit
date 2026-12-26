/** Compares the files of an approval with the files that the item has now. */
import { MDX_FILE, SCRIPT_FILE } from "../core/imports";
import type { ApprovalFile } from "./contract";
import { leavesApp, type MissingFile, missingText } from "./repository";

type Hashes = ApprovalFile["files"];

export type ChangeKind = "changed" | "gone" | "new";

/** Paths that are in only one of the two, or that have another hash. */
export function changedFiles(expected: Hashes, current: Hashes): string[] {
  return [...new Set([...Object.keys(expected), ...Object.keys(current)])]
    .filter((path) => expected[path] !== current[path])
    .sort();
}

/**
 * The changes that end an approval. While a file of another package is missing,
 * nobody knows what it leads to, or which tokens it gives to the theme. Then
 * only the app's own code says for sure that something changed.
 */
export function listFileChanges(
  before: Hashes,
  {
    files: after,
    missing,
  }: { files: Hashes; missing?: readonly MissingFile[] },
): { path: string; kind: ChangeKind }[] {
  return changedFiles(before, after)
    .filter((path) => !missing?.length || isOwnCode(path))
    .map((path) => {
      if (!Object.hasOwn(before, path)) return { path, kind: "new" };
      return { path, kind: Object.hasOwn(after, path) ? "changed" : "gone" };
    });
}

const isOwnCode = (path: string): boolean =>
  !leavesApp(path) && (SCRIPT_FILE.test(path) || MDX_FILE.test(path));

/**
 * What to do about each missing file, without a full stop. `counts` is true for
 * an approval that nothing else ended.
 */
export const missingTexts = (
  missing: readonly MissingFile[] = [],
  counts: boolean,
): string[] =>
  missing.map(
    (file) =>
      `${missingText(file)}${counts ? ", and the approval counts again" : ""}`,
  );
