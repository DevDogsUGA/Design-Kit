/**
 * Runs inside a preview frame and answers the review studio, which is a page on
 * another port. The studio cannot read this document, so everything goes
 * through messages. Only the origin that the addon passes in is answered.
 * In a bundle, the review page takes the place of the studio.
 */
import {
  type Edit,
  EDIT_EVENT,
  type FrameRequest,
  REVIEW_CHANNEL,
  type ReviewRect,
} from "../review/frame-messages";
import { startInspector } from "./frame-inspect";
import { sendKeys } from "./frame-keys";
import { sendWheel } from "./frame-wheel";

export type { ReviewElement, ReviewSource } from "./frame-elements";
export { REVIEW_CHANNEL, type ReviewRect };

/** Where a page of a dev server hears about edits. A bundle has none. */
export interface EditSource {
  /** The number of this page. It has the code of every edit up to this one. */
  page: number;
  listen: (
    event: string,
    listener: (data: unknown) => void,
    /** Runs once the underlying transport is open, to catch edits missed during connect. */
    onOpen?: () => void,
  ) => void;
  /** `{ edits }` with what came before `listen` could hear it. */
  missed: () => Promise<unknown>;
}

export function startReviewFrame(origin: string, source?: EditSource): void {
  if (window.parent === window) return;
  if (isInsidePreview()) {
    keepHistory();
    return;
  }
  // "Open in Storybook" shows the same page inside Storybook's own one. In a
  // bundle that page can have the origin of the review page, but it is always in
  // the folder of this one.
  if (!document.referrer || new URL(document.referrer).origin !== origin)
    return;
  if (folderOf(document.referrer) === folderOf(location.href)) return;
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
  sendKeys(send);
  sendWheel(send);
  // The error of an element does not bubble.
  window.addEventListener(
    "error",
    ({ target }) => {
      const address = target instanceof Element && addressOf(target);
      if (address) send({ type: "unloaded", address });
    },
    true,
  );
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
  if (source) {
    send({ type: "proof-page", page: source.page });
    watchEdits(
      source,
      () => send({ type: "updated" }),
      (page) => send({ type: "proof-page", page }),
    );
  }
  send({ type: "ready" });
}

/** What an element failed to load, from the folder of the preview. */
function addressOf(element: Element): string | null {
  const text =
    (element instanceof HTMLImageElement && element.currentSrc) ||
    (element.getAttribute("src") ?? element.getAttribute("href"));
  if (!text || !URL.canParse(text, location.href)) return null;
  const { href } = new URL(text, location.href);
  const folder = folderOf(location.href);
  return href.startsWith(folder) ? `/${href.slice(folder.length)}` : href;
}

const folderOf = (address: string) => new URL(".", address).href;

/** Calls `onEdit` when this page has the old code of a file. */
function watchEdits(
  source: EditSource,
  onEdit: () => void,
  advance: (page: number) => void,
) {
  let stale = false;
  const invalidate = () => {
    stale = true;
    onEdit();
  };
  const pending = new Map<string, number>();
  /** The last edit that this page has heard of. */
  let last = source.page;
  const pathOf = (url: string) => {
    const { origin, pathname } = new URL(url, location.href);
    return origin === location.origin ? pathname : origin + pathname;
  };
  function take({ urls, page }: Edit) {
    if (page <= last || stale) return;
    last = page;
    // Nobody knows which pages have the file.
    if (urls === null) {
      invalidate();
      return;
    }
    const changed = new Set(urls.map(pathOf));
    const wasLoaded = performance
      .getEntriesByType("resource")
      .some(({ name }) => changed.has(pathOf(name)));
    if (wasLoaded) {
      for (const path of changed) pending.delete(path);
      invalidate();
    } else {
      for (const path of changed) pending.set(path, page);
      advance(page);
    }
  }
  async function catchUp() {
    const answer = await source.missed().catch(() => null);
    if (typeof answer !== "object" || answer === null) return;
    if (!("edits" in answer)) return;
    // The server keeps only the newest ones.
    if (!Array.isArray(answer.edits)) invalidate();
    else for (const edit of answer.edits) if (isEdit(edit)) take(edit);
  }
  source.listen(
    EDIT_EVENT,
    (data) => {
      if (!isEdit(data)) return;
      // One of them can get lost while the socket opens.
      if (data.page > last + 1) void catchUp();
      else take(data);
    },
    () => void catchUp(),
  );
  // The socket of Storybook opens after the first files have loaded.
  window.addEventListener("load", () => void catchUp());
  // The watcher can report an edit before the builder drops its cached answer.
  new PerformanceObserver((list) => {
    const found = new Set(
      list.getEntries().flatMap(({ name }) => {
        const page = pending.get(pathOf(name));
        return page === undefined ? [] : [page];
      }),
    );
    if (found.size === 0) return;
    for (const [path, page] of pending)
      if (found.has(page)) pending.delete(path);
    invalidate();
  }).observe({ type: "resource" });
}

function isEdit(value: unknown): value is Edit {
  if (typeof value !== "object" || value === null) return false;
  if (!("page" in value) || typeof value.page !== "number") return false;
  return "urls" in value && (value.urls === null || Array.isArray(value.urls));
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
