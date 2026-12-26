import { Expand, Maximize, Minus, Plus, Shrink } from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { tip } from "./tooltips";
import { cls, Icon } from "./ui";

const LIMITS = [0.05, 4] as const;
const PADDING = 38;
const clamp = (n: number, low: number, high: number) =>
  Math.max(low, Math.min(high, n));

export function isTyping(event: Event): boolean {
  return event
    .composedPath()
    .some(
      (node) =>
        node instanceof HTMLElement &&
        (node.isContentEditable ||
          /^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName)),
    );
}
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
  children,
  fitKey,
  isFull,
  setFull,
}: {
  children: ReactNode;
  fitKey: string;
  isFull: boolean;
  setFull: (full: boolean) => void;
}) {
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
    const z = clamp(
      Math.min((w - PADDING * 2) / cw, (h - PADDING * 2) / ch, 1),
      ...LIMITS,
    );
    place({ x: (w - cw * z) / 2, y: (h - ch * z) / 2, z });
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
  const step = (by: number) => zoomTo(camera.current.z * by);

  useLayoutEffect(fit, [fitKey]);
  // The functions use only refs, so the first ones stay right.
  useEffect(() => {
    const node = view.current;
    const inner = content.current;
    if (!node || !inner) return;
    const observer = new ResizeObserver(() => {
      if (!moved.current) fit();
    });
    observer.observe(node);
    observer.observe(inner);

    const touches = new Map<number, { x: number; y: number }>();
    let drag: Drag | null = null;
    function wheel(event: WheelEvent) {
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
      const isBackground = !isInside(event, "button");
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
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || isTyping(event)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const actions: Record<string, () => void> = {
        "+": () => step(1.25),
        "=": () => step(1.25),
        "-": () => step(0.8),
        0: fit,
        1: () => zoomTo(1),
        f: () => setFull(!isFull),
      };
      const action = Object.hasOwn(actions, event.key)
        ? actions[event.key]
        : undefined;
      if (!action) return;
      event.preventDefault();
      action();
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  return (
    <div
      className={cls("canvas dots", isDragging && "dragging")}
      ref={view}
      role="group"
      aria-label="Previews"
    >
      <div
        className="canvasContent"
        ref={content}
        style={{ visibility: zoom ? "visible" : "hidden" }}
      >
        {children}
      </div>
      <div className="canvasControls row" role="toolbar" aria-label="Zoom">
        <Icon
          icon={Minus}
          title="Zoom out"
          keys="-"
          onClick={() => step(0.8)}
        />
        <button
          type="button"
          className="zoomLevel"
          aria-label="Zoom to 100%"
          {...tip("Zoom to 100%", "Show the actual size.", "1")}
          onClick={() => zoomTo(1)}
        >
          {Math.round((zoom ?? 1) * 100)}%
        </button>
        <Icon icon={Plus} title="Zoom in" keys="+" onClick={() => step(1.25)} />
        <Icon
          icon={Maximize}
          title="Fit to view"
          hint="Fit everything in the canvas."
          keys="0"
          onClick={fit}
        />
        <Icon
          icon={isFull ? Shrink : Expand}
          title={isFull ? "Exit full screen" : "Full screen"}
          hint={
            isFull ? "Show the bars and panels." : "Hide the bars and panels."
          }
          keys="F"
          onClick={() => setFull(!isFull)}
        />
      </div>
    </div>
  );
}
