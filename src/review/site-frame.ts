/**
 * Runs inside each page of the site preview, before the app's own code. It
 * answers the review studio, which is a page on another port. The server that
 * adds this script lets only the studio put the page into a frame.
 */
import { canChange, elementsOf } from "../storybook/frame-elements";
import { startInspector } from "../storybook/frame-inspect";
import { sendKeys } from "../storybook/frame-keys";
import { sendWheel } from "../storybook/frame-wheel";
import type { ColorScheme } from "../theme/types";
import {
  type FrameRequest,
  type PageChange,
  REVIEW_CHANNEL,
  type SiteReport,
} from "./frame-messages";
import { SITE_PAGE, type ThemeSwitch } from "./site";
import { isComponentOf } from "./story-file";

/** A page that opens this long after a click still belongs to the click. */
const CLICK_MS = 5000;
/** The studio answers sooner than this, unless its tab is busy. */
const ANSWER_MS = 500;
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
        if (theme) setTheme(theme, request.theme);
        break;
      case "find":
        finder.find(request.file);
        break;
    }
  });
  const [entry] = performance.getEntriesByType("navigation");
  report({
    ...{ type: "arrived", path: currentPath() },
    isRestored:
      entry instanceof PerformanceNavigationTiming &&
      entry.type === "back_forward",
  });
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

  function tell(path: string, how: PageChange, isWaiting = false) {
    if (path === last) return;
    last = path;
    report({ type: "navigated", path, how, isWaiting });
  }
  let leaving = 0;
  /**
   * Loads a page. A hash of the open page only moves it. The studio adds its
   * history entry first, so the entry before it keeps the address of this page.
   * A message of a page that is gone also has no source, so nobody could tell
   * which frame sent it.
   */
  function load(url: URL) {
    const path = pathOf(url);
    clearTimeout(leaving);
    if (path === last) {
      location.replace(url);
      return;
    }
    tell(path, isClicked() ? "push" : "replace", true);
    leaving = window.setTimeout(() => location.replace(url), ANSWER_MS);
  }
  const leave = (url: URL) => report({ type: "outside", url: url.href });
  const isWeb = ({ protocol }: URL) => /^https?:$/.test(protocol);

  const replaceState = history.replaceState.bind(history);
  /**
   * A page that is about to leave can save something under its old address. The
   * studio knows by then where the page goes, and must not hear the old one.
   */
  function change(
    entry: Parameters<History["replaceState"]>,
    how: () => PageChange,
  ) {
    const before = currentPath();
    replaceState(...entry);
    if (currentPath() !== before) tell(currentPath(), how());
  }
  history.pushState = (...entry) =>
    change(entry, () => (isClicked() ? "push" : "replace"));
  history.replaceState = (...entry) => change(entry, () => "replace");
  window.addEventListener("hashchange", () =>
    tell(currentPath(), isClicked() ? "push" : "replace"),
  );

  let isRestoring = false;
  window.addEventListener("popstate", () => {
    if (isRestoring) tell(currentPath(), "restore");
    isRestoring = false;
  });

  // Sees every way to open a page, such as `location.href = "/login"`. A browser
  // without this API has only the listener for clicks.
  const hasNavigation = "navigation" in window;
  if (hasNavigation)
    window.navigation.addEventListener("navigate", (event) => {
      const { navigationType: type, destination } = event;
      isRestoring = type === "traverse";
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
      if (!SITE_PAGE.test(path)) return;
      clearTimeout(leaving);
      if (path === currentPath()) return;
      last = path;
      location.replace(location.origin + path);
    },
  };
}

const LOOK_MS = 50;
/** A page without React has no better sign. */
const NO_REACT_MS = 1000;
let themeTimer = 0;

function setTheme(themes: ThemeSwitch, theme: ColorScheme) {
  clearTimeout(themeTimer);
  const start = performance.now();
  function look() {
    const element = document.querySelector(themes.parent);
    const isLate =
      document.readyState === "complete" &&
      performance.now() - start > NO_REACT_MS;
    if (element && (canChange(element) || isLate)) showTheme(themes, theme);
    else themeTimer = window.setTimeout(look, LOOK_MS);
  }
  look();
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
    // An empty attribute would be a change too.
    for (const name of others)
      if (element.classList.contains(name)) element.classList.remove(name);
    for (const name of own) element.classList.add(name);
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
