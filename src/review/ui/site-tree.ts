/** The pages of the site as a tree, as the page selector shows them. */
import type { SitePage } from "../site";

export interface TreeRow {
  page: SitePage;
  /** Counts from 1. */
  level: number;
  /** Routes of the pages above it, from the outer one inward. */
  above: readonly string[];
}

/**
 * The line that `review.pages` in design-kit.json needs before the page can
 * open. The app decides which path exists, so this one is only a start.
 */
export function exampleLine({ route }: Pick<SitePage, "route">): string {
  const path = route
    .replace(/\/(\{-\$[^}/]*\}|\[\[[^/]*\]\])/g, "")
    .replace(/\{\$[^}/]*\}|\$[^/]*|\[[^/]*\]/g, "1");
  return `${JSON.stringify(route)}: ${JSON.stringify(path || "/")}`;
}

/** `pages` has each page after the ones above it, as the server sends them. */
export function listTree(pages: readonly SitePage[]): TreeRow[] {
  const rows: TreeRow[] = [];
  for (const page of pages) {
    const above = pages.filter(
      // Everything is under the home page, so that says nothing.
      ({ route }) => route !== "/" && page.route.startsWith(`${route}/`),
    );
    rows.push({
      page,
      level: above.length + 1,
      above: above.map(({ route }) => route),
    });
  }
  return rows;
}

/** The matches with the pages above them, so the tree keeps its shape. */
export function filterTree(
  rows: readonly TreeRow[],
  query: string,
): { rows: TreeRow[]; first: number } {
  const text = query.trim().toLowerCase();
  const isMatch = ({ page: { name, route, path } }: TreeRow) =>
    `${name}\n${route}\n${path ?? ""}`.toLowerCase().includes(text);
  const matches = rows.filter(isMatch);
  const kept = new Set(
    matches.flatMap(({ page, above }) => [page.route, ...above]),
  );
  const left = rows.filter(({ page }) => kept.has(page.route));
  return { rows: left, first: Math.max(0, left.findIndex(isMatch)) };
}
