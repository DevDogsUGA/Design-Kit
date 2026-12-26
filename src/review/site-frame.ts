/**
 * Runs inside each page of the site preview, before the app's own code. It
 * answers the review studio, which is a page on another port. The server that
 * adds this script lets only the studio put the page into a frame.
 */
import { elementsOf } from "../storybook/frame-elements";
import { startInspector } from "../storybook/frame-inspect";
import { sendKeys } from "../storybook/frame-keys";
import { sendWheel } from "../storybook/frame-wheel";
import type { ColorScheme } from "../theme/types";
import {
  type FrameRequest,
  REVIEW_CHANNEL,
  type SiteReport,
} from "./frame-messages";
import { SITE_PAGE, type ThemeSwitch } from "./site";
import { isComponentOf } from "./story-file";

/** A page that opens this long after a click still belongs to the click. */
const CLICK_MS = 5000;
const FIND_MS = 500;
/** Outlines of a component that a page shows many times. */
const FOUND = 40;

export interface SiteFrameOptions {
  /** The studio. */
  origin: string;
  theme: ThemeSwitch | null;
}

export function startSiteFrame({ origin, theme }: SiteFrameOptions): void {
  if (window.parent === window) return;
  if (isInsidePage()) {
    // A frame of the app itself. Its links must not fill the tab's history.
    history.pushState = history.replaceState.bind(history);
    return;
  }
  const send = (message: object) =>
    window.parent.postMessage({ channel: REVIEW_CHANNEL, ...message }, origin);
  const report = (message: SiteReport) => send(message);

  const { goTo } = followLinks(report);
  const inspector = startInspector(send);
  const finder = startFinder(report);
  sendKeys(send);
  sendWheel(send);
  window.addEventListener("message", (event) => {
    if (event.origin !== origin || event.source !== window.parent) return;
    const request: unknown = event.data;
    if (!isRequest(request)) return;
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
      case "visit":
        goTo(request.path);
        break;
      case "theme":
        if (theme) showTheme(theme, request.theme);
        break;
      case "find":
        finder.find(request.file);
        break;
    }
  });
  report({ type: "arrived", path: currentPath() });
}

/** Only the studio sends these, so the fields need no check of their own. */
const isRequest = (data: unknown): data is FrameRequest =>
  typeof data === "object" &&
  data !== null &&
  Reflect.get(data, "channel") === REVIEW_CHANNEL;

const currentPath = () => location.pathname + location.search + location.hash;
const pathOf = ({ pathname, search, hash }: URL) => pathname + search + hash;

/** The studio has another origin, so the page cannot read its document. */
function isInsidePage(): boolean {
  try {
    return window.parent.document !== undefined;
  } catch {
    return false;
  }
}

/**
 * The history of a frame is part of the tab's history. So a page only replaces
 * its own entry and reports where it went, and the studio adds the one entry
 * that Back needs. `history.back()` still works, because it moves the studio.
 */
function followLinks(report: (message: SiteReport) => void) {
  let last = currentPath();
  let clickedAt = -CLICK_MS;
  const isClicked = () => performance.now() - clickedAt < CLICK_MS;
  for (const type of ["pointerup", "keydown"] as const)
    window.addEventListener(
      type,
      (event) => {
        if (event.isTrusted) clickedAt = performance.now();
      },
      true,
    );

  function tell(path: string, how: "push" | "replace") {
    if (path === last) return;
    last = path;
    report({ type: "navigated", path, how });
  }
  /** Loads a page. A hash of the open page only moves it. */
  function load(url: URL) {
    tell(pathOf(url), isClicked() ? "push" : "replace");
    location.replace(url);
  }
  const leave = (url: URL) => report({ type: "outside", url: url.href });
  const isWeb = ({ protocol }: URL) => /^https?:$/.test(protocol);

  const replaceState = history.replaceState.bind(history);
  history.pushState = (...entry) => {
    replaceState(...entry);
    tell(currentPath(), isClicked() ? "push" : "replace");
  };
  history.replaceState = (...entry) => {
    replaceState(...entry);
    tell(currentPath(), "replace");
  };
  window.addEventListener("hashchange", () =>
    tell(currentPath(), isClicked() ? "push" : "replace"),
  );

  // Sees every way to open a page, such as `location.href = "/login"`. A browser
  // without this API has only the listener for clicks.
  const hasNavigation = "navigation" in window;
  if (hasNavigation)
    window.navigation.addEventListener("navigate", (event) => {
      const { navigationType: type, destination } = event;
      if (!event.cancelable || event.downloadRequest !== null) return;
      if (type !== "push" && type !== "replace") return;
      const url = new URL(destination.url);
      if (isWeb(url) && url.origin !== location.origin) {
        event.preventDefault();
        leave(url);
        return;
      }
      // A form can send data, and only the browser can do that again.
      if (type !== "push" || !isWeb(url) || event.formData) return;
      event.preventDefault();
      load(url);
    });
  // Runs last, so the app's own handlers and its router come first.
  window.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    // The reviewer asks for a tab or a window of its own.
    if (event.ctrlKey || event.metaKey || event.shiftKey) return;
    const link = event
      .composedPath()
      .find((node) => node instanceof HTMLAnchorElement);
    if (!link?.href || link.hasAttribute("download")) return;
    const url = new URL(link.href);
    const { target } = link;
    if (!isWeb(url)) {
      if (!/^(mailto|tel|sms):$/.test(url.protocol)) return;
      event.preventDefault();
      leave(url);
    } else if (url.origin !== location.origin) {
      event.preventDefault();
      leave(url);
    } else if (!target || target === "_self") {
      if (hasNavigation) return;
      event.preventDefault();
      load(url);
    } else if (target.startsWith("_")) {
      // "_top" would replace the studio, and "_blank" leaves the device.
      event.preventDefault();
      load(url);
    }
  });

  return {
    goTo(path: string) {
      if (!SITE_PAGE.test(path) || path === currentPath()) return;
      last = path;
      location.replace(location.origin + path);
    },
  };
}

function showTheme(
  { parent, attribute, values }: ThemeSwitch,
  theme: ColorScheme,
) {
  const wanted = values[theme];
  if (wanted === undefined) return;
  const classesOf = (value: string) => value.split(/\s+/).filter(Boolean);
  for (const element of document.querySelectorAll(parent)) {
    if (attribute !== "class") {
      if (element.getAttribute(attribute) !== wanted)
        element.setAttribute(attribute, wanted);
      continue;
    }
    const own = classesOf(wanted);
    const others = Object.values(values)
      .flatMap(classesOf)
      .filter((name) => !own.includes(name));
    element.classList.remove(...others);
    element.classList.add(...own);
  }
}

/** Follows the elements of one component while the page changes. */
function startFinder(report: (message: SiteReport) => void) {
  let file: string | null = null;
  let last = "";
  let timer = 0;
  function look() {
    if (file === null) return;
    const story = file;
    const elements = elementsOf((other) => isComponentOf(other, story), FOUND);
    const next = JSON.stringify(elements);
    if (next !== last) report({ type: "found", elements });
    last = next;
  }
  return {
    find(next: string | null) {
      file = next;
      last = "";
      clearInterval(timer);
      if (next === null) return;
      look();
      timer = window.setInterval(look, FIND_MS);
    },
  };
}
