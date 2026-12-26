import { Expand, Maximize, Minus, Plus, Shrink } from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { isWorkspaceCovered } from "./drawer";
import { useIsHeld, useShortcuts } from "./shortcuts";
import { tip } from "./tooltips";
import { cls, Icon } from "./ui";

const LIMITS = [0.05, 4] as const;
/** An element closer to the edge of the canvas counts as hidden. */
const EDGE = 24;
/** Below fitted previews, for the toolbar. Above them, a label comes under it. */
const BAR = 46;
const LABEL = 26;
const NO_KEYS = {};
const clamp = (n: number, low: number, high: number) =>
  Math.max(low, Math.min(high, n));

const isInside = (event: Event, selector: string) =>
  event
    .composedPath()
    .some((node) => node instanceof Element && node.matches(selector));

type Drag =
  | { kind: "pan"; x: number; y: number; id: number; started: boolean }
  | { kind: "pinch"; x: number; y: number; size: number };

/**
 * Content that pans and zooms inside its own clipped area. The camera fits the
 * content until the user moves it. A new `fitKey` fits the content again.
 */
export function Canvas({
  label,
  children,
  fitKey,
  full,
  tools,
  display,
  className,
  padding = 38,
  smallest = LIMITS[0],
}: {
  label: string;
  children: ReactNode;
  fitKey: string;
  /**
   * Only the canvas of the previews has it. It also takes the keys and the
   * plain wheel, which a small canvas leaves to the panel around it.
   */
  full?: { isOn: boolean; set: (full: boolean) => void };
  /** A toolbar of its own, in the upper left corner. */
  tools?: ReactNode;
  /** Buttons for what the previews show, next to the zoom. */
  display?: ReactNode;
  className?: string;
  padding?: number;
  /** Fitting never makes the content smaller than this. */
  smallest?: number;
}) {
  const isMain = full !== undefined;
  const view = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const camera = useRef({ x: 0, y: 0, z: 1 });
  const moved = useRef(false);
  const [zoom, setZoom] = useState<number | null>(null);
  const [isDragging, setDragging] = useState(false);

  function place(next: { x: number; y: number; z: number }) {
    camera.current = next;
    const style = content.current?.style;
    if (!style) return;
    style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.z})`;
    style.setProperty("--zoom", String(next.z));
    setZoom(next.z);
  }
  function fit() {
    moved.current = false;
    if (!view.current || !content.current) return;
    const { offsetWidth: cw, offsetHeight: ch } = content.current;
    const { clientWidth: w, clientHeight: h } = view.current;
    if (!cw || !ch || !w || !h) return;
    const [top, bottom] = isMain ? [BAR + LABEL, BAR] : [padding, padding];
    const wanted = Math.min((w - padding * 2) / cw, (h - top - bottom) / ch, 1);
    const z = clamp(Math.max(smallest, wanted), ...LIMITS);
    const start = {
      x: (w - cw * z) / 2,
      y: (h + top - bottom - ch * z) / 2,
      z,
    };
    // Content that is larger than the area opens on its main part.
    const main = content.current.querySelector("[data-focus-node]");
    if (main instanceof HTMLElement) {
      const x = main.offsetLeft + main.offsetWidth / 2;
      const y = main.offsetTop + main.offsetHeight / 2;
      if (cw * z > w)
        start.x = clamp(w / 2 - x * z, w - cw * z - padding, padding);
      if (ch * z > h)
        start.y = clamp(h / 2 - y * z, h - ch * z - padding, padding);
    }
    place(start);
  }
  function pan(dx: number, dy: number) {
    const { x, y, z } = camera.current;
    moved.current = true;
    place({ x: x + dx, y: y + dy, z });
  }
  function zoomTo(value: number, point?: { x: number; y: number }) {
    if (!view.current) return;
    const { x, y, z } = camera.current;
    const r = view.current.getBoundingClientRect();
    const px = point ? point.x - r.left : r.width / 2;
    const py = point ? point.y - r.top : r.height / 2;
    const next = clamp(value, ...LIMITS);
    moved.current = true;
    place({
      x: px - ((px - x) * next) / z,
      y: py - ((py - y) * next) / z,
      z: next,
    });
  }
  /** Moves an element into view, when it is outside. */
  function reveal(event: Event) {
    if (!view.current || !(event.target instanceof Element)) return;
    const area = view.current.getBoundingClientRect();
    const { x, y, width, height } = event.target.getBoundingClientRect();
    const [left, top] = [x + width / 2 - area.x, y + height / 2 - area.y];
    const isVisible =
      left > EDGE &&
      left < area.width - EDGE &&
      top > EDGE &&
      top < area.height - EDGE;
    if (!isVisible) pan(area.width / 2 - left, area.height / 2 - top);
  }
  const step = (by: number) => zoomTo(camera.current.z * by);

  useLayoutEffect(fit, [fitKey]);
  // The functions use only refs, so the first ones stay right.
  useEffect(() => {
    const node = view.current;
    const inner = content.current;
    if (!node || !inner) return;
    let { clientWidth: width, clientHeight: height } = node;
    const observer = new ResizeObserver(() => {
      const { clientWidth: w, clientHeight: h } = node;
      if (!w || !h) return;
      if (!moved.current) fit();
      // A panel opened, closed or changed its width. What was in the middle
      // stays there, at the zoom that the reviewer chose.
      else if (w !== width || h !== height)
        pan((w - width) / 2, (h - height) / 2);
      [width, height] = [w, h];
    });
    observer.observe(node);
    observer.observe(inner);

    const touches = new Map<number, { x: number; y: number }>();
    let drag: Drag | null = null;
    function wheel(event: WheelEvent) {
      if (!isMain && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const scale = event.deltaMode ? 16 : 1;
      const [dx, dy] = [event.deltaX * scale, event.deltaY * scale];
      if (event.ctrlKey || event.metaKey)
        zoomTo(camera.current.z * Math.exp(-clamp(dy, -60, 60) * 0.006), {
          x: event.clientX,
          y: event.clientY,
        });
      else if (event.shiftKey && !dx) pan(-dy, 0);
      else pan(-dx, -dy);
    }
    function spread(): { x: number; y: number; size: number } | null {
      const [a, b] = [...touches.values()];
      if (!a || !b) return null;
      return {
        x: (a.x + b.x) / 2,
        y: (a.y + b.y) / 2,
        size: Math.hypot(a.x - b.x, a.y - b.y) || 1,
      };
    }
    function down(event: PointerEvent) {
      if (isInside(event, ".canvasControls")) return;
      const { clientX: x, clientY: y, pointerId: id } = event;
      if (event.pointerType === "touch") touches.set(id, { x, y });
      const pinch = spread();
      if (pinch) {
        drag = { kind: "pinch", ...pinch };
        return;
      }
      const isBackground = !isInside(event, "button, a");
      if (event.button !== 1 && (event.button !== 0 || !isBackground)) return;
      drag = { kind: "pan", x, y, id, started: false };
    }
    function move(event: PointerEvent) {
      const { clientX: x, clientY: y, pointerId: id } = event;
      if (touches.has(id)) touches.set(id, { x, y });
      if (drag?.kind === "pinch") {
        const now = spread();
        if (!now) return;
        pan(now.x - drag.x, now.y - drag.y);
        zoomTo((camera.current.z * now.size) / drag.size, now);
        drag = { kind: "pinch", ...now };
      } else if (drag?.id === id) {
        const [dx, dy] = [x - drag.x, y - drag.y];
        if (!drag.started) {
          if (Math.hypot(dx, dy) < 5) return;
          node?.setPointerCapture(id);
          setDragging(true);
        }
        drag = { ...drag, x, y, started: true };
        pan(dx, dy);
      }
    }
    function up(event: PointerEvent) {
      touches.delete(event.pointerId);
      drag = null;
      setDragging(false);
    }
    function preventAutoscroll(event: MouseEvent) {
      if (event.button === 1) event.preventDefault();
    }
    const stop = new AbortController();
    const options = { signal: stop.signal };
    node.addEventListener("fit", fit, options);
    node.addEventListener(REVEAL_EVENT, reveal, options);
    node.addEventListener("wheel", wheel, { ...options, passive: false });
    node.addEventListener("pointerdown", down, options);
    node.addEventListener("mousedown", preventAutoscroll, options);
    window.addEventListener("pointermove", move, options);
    window.addEventListener("pointerup", up, options);
    window.addEventListener("pointercancel", up, options);
    return () => {
      stop.abort();
      observer.disconnect();
    };
  }, []);
  useEffect(() => {
    if (!full?.isOn) return;
    const { set } = full;
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || isWorkspaceCovered()) return;
      if (event.key === "Escape") set(false);
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  useShortcuts(
    full
      ? {
          "+": () => step(1.25),
          "-": () => step(0.8),
          0: fit,
          1: () => zoomTo(1),
          F: () => full.set(!full.isOn),
        }
      : NO_KEYS,
  );
  const levelKey = isMain ? "1" : undefined;
  const isLevelHeld = useIsHeld(levelKey);
  const percent = Math.round((zoom ?? 1) * 100);
  return (
    <div
      className={cls(
        "canvas dots",
        isMain && "main",
        isDragging && "dragging",
        className,
      )}
      ref={view}
      role="group"
      aria-label={label}
    >
      <div
        className="canvasContent"
        ref={content}
        style={{ visibility: zoom ? "visible" : "hidden" }}
      >
        {children}
      </div>
      {tools}
      <div
        className="canvasControls viewControls"
        role="toolbar"
        aria-label={isMain ? "View" : `${label} zoom`}
      >
        <div role="group" aria-label="Zoom">
          <Icon
            icon={Minus}
            title="Zoom out"
            keys={isMain ? "-" : undefined}
            onClick={() => step(0.8)}
          />
          <button
            type="button"
            className={cls("zoomLevel", isLevelHeld && "pressed")}
            aria-label={`${percent}%, zoom to 100%`}
            {...tip("Zoom to 100%", "Show the actual size.", levelKey)}
            onClick={() => zoomTo(1)}
          >
            {percent}%
          </button>
          <Icon
            icon={Plus}
            title="Zoom in"
            keys={isMain ? "+" : undefined}
            onClick={() => step(1.25)}
          />
          <Icon
            icon={Maximize}
            title="Fit to view"
            hint="Fit everything in the canvas."
            keys={isMain ? "0" : undefined}
            onClick={fit}
          />
        </div>
        {full && (
          <div role="group" aria-label="Display">
            {display}
            <Icon
              icon={full.isOn ? Shrink : Expand}
              title={full.isOn ? "Exit full screen" : "Full screen"}
              hint={
                full.isOn
                  ? "Show the bars and panels."
                  : "Hide the bars and panels."
              }
              keys="F"
              onClick={() => full.set(!full.isOn)}
            />
          </div>
        )}
      </div>
    </div>
  );
}

const REVEAL_EVENT = "reveal";
/** Moves the canvas around an element until it shows. */
export function revealOnCanvas(element: Element) {
  element.dispatchEvent(new Event(REVEAL_EVENT, { bubbles: true }));
}

/** Fits the previews, for a command that has no canvas of its own. */
export function fitPreviews() {
  document.querySelector(".canvas.main")?.dispatchEvent(new Event("fit"));
}
