import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ColorScheme } from "../../theme/types";
import { crop, type Size } from "../arrange";
import { frameMessage, readMessage } from "../channel";
import type {
  ElementSpot,
  FrameReport,
  FrameRequest,
  ReviewRect,
  TrackedElement,
} from "../frame-messages";
import { cls, useSize } from "../ui/ui";
import { visibleText } from "./diff";
import { type PreviewState, renderOf } from "./seen";

/**
 * The preview runs the code of the pull request, on the same origin as this
 * page. Without "allow-same-origin" the browser gives it an origin of its own,
 * so it reaches neither this page nor the storage. Never add that word. A form
 * runs its own code only with "allow-forms".
 */
const SANDBOX = "allow-scripts allow-forms";
/** What a browser says about such an origin. */
const OPAQUE_ORIGIN = "null";
const SLOW_MS = 15_000;
/** A hostile preview can name any number of files. */
const MAX_UNLOADED = 5;
/** From the end of the loading until the page asks for a newer build. */
const QUIET_MS = 1500;

export interface Pin {
  id: string;
  /** What the person sees on the pin. */
  label: string;
  /** Selector of the element, and its tag. */
  path: string;
  name: string;
}

export type PickedElement = (FrameReport & { type: "pick" })["element"];

/**
 * One story at the real size of a device, made smaller to fit. Give it a key
 * with everything that changes its address.
 */
