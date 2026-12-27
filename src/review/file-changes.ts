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
 * only the app's own code says for sure that something changed. An approval from
 * before 0.5.0-rc.3 still counts when it has the hashes in `earlier`.
 */
export function listFileChanges(
  before: Hashes,
  {
    files: after,
    earlier,
    missing,
  }: {
    files: Hashes;
    earlier?: Hashes;
    missing?: readonly MissingFile[];
  },
): { path: string; kind: ChangeKind }[] {
  const changesTo = (hashes: Hashes) =>
    changedFiles(before, hashes).filter(
      (path) => !missing?.length || isOwnCode(path),
    );
  if (earlier && changesTo(earlier).length === 0) return [];
  return changesTo(after).map((path) => {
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
