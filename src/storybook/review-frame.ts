/**
 * Runs inside a preview frame and answers the review studio, which is a page on
 * another port. The studio cannot read this document, so everything goes
 * through messages. Only the origin that the Vite plugin passes in is answered.
 */
import { type Fiber, getFiberFromHostInstance } from "bippy";
import {
  formatOwnerStack,
  getSourceFromSourceMap,
  getSourceMap,
  parseStack,
} from "bippy/source";
import { getElementAtPoint, getElementSelector } from "react-grab/primitives";

export const REVIEW_CHANNEL = "design-kit-review";

export interface ReviewRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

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

type Request =
  | { type: "inspect"; active: boolean }
  | { type: "track"; pins: { id: string; path: string }[] }
  | { type: "pause"; active: boolean }
  | { type: "measure" };

export function startReviewFrame(origin: string): void {
  if (window.parent === window) return;
  const send = (message: Record<string, unknown>) =>
    window.parent.postMessage({ channel: REVIEW_CHANNEL, ...message }, origin);

  let inspecting = false;
  let hovered: Element | null = null;
  let pins: { id: string; path: string }[] = [];
  let lastPins = "";
  let loop = 0;

  const at = (event: MouseEvent) =>
    getElementAtPoint(event.clientX, event.clientY);

  function hover(event: PointerEvent) {
    if (!inspecting) return;
    const element = at(event);
    if (element === hovered) return;
    hovered = element;
    send({
      type: "hover",
      element: element && { name: element.localName, rect: rectOf(element) },
    });
  }
  /** Keeps the press from reaching the app, and reports the element on click. */
  function press(event: Event) {
    if (!inspecting) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type !== "click") return;
    const element = at(event as MouseEvent);
    if (element)
      void describe(element).then((found) =>
        send({ type: "pick", element: found }),
      );
  }
  function follow() {
    const found = pins.map(({ id, path }) => {
      const element = document.querySelector(path);
      return { id, rect: element && rectOf(element) };
    });
    const next = JSON.stringify(found);
    if (next !== lastPins) send({ type: "pins", pins: found });
    lastPins = next;
    loop = pins.length > 0 ? requestAnimationFrame(follow) : 0;
  }

  window.addEventListener("pointermove", hover, true);
  for (const type of [
    "pointerdown",
    "pointerup",
    "mousedown",
    "mouseup",
    "click",
  ])
    window.addEventListener(type, press, true);
  window.addEventListener("message", (event) => {
    if (event.origin !== origin || event.source !== window.parent) return;
    const request = event.data as Request & { channel?: string };
    if (request?.channel !== REVIEW_CHANNEL) return;
    if (request.type === "inspect") {
      inspecting = request.active;
      hovered = null;
    } else if (request.type === "track") {
      pins = request.pins;
      lastPins = "";
      cancelAnimationFrame(loop);
      follow();
    } else if (request.type === "pause") {
      pause(request.active);
    } else if (request.type === "measure") {
      const { scrollWidth, clientWidth } = document.documentElement;
      send({ type: "measured", overflow: scrollWidth - clientWidth });
    }
  });
  send({ type: "ready" });
}

function rectOf(element: Element): ReviewRect {
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, width, height };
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

async function describe(element: Element): Promise<ReviewElement> {
  const found: ReviewElement = {
    name: element.localName,
    path: pathTo(element),
    text: (element.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 160),
    html: element.outerHTML.slice(0, 600),
    rect: rectOf(element),
    sources: [],
  };
  try {
    found.sources = await sourcesOf(getFiberFromHostInstance(element));
  } catch {
    // An element that React did not render has no source.
  }
  return found;
}

/**
 * React keeps the stack of each JSX call in development. The first frame is the
 * component that wrote the JSX. Its owner's stack has the next one outward. The
 * source maps of Vite name only the file, so the path comes from the address.
 */
async function sourcesOf(start: Fiber | null): Promise<ReviewSource[]> {
  const sources: ReviewSource[] = [];
  for (
    let fiber: Fiber | null | undefined = start;
    fiber && sources.length < 8;
    fiber = fiber._debugOwner as Fiber | null | undefined
  ) {
    const stack = (fiber._debugStack as Error | undefined)?.stack;
    const [frame] = stack ? parseStack(formatOwnerStack(stack)) : [];
    if (!frame?.fileName || !frame.lineNumber) continue;
    const { pathname } = new URL(frame.fileName, location.href);
    if (pathname.includes("/node_modules/")) continue;
    // A hot update keeps the address, so a cached map would give old lines.
    const map = await getSourceMap(frame.fileName, false);
    const original =
      map &&
      getSourceFromSourceMap(map, frame.lineNumber, frame.columnNumber ?? 0);
    sources.push({
      component: frame.functionName,
      file: decodeURIComponent(pathname),
      line: original?.lineNumber ?? frame.lineNumber,
    });
  }
  return sources;
}

function pause(active: boolean) {
  const id = "design-kit-review-paused";
  document.getElementById(id)?.remove();
  if (active) {
    const style = document.createElement("style");
    style.id = id;
    style.textContent =
      "*,*::before,*::after{animation-play-state:paused!important;transition:none!important}";
    document.head.append(style);
  }
}
