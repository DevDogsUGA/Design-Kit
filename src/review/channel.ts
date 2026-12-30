/** Messages between the studio and a preview frame. */
import type { CheckIssue } from "./contract";
import {
  type ElementSpot,
  type FrameKey,
  type FramePart,
  type FrameReport,
  type FrameRequest,
  type PageChange,
  REVIEW_CHANNEL,
  type ReviewRect,
  STUDIO_KEYS,
} from "./frame-messages";
import type { PropValue } from "./props";
import { LONGEST_PATH, SITE_PAGE } from "./site";
import type { ReviewSource } from "../storybook/frame-elements";

const STORYBOOK_CHANNEL = "storybook-channel";

export type FrameMessage =
  /** The frame's script runs, so it can take requests. */
  | { kind: "ready" }
  | { kind: "proof-page"; page: number }
  /** Storybook's client runs, so it can take a story. */
  | { kind: "started" }
  | {
      kind: "prepared";
      storyId: string;
      initialArgs: unknown;
      argTypes: unknown;
      /** The story asks axe not to run. */
      skipsAxe: boolean;
    }
  /** Comes after "prepared". `isOff` when only a person starts axe. */
  | { kind: "axe"; isInstalled: boolean; isOff: boolean }
  /** A story starts to render, for the first time or again. */
  | { kind: "loading"; storyId: string }
  | { kind: "rendered"; storyId: string | null }
  /**
   * Vite replaced a file while the play function ran, so Storybook stopped the
   * story. It sends no "finished" for it.
   */
  | { kind: "aborted"; storyId: string }
  /** A file changed that the page has loaded. */
  | { kind: "updated" }
  /**
   * The story or its play function failed. Storybook shows an error inside the
   * frame. Only a failure that `isLast` has no "finished" after it.
   */
  | { kind: "failed"; issue: CheckIssue; isLast: boolean }
  /**
   * The play function and axe are done. `issues` has only what axe found, and
   * is null when axe did not run.
   */
  | { kind: "finished"; storyId: string; issues: CheckIssue[] | null }
  | { kind: "content"; rect: ReviewRect }
  /** An image or another file of the story did not load. Only a text to show. */
  | { kind: "unloaded"; address: string }
  | {
      kind: "wheel";
      x: number;
      y: number;
      deltaX: number;
      deltaY: number;
      zoom: boolean;
      shift: boolean;
    }
  | { kind: "key"; key: FrameKey }
  | { kind: "report"; report: FrameReport }
  | SiteMessage;

