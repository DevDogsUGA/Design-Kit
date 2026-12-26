/** Where the items of the hierarchy graph go. */
export const NODE = { width: 136, height: 44 } as const;
const GAP = 14;
const ROW_GAP = 38;
const CAPTION = 24;

/** The items that one item uses, and the items that use it. */
export type Links = Readonly<
  Record<string, { uses: readonly string[]; usedBy: readonly string[] }>
>;

export interface GraphNode {
  id: string;
  /** Middle of the node. */
  x: number;
  /** Top of the node. */
  y: number;
}

export interface Graph {
  nodes: GraphNode[];
  edges: { from: GraphNode; to: GraphNode }[];
  captions: { y: number; text: string }[];
  width: number;
  height: number;
}

/**
 * Everything in one direction, by its longest distance from the item. So an
 * item never shares a row with something that it uses.
 */
function layers(
  start: string,
  next: (id: string) => readonly string[],
): string[][] {
  const depth = new Map<string, number>();
  function visit(id: string, level: number, path: ReadonlySet<string>) {
    // Two files can import each other.
    if (path.has(id) || (depth.get(id) ?? -1) >= level) return;
    depth.set(id, level);
    for (const other of next(id))
      visit(other, level + 1, new Set([...path, id]));
  }
  visit(start, 0, new Set());
  const rows: string[][] = [];
  for (const [id, level] of depth) (rows[level] ??= []).push(id);
  return rows.slice(1);
}

/** What the item uses is above it, and what uses the item is below. */
export function layoutGraph(item: string, links: Links): Graph {
  const known = (ids: readonly string[] = []) =>
    ids.filter((id) => Object.hasOwn(links, id));
  const uses = (id: string) => known(links[id]?.uses);
  const usedBy = (id: string) => known(links[id]?.usedBy);
  const above = layers(item, uses);
  const isAbove = new Set(above.flat());
  const below = layers(item, usedBy)
    .map((row) => row.filter((id) => !isAbove.has(id)))
    .filter((row) => row.length > 0);
  const middle = new Map([[item, 0]]);
  // Each row is sorted by the items that it is connected to, so lines are short.
  function spread(rows: string[][], near: (id: string) => string[]) {
    for (const row of rows) {
      const weights = new Map(
        row.map((id) => {
          const places = near(id).flatMap((other) => middle.get(other) ?? []);
          const sum = places.reduce((a, b) => a + b, 0);
          return [id, places.length > 0 ? sum / places.length : 0];
        }),
      );
      [...row]
        .sort((a, b) => (weights.get(a) ?? 0) - (weights.get(b) ?? 0))
        .forEach((id, index) =>
          middle.set(id, (index - (row.length - 1) / 2) * (NODE.width + GAP)),
        );
    }
  }
  spread(above, usedBy);
  spread(below, uses);
  const left = Math.min(...middle.values()) - NODE.width / 2;
  const top = above.length > 0 ? CAPTION : 0;
  const rows = [...above.toReversed(), [item], ...below];
  const nodes = rows.flatMap((row, index) =>
    row.map((id) => ({
      id,
      x: (middle.get(id) ?? 0) - left,
      y: top + index * (NODE.height + ROW_GAP),
    })),
  );
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const end = top + rows.length * (NODE.height + ROW_GAP) - ROW_GAP;
  return {
    nodes,
    edges: nodes.flatMap((to) =>
      uses(to.id).flatMap((id) => {
        const from = byId.get(id);
        return from ? [{ from, to }] : [];
      }),
    ),
    captions: [
      ...(above.length > 0 ? [{ y: 0, text: "Depends on" }] : []),
      ...(below.length > 0 ? [{ y: end + 8, text: "Used by" }] : []),
    ],
    width: Math.max(...middle.values()) + NODE.width / 2 - left,
    height: end + (below.length > 0 ? CAPTION : 0),
  };
}
