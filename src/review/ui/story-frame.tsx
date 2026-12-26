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
import type { ReviewRect } from "../frame-messages";
import type { PropValue } from "../props";

/** Space around the content, for focus rings and shadows. */
const MARGIN = 24;
const SMALLEST = 240;
/** Time for a loaded page to render its story before it is loaded again. */
const RETRY_MS = 8000;
const RETRIES = 4;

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

/**
 * One story in a page of the app's Storybook, at the real size of a device. The
 * address of the page is set once: a new `src` would add an entry to the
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
  onPrepared,
  onSize,
}: {
  storybook: string;
  storyId: string;
  viewMode: "story" | "docs";
  /** Null when the app has one color scheme. */
  theme: ColorScheme | null;
  device: Size;
  title: string;
  /** Props that the user changed. */
  args: Record<string, PropValue>;
  onPrepared: (message: FrameMessage & { kind: "prepared" }) => void;
  onSize: (size: Size) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [src] = useState(() => {
    const url = new URL("/iframe.html", storybook);
    url.searchParams.set("viewMode", viewMode);
    url.searchParams.set("id", storyId);
    if (theme) url.searchParams.set("globals", `theme:${theme}`);
    return url.href;
  });
  const [hasStarted, setStarted] = useState(false);
  /** Each page is a new element, so it adds no entry to the history. */
  const [page, setPage] = useState(0);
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
  const shown = useRef(storyId);
  /** Props that were sent for each story, to reset those that are gone. */
  const sent = useRef(new Map<string, Set<string>>());

  const post = (message: string | typeof watchContent) =>
    frame.current?.contentWindow?.postMessage(message, storybook);
  const ask = (request: StorybookRequest) => post(storybookMessage(request));

  function sendArgs() {
    const before = sent.current.get(storyId) ?? new Set();
    const gone = [...before].filter((name) => !Object.hasOwn(args, name));
    if (gone.length > 0)
      ask({ type: "resetStoryArgs", storyId, argNames: gone });
    const names = Object.keys(args);
    if (names.length > 0)
      ask({ type: "updateStoryArgs", storyId, updatedArgs: args });
    sent.current.set(storyId, new Set(names));
  }

  function receive(event: MessageEvent) {
    const node = frame.current;
    if (!node || event.source !== node.contentWindow) return;
    if (event.origin !== storybook) return;
    const message = readMessage(event.data);
    switch (message?.kind) {
      case "started":
        setStarted(true);
        if (shown.current !== storyId) {
          shown.current = storyId;
          ask({ type: "setCurrentStory", storyId, viewMode });
        }
        break;
      case "prepared":
        // The page works, so a slow story needs time and not another load.
        clearTimeout(retry.current);
        if (message.storyId !== storyId) break;
        onPrepared(message);
        sendArgs();
        break;
      case "rendered":
        if (message.storyId !== null && message.storyId !== storyId) break;
        clearTimeout(retry.current);
        setRendered(storyId);
        post(watchContent);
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
    shown.current = new URL(src).searchParams.get("id") ?? storyId;
    setStarted(false);
    setRendered(null);
    setPage((count) => count + 1);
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
    if (!hasStarted || shown.current === storyId) return;
    shown.current = storyId;
    ask({ type: "setCurrentStory", storyId, viewMode });
  });
  const values = JSON.stringify(args);
  const firstValues = useRef(values);
  useEffect(() => {
    // Before the story renders, "prepared" sends them.
    if (rendered !== storyId || values === firstValues.current) return;
    firstValues.current = values;
    sendArgs();
  });

  const area = crop(content?.rect ?? null, device);
  const { width, height } = area;
  useLayoutEffect(() => onSize({ width, height }), [width, height]);
  return (
    <div
      className="preview"
      style={{ width, height }}
      data-loading={rendered === storyId || attempt >= RETRIES ? undefined : ""}
    >
      <iframe
        key={page}
        ref={frame}
        onLoad={handleLoad}
        src={src}
        title={title}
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
