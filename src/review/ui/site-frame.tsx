/** One page of the app's site, in a frame with the size of a device. */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ColorScheme } from "../../theme/types";
import { frameMessage, readMessage } from "../channel";
import type { FrameRequest, TrackedElement } from "../frame-messages";
import type { Device, ReviewProject } from "../project";
import { pressKey, turnWheel } from "./frame-input";
import type { FrameTools } from "./story-frame";

/** An app can change its address many times while someone types. */
const FOLLOW_MS = 120;
/** A change this soon after the studio opened a page is the page's own. */
const ANSWER_MS = 5000;
/** A page that needs longer to open gets the next address anyway. */
const VISIT_MS = 3000;

/** Another hash opens no page. */
const withoutHash = (path: string) => path.split("#", 1)[0];

type Found = readonly Omit<TrackedElement, "id">[];

export interface PageMove {
  /** The path that the frame should have shown. */
  from: string;
  to: string;
  how: "push" | "replace";
  /** The studio opened a page here, and the page went on by itself. */
  isAnswer: boolean;
}

export function SiteFrame({
  origin,
  path,
  theme,
  device,
  size,
  title,
  wanted,
  tools,
  onMove,
  onOutside,
  onFound,
}: {
  origin: string;
  path: string;
  theme: ColorScheme;
  device: Device;
  size: ReviewProject["devices"][Device];
  title: string;
  /** Story file of the component to outline. */
  wanted: string | null;
  tools: FrameTools;
  onMove: (move: PageMove) => void;
  /** The page wanted to open another site. */
  onOutside: (url: string) => void;
  /** The elements of that component, each time that they change. */
  onFound: (elements: Found) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  /**
   * The address of an element is set once, because a new `src` would add an
   * entry to the browser's history. A page without the script cannot open
   * another one, so that one gets a new element.
   */
  const [page, setPage] = useState({ number: 0, src: origin + path });
  const at = useRef({ path, openedAt: Date.now() });
  /**
   * The addresses that this frame should open and has not opened yet. A page
   * that still loads hears nothing, so an older one of them can arrive after a
   * newer one was sent. Before `until`, the frame gets no other address.
   */
  const visiting = useRef<{ paths: string[]; until: number } | null>({
    paths: [path],
    until: 0,
  });
  /** The page in the frame has the script. */
  const [isConnected, setConnected] = useState(false);
  /** The script spoke since the last load. */
  const hasSpoken = useRef(false);
  /** The page moves to the outline once, and then the reviewer scrolls. */
  const isRevealed = useRef(false);

  const ask = (request: FrameRequest) =>
    frame.current?.contentWindow?.postMessage(frameMessage(request), origin);

  function visit() {
    const isLoad = withoutHash(path) !== withoutHash(at.current.path);
    at.current = { path, openedAt: Date.now() };
    if (isLoad || visiting.current)
      visiting.current = {
        paths: [...(visiting.current?.paths ?? []), path],
        until: Date.now() + VISIT_MS,
      };
    ask({ type: "visit", path });
  }
  function askTools() {
    ask({ type: "inspect", active: tools.isInspecting });
    ask({ type: "pause", active: tools.isPaused });
    ask({ type: "track", pins: tools.tracked });
  }
  function move(to: string, how: PageMove["how"]) {
    if (to === at.current.path) return;
    if (to === path) {
      at.current.path = to;
      return;
    }
    const isAnswer =
      how === "replace" && Date.now() - at.current.openedAt < ANSWER_MS;
    at.current.path = to;
    onMove({ from: path, to, how, isAnswer });
  }
  /** The studio's address is right, and the browser's memory can be old. */
  function restore(to: string) {
    at.current = { path: to, openedAt: Date.now() };
    if (to !== path) visit();
  }
  function receive(event: MessageEvent) {
    const node = frame.current;
    if (!node || event.source !== node.contentWindow) return;
    if (event.origin !== origin) return;
    const message = readMessage(event.data);
    const visited = visiting.current;
    switch (message?.kind) {
      case "arrived":
        visiting.current = null;
        hasSpoken.current = true;
        isRevealed.current = false;
        setConnected(true);
        if (message.isRestored) restore(message.path);
        // The server can send the page on to another address. But when the
        // studio has asked for more than one, this can be an older one.
        else if (
          message.path === path ||
          !visited ||
          visited.paths.every((asked) => asked === path)
        )
          move(message.path, "replace");
        else visit();
        ask({ type: "theme", theme });
        ask({ type: "find", file: wanted });
        askTools();
        break;
      case "navigated":
        if (message.how === "restore") restore(message.path);
        // The page that this frame is about to leave.
        else if (visited && message.how === "replace" && !message.isWaiting)
          break;
        else {
          const isLoad =
            withoutHash(message.path) !== withoutHash(at.current.path);
          move(message.path, message.how);
          // Any other page is there already, and can be further on by now.
          if (!message.isWaiting) break;
          if (isLoad)
            visiting.current = {
              paths: [message.path],
              until: Date.now() + VISIT_MS,
            };
          ask({ type: "visit", path: message.path });
        }
        break;
      case "outside":
        onOutside(message.url);
        break;
      case "found": {
        onFound(message.elements);
        const [first] = message.elements;
        if (!first || isRevealed.current) break;
        isRevealed.current = true;
        ask({ type: "reveal", ...first });
        break;
      }
      case "report":
        tools.onReport(message.report, { ask, focus: () => node.focus() });
        break;
      case "key":
        pressKey(message.key);
        break;
      case "wheel":
        turnWheel(node, message);
        break;
    }
  }
  const latest = useRef({ receive, askTools, visit });
  useLayoutEffect(() => {
    latest.current = { receive, askTools, visit };
  });
  useEffect(() => {
    const listen = (event: MessageEvent) => latest.current.receive(event);
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, []);

  useEffect(() => {
    if (path === at.current.path) return;
    let timer = setTimeout(follow, FOLLOW_MS);
    function follow() {
      if (path === at.current.path) return;
      const rest = (visiting.current?.until ?? 0) - Date.now();
      if (rest > 0) timer = setTimeout(follow, rest);
      else if (isConnected) latest.current.visit();
      else {
        at.current = { path, openedAt: Date.now() };
        visiting.current = { paths: [path], until: 0 };
        setPage(({ number }) => ({ number: number + 1, src: origin + path }));
      }
    }
    return () => clearTimeout(timer);
  }, [path, origin, isConnected]);
  // A new page gets these when it arrives.
  useEffect(() => {
    isRevealed.current = false;
    frame.current?.contentWindow?.postMessage(
      frameMessage({ type: "find", file: wanted }),
      origin,
    );
  }, [wanted, origin]);
  useEffect(() => {
    frame.current?.contentWindow?.postMessage(
      frameMessage({ type: "theme", theme }),
      origin,
    );
  }, [theme, origin]);
  const asked = JSON.stringify([
    ...[tools.isInspecting, tools.isPaused, tools.tracked],
  ]);
  useEffect(() => latest.current.askTools(), [asked]);

  return (
    <div className="previewBox">
      <div className="sitePage" data-device={device} style={size}>
        <iframe
          key={page.number}
          ref={frame}
          src={page.src}
          title={title}
          onLoad={() => {
            // The script comes with the page, and speaks before this. A page
            // that loads it later still connects then.
            if (!hasSpoken.current) {
              if (visiting.current) visiting.current.until = 0;
              setConnected(false);
            }
            hasSpoken.current = false;
          }}
          // Without "allow-top-navigation", no link replaces the studio.
          sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads"
          allow="clipboard-read; clipboard-write; fullscreen"
          // `prefers-color-scheme` in the page follows this.
          style={{ ...size, colorScheme: theme }}
        />
      </div>
      {isConnected && tools.layer({ x: 0, y: 0, ...size })}
    </div>
  );
}
