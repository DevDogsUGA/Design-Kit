/**
 * An approval moves a draft, and the files that import it get a new import
 * path. The code stays the same, so the review of those items must stay too.
 */
import { sha256 } from "../core/transaction";
import type { ItemFacts } from "./rules";

/** One file that an approval wrote or moved, with its hash before and after. */
export interface FileChange {
  from: string;
  to: string;
  before: string;
  after: string;
}

/** `ItemFacts.source` before and after a move. */
export interface MovedSource {
  from: string;
  to: string;
}

/** `ItemFacts.source` of these files. */
export function sourceOf(files: ItemFacts["files"]): string {
  return sha256(
    JSON.stringify(
      Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
  );
}

/**
 * The source that an item has when nothing except these changes happens to its
 * files. Any other edit gives another source, and the item needs a new review.
 * Null when a change began from a file that the reviewer did not see.
 */
export function moveSource(
  { files, source }: ItemFacts,
  changes: readonly FileChange[],
): MovedSource | null {
  const mine = changes.filter(({ from }) => Object.hasOwn(files, from));
  if (mine.some(({ from, before }) => files[from] !== before)) return null;
  const moved = new Set(mine.map(({ from }) => from));
  const to = sourceOf(
    Object.fromEntries([
      ...Object.entries(files).filter(([path]) => !moved.has(path)),
      ...mine.map((change) => [change.to, change.after] as const),
    ]),
  );
  return { from: source, to };
}