export function Preview({
  storybook,
  storyId,
  viewMode,
  theme,
  device,
  title,
  pins,
  isInspecting,
  onPick,
  onStop,
  onState,
  onQuiet,
}: {
  /** Address of the folder with the built Storybook. */
  storybook: string;
  storyId: string;
  viewMode: "story" | "docs";
  /** Null when the app has one color scheme. */
  theme: ColorScheme | null;
  device: Size;
  title: string;
  pins: readonly Pin[];
  isInspecting: boolean;
  onPick: (element: PickedElement) => void;
  /** The person pressed Escape in the preview. */
  onStop: () => void;
  onState: (state: Exclude<PreviewState, "loading">) => void;
  /**
   * The browser loaded something that says nothing. A newer build may have
   * replaced the files, and then this is the error page of the server.
   */
  onQuiet: () => void;
}) {
  const [host, { width: room }] = useSize();
  const frame = useRef<HTMLIFrameElement>(null);
  const [src] = useState(() => {
    const url = new URL("iframe.html", storybook);
    url.searchParams.set("viewMode", viewMode);
    url.searchParams.set("id", storyId);
    if (theme) url.searchParams.set("globals", `theme:${theme}`);
    return url.href;
  });
  const hasRendered = useRef(false);
  const [isShown, setShown] = useState(false);
  const [isSlow, setSlow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unloaded, setUnloaded] = useState<readonly string[]>([]);
  const [content, setContent] = useState<ReviewRect | null>(null);
  const [hovered, setHovered] = useState<{
    name: string;
    rect: ReviewRect;
  } | null>(null);
  const [spots, setSpots] = useState<ReadonlyMap<string, ElementSpot>>(
    new Map(),
  );

  // Its origin has no name, so no message can name it as the receiver.
  const ask = (request: FrameRequest) =>
    frame.current?.contentWindow?.postMessage(frameMessage(request), "*");
  const tracked: TrackedElement[] = pins.map(({ id, path, name }) => ({
    ...{ id, path, name },
  }));
  function askTools() {
    ask({ type: "inspect", active: isInspecting });
    ask({ type: "track", pins: tracked });
  }

  function report(said: FrameReport) {
    switch (said.type) {
      case "hover":
        setHovered(isInspecting ? said.element : null);
        break;
      case "pick":
        setHovered(null);
        // A preview can say this at any time, and only an answer counts.
        if (isInspecting) onPick(said.element);
        break;
      case "pins":
        setSpots(new Map(said.pins.map((spot) => [spot.id, spot])));
        break;
      case "escape":
        onStop();
        break;
    }
  }
  /**
   * Nothing that a preview says can mark an item. "rendered" opens the Approve
   * button of the item that the preview belongs to, and of no other one. A
   * hostile preview can say it too early, and still only the person can press.
   */
  function receive({ source, origin, data }: MessageEvent) {
    const node = frame.current;
    if (!node || source !== node.contentWindow || origin !== OPAQUE_ORIGIN)
      return;
    const message = readMessage(data);
    switch (message?.kind) {
      case "ready":
        askTools();
        break;
      case "rendered":
        setShown(true);
        // Storybook says it twice for a story with a play function, and a
        // hostile preview without an end. Each one makes the page read files.
        if (!hasRendered.current) {
          const state = renderOf(message.storyId, storyId);
          hasRendered.current = state === "rendered";
          onState(state);
        }
        ask({ type: "watch-content" });
        break;
      case "failed":
        setShown(true);
        setError(message.issue.text);
        onState("failed");
        ask({ type: "watch-content" });
        break;
      case "unloaded": {
        const { address } = message;
        setUnloaded((known) =>
          known.length === MAX_UNLOADED || known.includes(address)
            ? known
            : [...known, address],
        );
        break;
      }
      case "content":
        setContent(message.rect);
        break;
      case "wheel":
        // Only the box around the preview moves, and never the Approve button.
        if (node.matches(":hover"))
          node.closest(".scrollArea")?.scrollBy(message.deltaX, message.deltaY);
        break;
      case "report":
        report(message.report);
        break;
    }
  }
  function giveUp() {
    setSlow(true);
    if (!isShown) onState("silent");
  }
  const latest = useRef({ receive, askTools, giveUp, isShown, onQuiet });
  useLayoutEffect(() => {
    latest.current = { receive, askTools, giveUp, isShown, onQuiet };
  });
  const quiet = useRef<ReturnType<typeof setTimeout>>(undefined);
  function waitForReport() {
    clearTimeout(quiet.current);
    quiet.current = setTimeout(() => {
      if (!latest.current.isShown) latest.current.onQuiet();
    }, QUIET_MS);
  }
  useEffect(() => {
    const listen = (event: MessageEvent) => latest.current.receive(event);
    window.addEventListener("message", listen);
    const timer = setTimeout(() => latest.current.giveUp(), SLOW_MS);
    return () => {
      window.removeEventListener("message", listen);
      clearTimeout(timer);
      clearTimeout(quiet.current);
    };
  }, []);
  // Before the preview is ready, "ready" sends them.
  const wanted = JSON.stringify([isInspecting, tracked]);
  useEffect(() => latest.current.askTools(), [wanted]);

  const area = crop(content, device);
  const zoom = room > 0 ? Math.min(1, room / area.width) : 1;
  const at = (rect: ReviewRect) => ({
    left: rect.x - area.x,
    top: rect.y - area.y,
    width: rect.width,
    height: rect.height,
  });
  return (
    <div className="previewHost" ref={host}>
      {!isShown && !isSlow && <p role="status">Loading the preview.</p>}
      {!isShown && isSlow && (
        <p role="alert">
          The preview did not start. Load the page again, because a newer build
          may have replaced its files. If that does not help, its files may come
          without the header Access-Control-Allow-Origin: *. They need it,
          because the preview has no access to this page. GitHub Pages sends it.
          A local server may need an option for it.
        </p>
      )}
      {error !== null && (
        <p className="failed">The story reported an error: {error}</p>
      )}
      {unloaded.length > 0 && (
        <p className="failed">
          The preview could not load {unloaded.map(visibleText).join(", ")}. So
          it may look different from the app.
        </p>
      )}
      <div
        className="previewScale"
        style={{ width: area.width * zoom, height: area.height * zoom }}
      >
        <div
          className="previewBox"
          style={{ ["--zoom" as string]: zoom, transform: `scale(${zoom})` }}
        >
          <div
            className="preview"
            style={{ width: area.width, height: area.height }}
            data-loading={isShown || isSlow ? undefined : ""}
          >
            <iframe
              ref={frame}
              src={src}
              title={title}
              onLoad={waitForReport}
              sandbox={SANDBOX}
              // Chromium lets no frame of another origin call focus() without
              // this, and then the play function of a story can fail.
              allow="focus-without-user-activation *"
              // The script in the preview answers only this origin.
              referrerPolicy="origin"
              style={{
                ...device,
                transform: `translate(${-area.x}px, ${-area.y}px)`,
              }}
            />
          </div>
          {isShown && (
            <div className="annotationLayer" aria-hidden="true">
              {hovered && isInspecting && (
                <div className="pickOutline" style={at(hovered.rect)} />
              )}
              {pins.map(({ id, label }) => {
                const rect = spots.get(id)?.shown;
                return (
                  rect && (
                    <div key={id} className="pickOutline" style={at(rect)}>
                      {/* Above the element, unless there is no room. */}
                      <span className={cls(rect.y - area.y < 24 && "inside")}>
                        {label}
                      </span>
                    </div>
                  )
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
