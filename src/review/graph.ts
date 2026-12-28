/** Which items use which. Two items can use each other. */
export interface ItemGraph {
  uses: (id: string) => string[];
  usedBy: (id: string) => string[];
  /** The items themselves, and every item that uses one of them at any depth. */
  withUsers: (ids: readonly string[]) => Set<string>;
  /**
   * The items that need an approval before this one. Items that use each other
   * do not wait for each other, because then nobody could approve either. An
   * item outside such a circle shows all of it, so it waits for every member.
   */
  waitsFor: (id: string) => string[];
  /** The items that this one uses and that also use it, at any depth. */
  circle: (id: string) => string[];
}

/** `uses` can name items that do not exist. They are left out. */
export function createGraph(
  ids: readonly string[],
  usesOf: (id: string) => readonly string[],
): ItemGraph {
  const known = new Set(ids);
  const uses = new Map<string, string[]>();
  const usedBy = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const id of ids) {
    const used = [...new Set(usesOf(id))].filter(
      (other) => other !== id && known.has(other),
    );
    uses.set(id, used);
    for (const other of used) usedBy.get(other)?.push(id);
  }
  const reach = (from: readonly string[], next: Map<string, string[]>) => {
    const found = new Set(from);
    // A set also visits the values that are added during the loop.
    for (const id of found)
      for (const other of next.get(id) ?? []) found.add(other);
    return found;
  };
  const circles = new Map<string, string[]>();
  /** With the item itself. */
  const circleOf = (id: string): string[] => {
    let circle = circles.get(id);
    if (!circle) {
      const users = reach([id], usedBy);
      circle = [...reach([id], uses)].filter((other) => users.has(other));
      circles.set(id, circle);
    }
    return circle;
  };
  return {
    uses: (id) => uses.get(id) ?? [],
    usedBy: (id) => usedBy.get(id) ?? [],
    withUsers: (list) => reach(list, usedBy),
    waitsFor: (id) => {
      const circle = circleOf(id);
      const outside = circle
        .flatMap((member) => uses.get(member) ?? [])
        .filter((other) => !circle.includes(other));
      return [...new Set(outside.flatMap(circleOf))];
    },
    circle: (id) => circleOf(id).filter((other) => other !== id),
  };
}