/** From a page of the site. A path always belongs to the site itself. */
export type SiteMessage =
  | { kind: "arrived"; path: string; isRestored: boolean }
  | {
      kind: "navigated";
      path: string;
      how: PageChange;
      isWaiting: boolean;
    }
  /** `url` is only a text to show. */
  | { kind: "outside"; url: string }
  | { kind: "found"; elements: { path: string; name: string }[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasNumbers<Key extends string>(
  value: Record<string, unknown>,
  keys: readonly Key[],
): value is Record<Key, number> {
  return keys.every((key) => Number.isFinite(value[key]));
}

/** Reads a message event's data. Returns null for a message of any other kind. */
export function readMessage(data: unknown): FrameMessage | null {
  if (isRecord(data) && data.channel === REVIEW_CHANNEL) return readFrame(data);
  let parsed: unknown = data;
  if (typeof data === "string") {
    try {
      parsed = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!isRecord(parsed) || parsed.key !== STORYBOOK_CHANNEL) return null;
  const { event } = parsed;
  if (!isRecord(event) || !Array.isArray(event.args)) return null;
  const first: unknown = event.args[0];
  switch (event.type) {
    case "previewInitialized":
      return { kind: "started" };
    case "storyPrepared":
      return isRecord(first) && typeof first.id === "string"
        ? {
            kind: "prepared",
            storyId: first.id,
            initialArgs: first.initialArgs,
            argTypes: first.argTypes,
            skipsAxe: skipsAxe(first.parameters),
          }
        : null;
    case "globalsUpdated":
      return readAxeGlobals(first);
    case "storyRenderPhaseChanged": {
      if (!isRecord(first) || typeof first.storyId !== "string") return null;
      const { newPhase, storyId } = first;
      if (newPhase === "loading" || newPhase === "aborted")
        return { kind: newPhase, storyId };
      // The story shows before its play function, which can take long.
      return newPhase === "playing" ? { kind: "rendered", storyId } : null;
    }
    case "storyRendered":
    case "docsRendered":
      return {
        kind: "rendered",
        storyId: typeof first === "string" ? first : null,
      };
    // Its own status can be "success" after an error, so only the failures
    // before it and the reports count.
    case "storyFinished":
      return isRecord(first) && typeof first.storyId === "string"
        ? {
            kind: "finished",
            storyId: first.storyId,
            issues: readReports(first.reporters),
          }
        : null;
    case "playFunctionThrewException":
      return failed("play", first, "The play function failed.");
    case "unhandledErrorsWhilePlaying":
      return failed(
        "play",
        Array.isArray(first) ? first[0] : null,
        "The story threw an error while its play function ran.",
      );
    case "storyErrored":
    case "storyThrewException":
      return failed("error", first, "The story threw an error.");
    case "storyMissing":
    case "configError":
      return {
        ...failed("error", null, "Storybook could not load this story."),
        isLast: true,
      };
    default:
      return null;
  }
}

function skipsAxe(parameters: unknown): boolean {
  if (!isRecord(parameters) || !isRecord(parameters.a11y)) return false;
  const { test, disable } = parameters.a11y;
  return test === "off" || disable === true;
}

/**
 * The accessibility addon adds a global with its own name. Storybook sends a
 * value once and puts a marker text in its other places, so only the first one
 * is an object. The story's own value counts before the project's.
 */
function readAxeGlobals(data: unknown): FrameMessage | null {
  if (!isRecord(data) || !isRecord(data.globals)) return null;
  const own = [data.storyGlobals, data.userGlobals, data.globals]
    .map((globals) => (isRecord(globals) ? globals.a11y : undefined))
    .find(isRecord);
  return {
    kind: "axe",
    isInstalled: Object.hasOwn(data.globals, "a11y"),
    isOff: own?.manual === true,
  };
}

/** Storybook colors its messages for a terminal. */
const COLORS = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const LONGEST = 600;

function failed(
  rule: "play" | "error",
  error: unknown,
  fallback: string,
): FrameMessage & { kind: "failed" } {
  const said = isRecord(error) ? (error.message ?? error.title) : null;
  const text = typeof said === "string" ? said.replace(COLORS, "").trim() : "";
  return {
    kind: "failed",
    issue: { rule, text: text.slice(0, LONGEST) || fallback },
    isLast: false,
  };
}

/**
 * What the accessibility addon found, with one issue for each rule. Storybook
 * replaces a value that it already sent with a marker text, so every field can
 * be missing.
 */
function readReports(reporters: unknown): CheckIssue[] | null {
  const reports = Array.isArray(reporters) ? reporters : [];
  const report = reports.find(
    (value: unknown) => isRecord(value) && value.type === "a11y",
  );
  if (!isRecord(report) || !isRecord(report.result)) return null;
  const { violations, error } = report.result;
  if (!Array.isArray(violations))
    return error === undefined
      ? null
      : [{ rule: "axe", text: "axe could not check this story." }];
  return violations.flatMap((violation: unknown): CheckIssue[] => {
    if (!isRecord(violation) || typeof violation.id !== "string") return [];
    const { id, help } = violation;
    const nodes = Array.isArray(violation.nodes) ? violation.nodes : [];
    const node = nodes.find(isRecord);
    const text =
      contrastOf(node) ?? (typeof help === "string" ? help : `axe rule ${id}`);
    // The last selector is inside a shadow root when there are several.
    const target: unknown = Array.isArray(node?.target)
      ? node.target.flat().at(-1)
      : undefined;
    return [
      {
        rule: id,
        text: nodes.length > 1 ? `${text} (${nodes.length} elements)` : text,
        ...(typeof target === "string" ? { target } : {}),
      },
    ];
  });
}

function contrastOf(node: Record<string, unknown> | undefined): string | null {
  const checks = Array.isArray(node?.any) ? node.any : [];
  const check = checks.find(
    (value: unknown) => isRecord(value) && value.id === "color-contrast",
  );
  if (!isRecord(check) || !isRecord(check.data)) return null;
  const { contrastRatio, expectedContrastRatio } = check.data;
  return typeof contrastRatio === "number" &&
    typeof expectedContrastRatio === "string"
    ? `Text contrast is ${contrastRatio}:1 and needs ${expectedContrastRatio}`
    : null;
}

function readFrame(data: Record<string, unknown>): FrameMessage | null {
  switch (data.type) {
    case "ready":
    case "updated":
      return { kind: data.type };
    case "proof-page": {
      const { page } = data;
      return typeof page === "number" && Number.isSafeInteger(page) && page >= 0
        ? { kind: "proof-page", page }
        : null;
    }
    case "content": {
      const { rect } = data;
      if (!isRecord(rect)) return null;
      if (!hasNumbers(rect, ["x", "y", "width", "height"])) return null;
      return { kind: "content", rect };
    }
    case "unloaded": {
      const { address } = data;
      return typeof address === "string"
        ? { kind: "unloaded", address: shorten(address) }
        : null;
    }
    case "wheel": {
      if (!hasNumbers(data, ["x", "y", "deltaX", "deltaY"])) return null;
      const { x, y, deltaX, deltaY } = data;
      return {
        kind: "wheel",
        ...{ x, y, deltaX, deltaY },
        zoom: Reflect.get(data, "zoom") === true,
        shift: Reflect.get(data, "shift") === true,
      };
    }
    case "key": {
      const key = readKey(data);
      return key && { kind: "key", key };
    }
    case "arrived": {
      const path = readPath(data.path);
      const isRestored = data.isRestored === true;
      return path === null ? null : { kind: "arrived", path, isRestored };
    }
    case "navigated": {
      const path = readPath(data.path);
      const how =
        data.how === "push" || data.how === "restore" ? data.how : "replace";
      const isWaiting = data.isWaiting === true;
      return path === null ? null : { kind: "navigated", path, how, isWaiting };
    }
    case "outside": {
      const url = readOutside(data.url);
      return url === null ? null : { kind: "outside", url };
    }
    case "found":
      return { kind: "found", elements: listOf(data.elements, readFound) };
    default: {
      const report = readReport(data);
      return report && { kind: "report", report };
    }
  }
}

const LONGEST_URL = 300;
const shorten = (url: string): string =>
  url.length > LONGEST_URL ? `${url.slice(0, LONGEST_URL)}…` : url;

const readPath = (path: unknown): string | null =>
  typeof path === "string" &&
  path.length <= LONGEST_PATH &&
  SITE_PAGE.test(path)
    ? path
    : null;

function readOutside(url: unknown): string | null {
  if (typeof url !== "string" || !URL.canParse(url)) return null;
  const { protocol, href } = new URL(url);
  if (!/^(https?|mailto|tel|sms):$/.test(protocol)) return null;
  return shorten(href);
}

function readFound(value: unknown): { path: string; name: string } | null {
  if (!isRecord(value) || !hasTexts(value, ["path", "name"])) return null;
  return { path: value.path, name: value.name };
}

function readKey(data: Record<string, unknown>): FrameKey | null {
  const { event, key } = data;
  if (event === "blur") return { type: "key", event };
  if (event !== "keydown" && event !== "keyup") return null;
  if (typeof key !== "string") return null;
  // The page has the same list, but a script of the app can send any key.
  if (!STUDIO_KEYS.includes(key.toLowerCase())) return null;
  return {
    ...{ type: "key", event, key },
    ctrlKey: data.ctrlKey === true,
    metaKey: data.metaKey === true,
    altKey: data.altKey === true,
    repeat: data.repeat === true,
  };
}

function readRect(value: unknown): ReviewRect | null {
  if (!isRecord(value)) return null;
  if (!hasNumbers(value, ["x", "y", "width", "height"])) return null;
  const { x, y, width, height } = value;
  return { x, y, width, height };
}

function hasTexts<Key extends string>(
  value: Record<string, unknown>,
  keys: readonly Key[],
): value is Record<Key, string> {
  return keys.every((key) => typeof value[key] === "string");
}

/** The items that `read` accepts. */
const listOf = <T>(value: unknown, read: (one: unknown) => T | null): T[] =>
  Array.isArray(value)
    ? value.flatMap((one: unknown) => {
        const item = read(one);
        return item === null ? [] : [item];
      })
    : [];

function readSpot(value: unknown): ElementSpot | null {
  if (!isRecord(value) || typeof value.id !== "string") return null;
  const { id, rect, shown } = value;
  return { id, rect: readRect(rect), shown: readRect(shown) };
}

function readPart(value: unknown): FramePart | null {
  if (!isRecord(value) || !hasTexts(value, ["file", "path", "name"]))
    return null;
  const { file, path, name } = value;
  const component = Reflect.get(value, "component");
  return {
    ...{ file, path, name },
    component: typeof component === "string" ? component : null,
  };
}

/**
 * True for a click or its pick in a story that the frame no longer shows. A pick
 * can come late, because the page first reads the source of the element.
 */
export const isLatePick = (
  report: FrameReport,
  /** The story that the studio wants, and the one that has rendered. */
  { wanted, rendered }: { wanted: string; rendered: string | null },
): boolean =>
  (report.type === "click" || report.type === "pick") &&
  (rendered !== wanted ||
    (report.storyId !== null && report.storyId !== wanted));

/** What a frame says about its elements. */
function readReport(data: Record<string, unknown>): FrameReport | null {
  switch (data.type) {
    case "escape":
      return { type: "escape" };
    case "pins":
      return { type: "pins", pins: listOf(data.pins, readSpot) };
    case "hover": {
      const { element } = data;
      if (!isRecord(element)) return { type: "hover", element: null };
      const { name, component } = element;
      const rect = readRect(element.rect);
      if (typeof name !== "string" || !rect) return null;
      return {
        type: "hover",
        element: {
          ...{ name, rect },
          component: typeof component === "string" ? component : null,
        },
      };
    }
    case "click": {
      const { pick, storyId } = data;
      if (typeof pick !== "string" || !hasNumbers(data, ["at"])) return null;
      return {
        ...{ type: "click", pick, at: data.at },
        storyId: typeof storyId === "string" ? storyId : null,
      };
    }
    case "lost": {
      const { pick } = data;
      return typeof pick === "string" ? { type: "lost", pick } : null;
    }
    case "pick": {
      const { pick, element, point } = data;
      if (typeof pick !== "string") return null;
      if (!isRecord(element) || !isRecord(point)) return null;
      if (!hasTexts(element, ["name", "path", "text", "html"])) return null;
      if (!hasNumbers(point, ["x", "y"])) return null;
      const rect = readRect(Reflect.get(element, "rect"));
      if (!rect) return null;
      const { name, path, text, html } = element;
      return {
        ...{ type: "pick", pick },
        storyId: typeof data.storyId === "string" ? data.storyId : null,
        element: {
          ...{ name, path, text, html, rect },
          sources: listOf(Reflect.get(element, "sources"), readSource),
        },
        parts: listOf(data.parts, readPart),
        point: { x: point.x, y: point.y },
        isKeyboard: data.isKeyboard === true,
      };
    }
    default:
      return null;
  }
}

function readSource(value: unknown): ReviewSource | null {
  if (!isRecord(value) || typeof value.file !== "string") return null;
  if (!hasNumbers(value, ["line"])) return null;
  const file: unknown = Reflect.get(value, "file");
  const component: unknown = Reflect.get(value, "component");
  if (typeof file !== "string") return null;
  return {
    ...(typeof component === "string" ? { component } : {}),
    file,
    line: value.line,
  };
}

export type StorybookRequest =
  | {
      type: "setCurrentStory";
      storyId: string;
      viewMode: "story" | "docs";
    }
  | {
      type: "updateStoryArgs";
      storyId: string;
      updatedArgs: Record<string, PropValue>;
    }
  | { type: "resetStoryArgs"; storyId: string; argNames: string[] }
  /** Renders the story again, with its play function and axe. */
  | { type: "forceRemount"; storyId: string };

/** Storybook reads its messages as JSON text. */
export function storybookMessage({ type, ...arg }: StorybookRequest): string {
  return JSON.stringify({
    key: STORYBOOK_CHANNEL,
    event: { type, args: [arg], from: "design-kit-review" },
  });
}

export const frameMessage = (request: FrameRequest) => ({
  channel: REVIEW_CHANNEL,
  ...request,
});
