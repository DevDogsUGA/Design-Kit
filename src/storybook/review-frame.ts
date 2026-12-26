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
import {
  type Edit,
  EDIT_EVENT,
  PAGE_ATTRIBUTE,
  REVIEW_CHANNEL,
  type ReviewRect,
} from "../review/frame-messages";
import { keepFocus } from "./review-focus";

export { REVIEW_CHANNEL, type ReviewRect };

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
  | { type: "measure" }
  | { type: "restore-focus" }
  /** Reports the area that the content covers, now and after each change. */
  | { type: "watch-content" };

/** The part of Vite's `import.meta.hot` that this file uses. */
interface Hot {
  on: (event: string, listener: (data: Edit) => void) => void;
}

export function startReviewFrame(origin: string, hot?: Hot): void {
  if (window.parent === window) return;
  if (isInsidePreview()) {
    keepHistory();
    return;
  }
  // "Open in Storybook" shows the same page inside Storybook's own one.
  if (!document.referrer || new URL(document.referrer).origin !== origin)
    return;
  keepHistory();
  // The studio has its own comments, so the Agentation decorator stays off.
  document.documentElement.dataset.designKitReview = "";
  const send = (message: Record<string, unknown>) =>
    window.parent.postMessage({ channel: REVIEW_CHANNEL, ...message }, origin);
  const focus = keepFocus({
    onTake: () => send({ type: "focused" }),
    onEnter: () => send({ type: "entered" }),
  });

  let inspecting = false;
  let hovered: Element | null = null;
  let pins: { id: string; path: string }[] = [];
  let lastPins = "";
  let loop = 0;

  let watching = false;
  let lastContent = "";
  let queued = false;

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

  function reportContent() {
    queued = false;
    const rect = contentRect();
    const next = JSON.stringify(rect);
    if (next !== lastContent) send({ type: "content", rect });
    lastContent = next;
  }
  function watchContent() {
    lastContent = "";
    reportContent();
    if (watching) return;
    watching = true;
    const later = () => {
      if (!queued) requestAnimationFrame(reportContent);
      queued = true;
    };
    const sizes = new ResizeObserver(later);
    // A dialog renders outside the story's root.
    new MutationObserver(() => {
      for (const element of contentRoots()) sizes.observe(element);
      later();
    }).observe(document.body, {
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "open", "data-state"],
      childList: true,
      subtree: true,
    });
    for (const element of contentRoots()) sizes.observe(element);
    for (const type of ["load", "transitionend", "animationend"])
      document.addEventListener(type, later, true);
  }
  /** The studio's canvas zooms, and it moves when the page cannot scroll. */
  function wheel(event: WheelEvent) {
    const zoom = event.ctrlKey || event.metaKey;
    if (!zoom && canScroll(event)) return;
    event.preventDefault();
    const { clientX: x, clientY: y, deltaX, deltaY, deltaMode } = event;
    const { shiftKey: shift } = event;
    const scale = deltaMode === WheelEvent.DOM_DELTA_PIXEL ? 1 : 16;
    send({
      type: "wheel",
      x,
      y,
      deltaX: deltaX * scale,
      deltaY: deltaY * scale,
      zoom,
      shift,
    });
  }

  window.addEventListener("wheel", wheel, { passive: false });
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
    // Storybook reads these. Each one starts a story, with its play function.
    if (typeof event.data === "string") {
      if (/"type":"(setCurrentStory|forceRemount)"/.test(event.data))
        focus.restart();
      return;
    }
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
    } else if (request.type === "restore-focus") {
      focus.restore();
    } else if (request.type === "measure") {
      const { scrollWidth, clientWidth } = document.documentElement;
      send({ type: "measured", overflow: scrollWidth - clientWidth });
    } else if (request.type === "watch-content") {
      watchContent();
    }
  });
  if (hot) watchEdits(hot, () => send({ type: "updated" }));
  send({ type: "ready" });
}

/** Calls `onEdit` when this page has the old code of a file. */
function watchEdits(hot: Hot, onEdit: () => void) {
  const edits = new Map<string, number>();
  const pathOf = (url: string) => new URL(url, location.href).pathname;
  const isOld = ({ name, startTime }: PerformanceEntry) =>
    startTime < (edits.get(pathOf(name)) ?? 0);
  const page = Number(
    document.querySelector(`[${PAGE_ATTRIBUTE}]`)?.getAttribute(PAGE_ATTRIBUTE),
  );
  hot.on(EDIT_EVENT, ({ urls, page: first }) => {
    if (page >= first) return;
    edits.clear();
    for (const url of urls) edits.set(pathOf(url), performance.now());
    if (performance.getEntriesByType("resource").some(isOld)) onEdit();
  });
  // A file that was on its way counts too.
  new PerformanceObserver((list) => {
    if (list.getEntries().some(isOld)) onEdit();
  }).observe({ type: "resource" });
}

