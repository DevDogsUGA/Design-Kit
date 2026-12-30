/** What the review knows about an element of a preview. */
import { fiberOf, sourcesOf } from "../plugins/react/preview";
import type { ReviewRect } from "../review/frame-messages";
import { pathTo } from "./element-path";

/** A line of JSX, and the component that contains it. */
export interface ReviewSource {
  component?: string;
  /** Path on the dev server. It starts with /@fs/ for a file outside the app. */
  file: string;
  line: number;
}

export interface ReviewElement {
  name: string;
  path: string;
  text: string;
  html: string;
  rect: ReviewRect;
  /** From the element's own JSX outward. */
  sources: ReviewSource[];
}

export function rectOf(element: Element): ReviewRect {
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, width, height };
}

function overlap(a: ReviewRect, b: ReviewRect): ReviewRect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return {
    x,
    y,
    width: Math.min(a.x + a.width, b.x + b.width) - x,
    height: Math.min(a.y + a.height, b.y + b.height) - y,
  };
}

/** The part of an element that the page shows, or null when it is scrolled away. */
export function shownRectOf(element: Element): ReviewRect | null {
  let rect = overlap(rectOf(element), {
    x: 0,
    y: 0,
    width: innerWidth,
    height: innerHeight,
  });
  let { position } = getComputedStyle(element);
  for (
    let node = element.parentElement;
    node && node !== document.body && position !== "fixed";
    node = node.parentElement
  ) {
    const style = getComputedStyle(node);
    // An absolute element ignores the boxes that are not positioned.
    if (position === "absolute" && style.position === "static") continue;
    if (style.overflowX !== "visible" || style.overflowY !== "visible")
      rect = overlap(rect, rectOf(node));
    ({ position } = style);
  }
  return rect.width > 0 && rect.height > 0 ? rect : null;
}

/** The element at a path, when it is still the same kind and the page has it. */
export function findElement({
  path,
  name,
}: {
  path: string;
  name?: string;
}): Element | null {
  try {
    const element = document.querySelector(path);
    if (!element || (name !== undefined && element.localName !== name))
      return null;
    return element.getClientRects().length > 0 ? element : null;
  } catch {
    // The path is not valid CSS.
    return null;
  }
}

export async function describe(element: Element): Promise<ReviewElement> {
  const found: ReviewElement = {
    name: element.localName,
    path: pathTo(element),
    text: (element.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 160),
    html: element.outerHTML.slice(0, 600),
    rect: rectOf(element),
    sources: [],
  };
  try {
    found.sources = await sourcesOf(fiberOf(element));
  } catch {
    // The element still has a path without its source.
  }
  return found;
}
