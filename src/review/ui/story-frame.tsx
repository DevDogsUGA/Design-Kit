import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ColorScheme } from "../../theme/types";
import type { Size } from "../arrange";
import {
  type FrameMessage,
  readMessage,
  storybookMessage,
  type StorybookRequest,
  watchContent,
} from "../channel";
import type { CheckIssue } from "../contract";
import type { ReviewRect } from "../frame-messages";
import type { PropValue } from "../props";

/** Space around the content, for focus rings and shadows. */
const MARGIN = 24;
const SMALLEST = 240;
/** Time for a loaded page to render its story before it is loaded again. */
const RETRY_MS = 8000;
const RETRIES = 4;
/** The server can read an edit before Vite sends it to the previews. */
const UPDATE_MS = 5000;
const NO_ARGS = {};

/** The part of the device to show, or all of it before the first message. */
function crop(rect: ReviewRect | null, device: Size): ReviewRect {
  if (!rect) return { x: 0, y: 0, ...device };
  // The space is the same on both sides, also when the content is near an edge.
  const sides = Math.min(MARGIN, rect.x) * 2;
  const ends = Math.min(MARGIN, rect.y) * 2;
  const width = Math.min(device.width, Math.max(SMALLEST, rect.width + sides));
  const height = Math.min(device.height, rect.height + ends);
  const place = (start: number, size: number, shown: number, all: number) =>
    Math.max(0, Math.min(all - shown, start + (size - shown) / 2));
  return {
    x: place(rect.x, rect.width, width, device.width),
    y: place(rect.y, rect.height, height, device.height),
    width,
    height,
  };
}

/** What a frame shows of a story with its original props. */
export interface Preview {
  storyId: string;
  /** `ItemReview.source` when the story began to render. */
  source: string | null;
  /** False when Storybook shows an error, or nothing at all. */
  hasRendered: boolean;
}

/** What Storybook found in a story with its original props. */
export interface StoryResult {
  storyId: string;
  /** `ItemReview.source` when the story began to render. */
  source: string;
  issues: CheckIssue[];
  /**
   * "missing" when the Storybook has no accessibility addon. "silent" when it
   * has one, the story did not turn it off, and no report came. The story can
   * then have problems that nobody saw.
   */
  axe: "done" | "missing" | "silent";
}

/** A failed play function also shows as an error of the story. */
function addFailure(before: CheckIssue[], issue: CheckIssue): CheckIssue[] {
  const isKnown = before.some(
    ({ rule }) => rule === issue.rule || rule === "play",
  );
  return isKnown ? before : [...before, issue];
}

/**
 * One story in a page of the app's Storybook, at the real size of a device. The
 * address of an element is set once: a new `src` would add an entry to the
 * browser's history, so another story is sent as a message.
 */