/**
 * The history of a frame is part of the tab's history. A link or a router in a
 * story would take the place of the studio's last item in the Back button.
 */
function keepHistory() {
  history.pushState = history.replaceState.bind(history);
  // They move the whole tab, so the studio would leave the item.
  history.back = history.forward = history.go = () => {};
  // Also sees what a script does, such as `location.hash = "part"`. A browser
  // without this API has only the two listeners below.
  if ("navigation" in window)
    window.navigation.addEventListener("navigate", (event) => {
      if (event.navigationType !== "push" || !event.cancelable) return;
      if (event.downloadRequest !== null) return;
      event.preventDefault();
      if (event.hashChange) location.replace(event.destination.url);
    });
  // These run last, so a story's own handlers still work.
  window.addEventListener("click", (event) => {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;
    const link = event.target.closest("a[href]");
    if (!(link instanceof HTMLAnchorElement)) return;
    if (link.target === "_blank") return;
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    const [page] = location.href.split("#");
    const isHere = !link.target || link.target === "_self";
    if (isHere && link.hash && link.href.startsWith(`${page}#`))
      location.replace(link.href);
  });
  window.addEventListener("submit", (event) => {
    const { target, submitter } = event;
    const method =
      submitter?.getAttribute("formmethod") ??
      (target instanceof HTMLFormElement ? target.method : "");
    // This one closes its dialog and opens no page.
    if (method.toLowerCase() !== "dialog") event.preventDefault();
  });
}

/** A story can show other Storybook pages in frames of its own. */
function isInsidePreview(): boolean {
  try {
    const { dataset } = window.parent.document.documentElement;
    return dataset.designKitReview !== undefined;
  } catch {
    // The parent has another origin, as the studio does.
    return false;
  }
}

/** The story's root, and what it renders into the body, such as a dialog. */
function contentRoots(): Element[] {
  return [...document.body.children].filter(
    (element) =>
      !["SCRIPT", "STYLE", "LINK", "TEMPLATE"].includes(element.tagName) &&
      !/(^|\s)sb-/.test(element.getAttribute("class") ?? ""),
  );
}

/**
 * The part of the window that has content, so the studio can hide the empty
 * rest without changing the window's size.
 */
function contentRect(): ReviewRect {
  const full = { x: 0, y: 0, width: innerWidth, height: innerHeight };
  const { body, documentElement } = document;
  if (/sb-show-(errordisplay|nopreview)/.test(body.className)) return full;
  let [left, top, right, bottom] = [innerWidth, innerHeight, 0, 0];
  const elements = contentRoots().flatMap((root) =>
    root.id === "storybook-root" || root.id === "storybook-docs"
      ? [...root.querySelectorAll("*")]
      : [root, ...root.querySelectorAll("*")],
  );
  for (const element of elements.slice(0, 3000)) {
    const rect = element.getBoundingClientRect();
    // Text for screen readers is one pixel wide.
    if (rect.width < 2 || rect.height < 2) continue;
    if (!element.checkVisibility({ visibilityProperty: true })) continue;
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  }
  if (right <= left || bottom <= top) return full;
  const scrolls = documentElement.scrollHeight > innerHeight + 1;
  if (scrolls) [top, bottom] = [0, innerHeight];
  const x = Math.max(0, Math.floor(left));
  const y = Math.max(0, Math.floor(top));
  return {
    x,
    y,
    width: Math.min(innerWidth, Math.ceil(right)) - x,
    height: Math.min(innerHeight, Math.ceil(bottom)) - y,
  };
}

function canScroll({ target, deltaX, deltaY }: WheelEvent): boolean {
  const vertical = Math.abs(deltaY) >= Math.abs(deltaX);
  for (
    let node = target instanceof Element ? target : null;
    node;
    node = node.parentElement
  ) {
    const root = node === document.documentElement;
    const overflow =
      getComputedStyle(node)[vertical ? "overflowY" : "overflowX"];
    if (!root && !/auto|scroll/.test(overflow)) continue;
    const [position, visible, full, delta] = vertical
      ? [node.scrollTop, node.clientHeight, node.scrollHeight, deltaY]
      : [node.scrollLeft, node.clientWidth, node.scrollWidth, deltaX];
    if (delta < 0 ? position > 0 : position + visible < full - 1) return true;
  }
  return false;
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
