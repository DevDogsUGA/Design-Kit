import { type KeyboardEvent, type PointerEvent, useRef, useState } from "react";
import { readSaved, save } from "./saved";

type Side = "left" | "right";
type Widths = Record<Side, number>;

const LIMITS = {
  left: { min: 190, max: 420, first: 226 },
  right: { min: 280, max: 640, first: 330 },
} as const;
const WORKSPACE = 380;

/** The widths that fit the window. The right panel gives way first. */
function fitWidths(
  wanted: Widths,
  total: number,
  open: Record<Side, boolean>,
): Widths {
  const clamp = (side: Side, value: number) =>
    Math.max(LIMITS[side].min, Math.min(LIMITS[side].max, value));
  const over = (l: number, r: number) =>
    Math.max(0, (open.left ? l : 0) + (open.right ? r : 0) + WORKSPACE - total);
  let left = clamp("left", wanted.left);
  let right = clamp("right", wanted.right);
  right = clamp("right", right - over(left, right));
  left = clamp("left", left - over(left, right));
  return { left, right };
}

function savedWidths(): Widths {
  const old = readSaved("panels");
  const read = (side: Side) => {
    const value =
      typeof old === "object" && old !== null
        ? (old as Partial<Record<Side, unknown>>)[side]
        : undefined;
    return typeof value === "number" ? value : LIMITS[side].first;
  };
  return { left: read("left"), right: read("right") };
}

export function usePanels(total: number, open: Record<Side, boolean>) {
  const [wanted, setWanted] = useState(savedWidths);
  // A second drag can start before the page renders the first one.
  const latest = useRef(wanted);
  function fit(side: Side, value?: number): number {
    const widths = fitWidths(latest.current, total, open);
    if (value === undefined) return widths[side];
    return fitWidths({ ...widths, [side]: value }, total, open)[side];
  }
  function resize(side: Side, value: number = LIMITS[side].first) {
    latest.current = { ...latest.current, [side]: fit(side, value) };
    save("panels", latest.current);
    setWanted(latest.current);
  }
  return { widths: fitWidths(wanted, total, open), resize, fit };
}

/**
 * The line between a panel and the workspace. Dragging writes the width to the
 * page and saves it at the end, so the studio does not render on every move.
 */
export function Resizer({
  panels,
  side,
  label,
}: {
  panels: ReturnType<typeof usePanels>;
  side: Side;
  label: string;
}) {
  const sign = side === "left" ? 1 : -1;
  function down(event: PointerEvent<HTMLDivElement>) {
    if (event.button) return;
    event.preventDefault();
    const line = event.currentTarget;
    line.focus({ focusVisible: false } as FocusOptions);
    line.setPointerCapture(event.pointerId);
    const start = event.clientX;
    const first = panels.fit(side);
    let value = first;
    const stop = new AbortController();
    line.addEventListener(
      "pointermove",
      (move: globalThis.PointerEvent) => {
        value = panels.fit(side, first + (move.clientX - start) * sign);
        line
          .closest<HTMLElement>(".shell")
          ?.style.setProperty(`--${side}`, `${value}px`);
      },
      { signal: stop.signal },
    );
    line.addEventListener(
      "lostpointercapture",
      () => {
        stop.abort();
        if (value !== first) panels.resize(side, value);
      },
      { once: true },
    );
  }
  function key(event: KeyboardEvent) {
    const by = { ArrowLeft: -16, ArrowRight: 16 }[event.key];
    if (!by) return;
    event.preventDefault();
    panels.resize(side, panels.widths[side] + by * sign);
  }
  return (
    <div
      className={`resizer ${side}`}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(panels.widths[side])}
      aria-valuemin={LIMITS[side].min}
      aria-valuemax={LIMITS[side].max}
      title="Drag to resize. Double-click to reset."
      onPointerDown={down}
      onDoubleClick={() => panels.resize(side)}
      onKeyDown={key}
    />
  );
}