export function StoryFrame({
  storybook,
  storyId,
  viewMode,
  theme,
  device,
  title,
  args,
  source,
  needsCheck = false,
  reload = 0,
  isHidden = false,
  onPrepared,
  onSize,
  onShow,
  onResult,
}: {
  storybook: string;
  storyId: string;
  viewMode: "story" | "docs";
  /** Null when the app has one color scheme. */
  theme: ColorScheme | null;
  device: Size;
  title: string;
  /** Props that the user changed. Null always shows the original ones. */
  args: Record<string, PropValue> | null;
  /** `ItemReview.source` now. Null until the server's first answer. */
  source: string | null;
  /**
   * True when the server has no result for this story. When it becomes true
   * again, the story renders again.
   */
  needsCheck?: boolean;
  /** Another number loads the page again. */
  reload?: number;
  /** Keeps the keyboard out of a frame that nobody sees. */
  isHidden?: boolean;
  onPrepared?: (message: FrameMessage & { kind: "prepared" }) => void;
  onSize?: (size: Size) => void;
  /** Null while the frame shows nothing current. */
  onShow?: (preview: Preview | null) => void;
  onResult: (result: StoryResult) => void;
}) {
  const props = args ?? NO_ARGS;
  const frame = useRef<HTMLIFrameElement>(null);
  function addressNow(): string {
    const url = new URL("/iframe.html", storybook);
    url.searchParams.set("viewMode", viewMode);
    url.searchParams.set("id", storyId);
    if (theme) url.searchParams.set("globals", `theme:${theme}`);
    return url.href;
  }
  /** Each page is a new element, so it adds no entry to the history. */
  const [page, setPage] = useState(() => ({ number: 0, src: addressNow() }));
  const [hasStarted, setStarted] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retry = useRef(0);
  /** The element whose page has loaded. */
  const loaded = useRef<HTMLIFrameElement | null>(null);
  /** The story whose content `rect` describes. */
  const [content, setContent] = useState<{
    storyId: string;
    rect: ReviewRect;
  } | null>(null);
  const [rendered, setRendered] = useState<string | null>(null);
  /** Set when a render ends, and null from the start of the next one. */
  const [preview, setPreview] = useState<Preview | null>(null);
  const shown = useRef(storyId);
  /** Props that were sent for each story, to reset those that are gone. */
  const sent = useRef(new Map<string, Set<string>>());
  /** Stories whose page showed other props since it opened them. */
  const edited = useRef(new Set<string>());
  /** What went wrong since the story started to render. */
  const failures = useRef<CheckIssue[]>([]);
  const skipsAxe = useRef(false);
  /** Null until Storybook says it. */
  const addon = useRef<{ isInstalled: boolean; isOff: boolean } | null>(null);
  /** The story that sent a result, so it can render again for a new one. */
  const reported = useRef<string | null>(null);
  /** The source when the story began to render. Null when nobody knows it. */
  const renderedSource = useRef(source);
  const sourceChangedAt = useRef(0);

  const post = (message: string | typeof watchContent) =>
    frame.current?.contentWindow?.postMessage(message, storybook);
  const ask = (request: StorybookRequest) => post(storybookMessage(request));

  function sendArgs() {
    const before = sent.current.get(storyId) ?? new Set();
    const gone = [...before].filter((name) => !Object.hasOwn(props, name));
    if (gone.length > 0)
      ask({ type: "resetStoryArgs", storyId, argNames: gone });
    const names = Object.keys(props);
    if (names.length > 0) {
      ask({ type: "updateStoryArgs", storyId, updatedArgs: props });
      edited.current.add(storyId);
    }
    sent.current.set(storyId, new Set(names));
  }
  function showStory() {
    shown.current = storyId;
    begin();
    // It opens with the props that it has now.
    edited.current.delete(storyId);
    ask({ type: "setCurrentStory", storyId, viewMode });
  }
  function begin() {
    failures.current = [];
    renderedSource.current = source;
    setPreview(null);
  }
  function renderAgain() {
    reported.current = null;
    // Storybook renders a docs page again only when it loads.
    if (viewMode === "docs") {
      openAgain();
      return;
    }
    begin();
    ask({ type: "forceRemount", storyId });
  }
  const isEdited = () =>
    edited.current.has(storyId) || Object.keys(props).length > 0;
  /** Axe and the play function did not see the original props after an edit. */
  function report(issues: CheckIssue[] | null) {
    if (isEdited()) return;
    // The code changed while the story ran, so nobody knows what this is about.
    if (renderedSource.current !== source) {
      renderAgain();
      return;
    }
    reported.current = storyId;
    if (source === null) return;
    const found = [...failures.current, ...(issues ?? [])];
    // A story with a failure does not pass, whatever axe says.
    const isDone = issues !== null || found.length > 0 || viewMode === "docs";
    const isOff = skipsAxe.current || addon.current?.isOff === true;
    const isMissing = addon.current?.isInstalled === false;
    const axe = isDone || isOff ? "done" : isMissing ? "missing" : "silent";
    onResult({ storyId, source, issues: found, axe });
  }
  function markRendered() {
    clearTimeout(retry.current);
    setRendered(storyId);
    setAttempt(0);
    if (!isEdited())
      setPreview({
        storyId,
        source: renderedSource.current,
        // A story whose play function failed is still on the page.
        hasRendered: failures.current.every(({ rule }) => rule !== "error"),
      });
    post(watchContent);
  }

  function receive(event: MessageEvent) {
    const node = frame.current;
    if (!node || event.source !== node.contentWindow) return;
    if (event.origin !== storybook) return;
    const message = readMessage(event.data);
    switch (message?.kind) {
      case "started":
        setStarted(true);
        if (shown.current !== storyId) showStory();
        break;
      case "prepared":
        // The page works, so a slow story needs time and not another load.
        clearTimeout(retry.current);
        if (message.storyId !== storyId) break;
        skipsAxe.current = message.skipsAxe;
        onPrepared?.(message);
        sendArgs();
        break;
      case "axe":
        addon.current = message;
        break;
      case "loading":
        if (message.storyId === storyId) begin();
        break;
      case "rendered":
        if (message.storyId !== null && message.storyId !== storyId) break;
        markRendered();
        // A docs page runs no play function and no axe.
        if (viewMode === "docs") report(null);
        break;
      case "failed":
        // Storybook does not say which story, and only one is on the page.
        failures.current = addFailure(failures.current, message.issue);
        markRendered();
        if (message.isLast || viewMode === "docs") report(null);
        break;
      case "aborted":
        if (message.storyId === storyId) ask({ type: "forceRemount", storyId });
        break;
      case "updated":
        if (Date.now() - sourceChangedAt.current > UPDATE_MS) break;
        // The last render can have the code from before this update.
        renderedSource.current = null;
        setPreview(null);
        if (reported.current === storyId) renderAgain();
        break;
      case "finished":
        if (viewMode === "story" && message.storyId === storyId)
          report(message.issues);
        break;
      case "ready":
        if (rendered === storyId) post(watchContent);
        break;
      case "content":
        if (rendered === storyId) setContent({ storyId, rect: message.rect });
        break;
      case "wheel": {
        // The canvas handles it as if the pointer were over the canvas.
        const box = node.getBoundingClientRect();
        const zoom = box.width / node.offsetWidth;
        node.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            clientX: box.left + message.x * zoom,
            clientY: box.top + message.y * zoom,
            deltaX: message.deltaX,
            deltaY: message.deltaY,
            ctrlKey: message.zoom,
            shiftKey: message.shift,
          }),
        );
        break;
      }
    }
  }
  const latest = useRef(receive);
  useLayoutEffect(() => {
    latest.current = receive;
  });
  useEffect(() => {
    const listen = (event: MessageEvent) => latest.current(event);
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, []);

  function openAgain() {
    clearTimeout(retry.current);
    sent.current.clear();
    edited.current.clear();
    begin();
    reported.current = null;
    // Storybook reloads its page when another story interrupts a render. A page
    // that opened at the first story again would be interrupted again.
    shown.current = storyId;
    setStarted(false);
    setRendered(null);
    setPage({ number: page.number + 1, src: addressNow() });
  }
  function handleLoad() {
    clearTimeout(retry.current);
    // Vite reloads a page after an edit to Storybook's config, and a story can
    // open another page. The new page has another referrer, so neither its
    // script nor Storybook would find the studio.
    if (loaded.current === frame.current) {
      openAgain();
      return;
    }
    loaded.current = frame.current;
    // On a first start Vite can replace its files while the page loads them. The
    // page then stays empty, and Storybook sends no message about it.
    if (rendered !== null || attempt >= RETRIES) return;
    retry.current = window.setTimeout(() => {
      setAttempt(attempt + 1);
      openAgain();
    }, RETRY_MS);
  }
  useEffect(() => () => clearTimeout(retry.current), []);

  useEffect(() => {
    if (hasStarted && shown.current !== storyId) showStory();
  });
  const neededCheck = useRef(needsCheck);
  const knownSource = useRef(source);
  useEffect(() => {
    if (knownSource.current !== source) sourceChangedAt.current = Date.now();
    knownSource.current = source;
    const isNew =
      renderedSource.current !== source || (needsCheck && !neededCheck.current);
    neededCheck.current = needsCheck;
    // A story that still runs renders again when it ends.
    if (isNew && reported.current === storyId) renderAgain();
  }, [needsCheck, source]);
  const isOriginal = args === null;
  useEffect(() => {
    // A reset leaves what the story did with the other props.
    if (isOriginal && edited.current.size > 0) openAgain();
  }, [isOriginal]);
  const loadedFor = useRef(reload);
  useEffect(() => {
    if (loadedFor.current === reload) return;
    loadedFor.current = reload;
    openAgain();
  }, [reload]);
  const values = JSON.stringify(props);
  const firstValues = useRef(values);
  useEffect(() => {
    // Before the story renders, "prepared" sends them.
    if (rendered !== storyId || values === firstValues.current) return;
    firstValues.current = values;
    sendArgs();
  });

  const area = crop(content?.rect ?? null, device);
  const { width, height } = area;
  useLayoutEffect(() => onSize?.({ width, height }), [width, height]);
  const isOn = rendered === storyId;
  const hasGivenUp = !isOn && attempt >= RETRIES;
  useLayoutEffect(() => {
    if (preview?.storyId === storyId && preview.source === source)
      onShow?.(preview);
    else if (hasGivenUp) onShow?.({ storyId, source, hasRendered: false });
    return () => onShow?.(null);
  }, [preview, storyId, source, hasGivenUp]);
  return (
    <div
      className="preview"
      style={{ width, height }}
      data-loading={isOn || hasGivenUp ? undefined : ""}
    >
      <iframe
        key={page.number}
        ref={frame}
        onLoad={handleLoad}
        src={page.src}
        title={title}
        tabIndex={isHidden ? -1 : undefined}
        // Without "allow-top-navigation", no link in a story replaces the studio.
        sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads"
        allow="clipboard-read; clipboard-write; fullscreen"
        // Storybook sends its messages to the origin of the referrer.
        referrerPolicy="origin"
        style={{
          width: device.width,
          height: device.height,
          transform: `translate(${-area.x}px, ${-area.y}px)`,
        }}
      />
    </div>
  );
}
