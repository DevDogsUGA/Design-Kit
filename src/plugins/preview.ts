/**
 * What the preview pages and the pages of the site ask about an element,
 * whatever framework rendered it. Both run in the browser.
 */
import type { ReviewSource } from "../storybook/frame-elements";
import { sourcesOf as reactSourcesOf } from "./react/preview";

/** One function for each framework that keeps the source of an element. */
const SOURCES: readonly ((element: Element) => Promise<ReviewSource[]>)[] = [
  reactSourcesOf,
];

/**
 * The components of an element with file and line, from the inner one outward.
 * Empty when no framework knows the element. Then a comment has no source.
 */
export async function sourcesOf(element: Element): Promise<ReviewSource[]> {
  for (const read of SOURCES) {
    const sources = await read(element);
    if (sources.length > 0) return sources;
  }
  return [];
}
