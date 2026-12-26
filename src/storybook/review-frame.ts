/**
 * Runs inside a preview frame and answers the review studio, which is a page on
 * another port. The studio cannot read this document, so everything goes
 * through messages. Only the origin that the Vite plugin passes in is answered.
 */
import {
  type Edit,
  EDIT_EVENT,
  type FrameRequest,
  PAGE_ATTRIBUTE,
  REVIEW_CHANNEL,
  type ReviewRect,
} from "../review/frame-messages";
import { startInspector } from "./frame-inspect";
import { sendKeys } from "./frame-keys";

export type { ReviewElement, ReviewSource } from "./frame-elements";
export { REVIEW_CHANNEL, type ReviewRect };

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
  const send = (message: object) =>
    window.parent.postMessage({ channel: REVIEW_CHANNEL, ...message }, origin);

  const inspector = startInspector(send);
  let watching = false;
  let lastContent = "";
  let queued = false;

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

  sendKeys(send);
  window.addEventListener("wheel", wheel, { passive: false });
  window.addEventListener("message", (event) => {
    if (event.origin !== origin || event.source !== window.parent) return;
    const request = event.data as FrameRequest & { channel?: string };
    if (request?.channel !== REVIEW_CHANNEL) return;
    switch (request.type) {
      case "inspect":
        inspector.inspect(request.active);
        break;
      case "track":
        inspector.track(request.pins);
        break;
      case "pause":
        inspector.pause(request.active);
        break;
      case "reveal":
        inspector.reveal(request);
        break;
      case "measure": {
        const { scrollWidth, clientWidth } = document.documentElement;
        send({ type: "measured", overflow: scrollWidth - clientWidth });
        break;
      }
      case "watch-content":
        watchContent();
        break;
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
