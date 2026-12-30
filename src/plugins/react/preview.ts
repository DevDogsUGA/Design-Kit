/** What React knows about an element of a preview page or of the site. */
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
import type { FramePart } from "../../review/frame-messages";
import { pathInStack } from "../../review/story-file";
import { pathTo } from "../../storybook/element-path";
import type { ReviewSource } from "../../storybook/frame-elements";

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
export async function sourcesOf(element: Element): Promise<ReviewSource[]> {
  const sources: ReviewSource[] = [];
  for (
    let fiber: Fiber | null | undefined = fiberOf(element);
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
