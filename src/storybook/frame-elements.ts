/** What the review knows about an element of a preview. */
import {
  type Fiber,
  getDisplayName,
  getFiberFromHostInstance,
  isCompositeFiber,
  isHostFiber,
  traverseFiber,
} from "bippy";
import {
  formatOwnerStack,
  getSourceFromSourceMap,
  getSourceMap,
  parseStack,
  type StackFrame,
} from "bippy/source";
import { getElementSelector } from "react-grab/primitives";
import type { FramePart, ReviewRect } from "../review/frame-messages";
import { pathInStack } from "../review/story-file";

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

/** React Grab's selector can match several elements, so check it first. */
function pathTo(element: Element): string {
  try {
    const short = getElementSelector(element);
    const found = document.querySelectorAll(short);
    if (found.length === 1 && found[0] === element) return short;
  } catch {
    // The selector is not valid CSS. Use positions.
  }
  const parts: string[] = [];
  for (
    let node: Element | null = element;
    node && node !== document.documentElement;
    node = node.parentElement
  ) {
    const siblings: Element[] = [...(node.parentElement?.children ?? [])];
    parts.unshift(`${node.localName}:nth-child(${siblings.indexOf(node) + 1})`);
  }
  return parts.join(" > ");
}

interface Jsx {
  frame: StackFrame & { fileName: string; lineNumber: number };
  file: string;
}

/**
 * React keeps the stack of each JSX call in development. The first frame is the
 * component that wrote the JSX. The source maps of Vite name only the file, so
 * the path comes from the address.
 */
function jsxOf(fiber: Fiber): Jsx | null {
  const stack = (fiber._debugStack as Error | undefined)?.stack;
  const [frame] = stack ? parseStack(formatOwnerStack(stack)) : [];
  if (!frame?.fileName || !frame.lineNumber) return null;
  const file = pathInStack(frame.fileName, location.href);
  if (file.includes("/node_modules/")) return null;
  const { fileName, lineNumber } = frame;
  return {
    frame: { ...frame, fileName, lineNumber },
    file,
  };
}

const ownerOf = (fiber: Fiber) => fiber._debugOwner as Fiber | null | undefined;

/** An element that React did not render has none. */
function fiberOf(element: Element): Fiber | null {
  try {
    return getFiberFromHostInstance(element);
  } catch {
    return null;
  }
}

/** The component that wrote the element. It is `sources[0].component`. */
export function componentOf(element: Element): string | null {
  for (
    let fiber: Fiber | null | undefined = fiberOf(element);
    fiber;
    fiber = ownerOf(fiber)
  ) {
    const jsx = jsxOf(fiber);
    if (jsx) return jsx.frame.functionName ?? null;
  }
  return null;
}

/** The JSX of each owner has the next component outward. */
async function sourcesOf(start: Fiber | null): Promise<ReviewSource[]> {
  const sources: ReviewSource[] = [];
  for (
    let fiber: Fiber | null | undefined = start;
    fiber && sources.length < 8;
    fiber = ownerOf(fiber)
  ) {
    const jsx = jsxOf(fiber);
    if (!jsx) continue;
    const { frame, file } = jsx;
    // A hot update keeps the address, so a cached map would give old lines.
    const map = await getSourceMap(frame.fileName, false);
    const original =
      map &&
      getSourceFromSourceMap(map, frame.lineNumber, frame.columnNumber ?? 0);
    sources.push({
      component: frame.functionName,
      file,
      line: original?.lineNumber ?? frame.lineNumber,
    });
  }
  return sources;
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

/**
 * A component's file is where it wrote its own JSX. What it got as children
 * belongs to another one.
 */
function fileOf(component: Fiber): string | null {
  const own = traverseFiber(component.child, (node) => {
    const owner = ownerOf(node);
    return Boolean(
      owner && (owner === component || owner === component.alternate),
    );
  });
  return (own && jsxOf(own)?.file) ?? null;
}

/** The components around an element, from the inner one outward. */
export function partsOf(element: Element): FramePart[] {
  const parts: FramePart[] = [];
  let host = element;
  for (let fiber = fiberOf(element); fiber; fiber = fiber.return) {
    if (isHostFiber(fiber) && fiber.stateNode instanceof Element) {
      host = fiber.stateNode;
      continue;
    }
    if (!isCompositeFiber(fiber)) continue;
    const file = fileOf(fiber);
    if (!file) continue;
    parts.push({
      component: getDisplayName(fiber.type),
      file,
      path: pathTo(host),
      name: host.localName,
    });
  }
  return parts;
}

const isFiber = (value: unknown): value is Fiber =>
  typeof value === "object" && value !== null && "stateNode" in value;

const hasReactKey = (node: Node, name: "Container" | "Fiber") =>
  Object.keys(node).some((key) => key.startsWith(`__react${name}$`));

/**
 * True when an attribute of the element can change. React compares the page that
 * the server sent with its own, and reports an attribute that it does not know.
 */
export const canChange = (element: Element): boolean =>
  hasReactKey(document, "Container")
    ? hasReactKey(element, "Fiber")
    : rootsOf().length > 0;

/** React keeps the start of its tree on the element that it renders into. */
function rootsOf(): Fiber[] {
  const { documentElement, body } = document;
  const places = [document, documentElement, ...body.querySelectorAll("*")];
  return places.flatMap((place) => {
    const key = Object.keys(place).find((name) =>
      name.startsWith("__reactContainer$"),
    );
    if (!key) return [];
    const start: unknown = Reflect.get(place, key);
    const current: unknown = isFiber(start) && start.stateNode?.current;
    return isFiber(current) ? [current] : [];
  });
}

/**
 * The elements that the components of a file render, the outer one of each
 * component. A component inside another one of the same file is left out.
 */
export function elementsOf(
  isWanted: (file: string) => boolean,
  limit: number,
): { path: string; name: string }[] {
  const found = new Set<Element>();
  const next = rootsOf();
  for (
    let fiber = next.pop();
    fiber && found.size < limit;
    fiber = next.pop()
  ) {
    if (fiber.sibling) next.push(fiber.sibling);
    const file = isCompositeFiber(fiber) ? fileOf(fiber) : null;
    if (file && isWanted(file)) {
      const host = traverseFiber(fiber.child, isHostFiber);
      if (host?.stateNode instanceof Element) {
        found.add(host.stateNode);
        continue;
      }
    }
    if (fiber.child) next.push(fiber.child);
  }
  return [...found].map((element) => ({
    path: pathTo(element),
    name: element.localName,
  }));
}
