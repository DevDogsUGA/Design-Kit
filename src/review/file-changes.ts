/** Compares the files of an approval with the files that the item has now. */
import { COMPONENT_FILE, MDX_FILE, SCRIPT_FILE } from "../core/imports";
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

interface CurrentFiles {
  files: Hashes;
  missing?: readonly MissingFile[];
  /** As in `ItemSources`. */
  withTypes?: { files: Hashes; missing?: readonly MissingFile[] };
}

/**
 * The changes that end an approval. While a file of another package is missing,
 * nobody knows what it leads to, or which tokens it gives to the theme. Then
 * only the app's own code says for sure that something changed.
 */
export function listFileChanges(
  before: Hashes,
  { files: after, missing, withTypes }: CurrentFiles,
): { path: string; kind: ChangeKind }[] {
  return changedFiles(before, after)
    .filter((path) => !missing?.length || isOwnCode(path))
    .filter(
      (path) => !withTypes || !isFromTypes(path, before, after, withTypes),
    )
    .map((path) => {
      if (!Object.hasOwn(before, path)) return { path, kind: "new" };
      return { path, kind: Object.hasOwn(after, path) ? "changed" : "gone" };
    });
}

/**
 * True when a difference comes only from the imports of types, which 0.5.0
 * counted. It is not enough that a file still exists with the same content,
 * because another setting can lead its import away. So the item is read again
 * with those imports, and that has to find the file.
 */
function isFromTypes(
  path: string,
  before: Hashes,
  after: Hashes,
  withTypes: NonNullable<CurrentFiles["withTypes"]>,
): boolean {
  if (!Object.hasOwn(before, path)) return false;
  // Such as the hash of an index file, which has a line for each name.
  if (before[path] === withTypes.files[path]) return true;
  // An edit of a type changes nothing in a build.
  if (!Object.hasOwn(after, path) && Object.hasOwn(withTypes.files, path))
    return true;
  return isUnbuilt(path, before, after, withTypes);
}

/**
 * True when only a build can say if the path changed. While a file with types is
 * not built, nobody knows which files of other packages it leads to. The hash of
 * a package.json covers the files that it chose, also for types.
 */
function isUnbuilt(
  path: string,
  before: Hashes,
  after: Hashes,
  { files, missing }: NonNullable<CurrentFiles["withTypes"]>,
): boolean {
  if (!missing?.length || !Object.hasOwn(before, path)) return false;
  return Object.hasOwn(after, path)
    ? before[path] !== files[path] && /(^|\/)package\.json$/.test(path)
    : !Object.hasOwn(files, path) && leavesApp(path);
}

/**
 * The files that have to be there before anyone can check this approval. One of
 * 0.5.0 can also need a file that only gives types.
 */
export function missingFor(
  before: Hashes,
  { files, missing, withTypes }: CurrentFiles,
): readonly MissingFile[] {
  if (missing?.length || !withTypes) return missing ?? [];
  return changedFiles(before, files).some((path) =>
    isUnbuilt(path, before, files, withTypes),
  )
    ? (withTypes.missing ?? [])
    : [];
}

const isOwnCode = (path: string): boolean =>
  !leavesApp(path) &&
  (SCRIPT_FILE.test(path) || MDX_FILE.test(path) || COMPONENT_FILE.test(path));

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
