/** Finds the items of a change that somebody most likely worked on. */

/** How many items have each path. */
export function countPaths(
  items: Iterable<Iterable<string>>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const paths of items)
    for (const path of new Set(paths))
      counts.set(path, (counts.get(path) ?? 0) + 1);
  return counts;
}

/** How many items share the path that the fewest of them have. */
export const fewest = (
  paths: Iterable<string>,
  counts: ReadonlyMap<string, number>,
): number => Math.min(...[...paths].map((path) => counts.get(path) ?? 1));
