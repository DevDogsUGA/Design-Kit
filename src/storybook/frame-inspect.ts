/** Lets the studio point at elements of a preview, and follow them. */
import { getElementAtPoint } from "react-grab/primitives";
import { componentOf, partsOf } from "../plugins/react/preview";
import type { FrameReport, TrackedElement } from "../review/frame-messages";
import { describe, findElement, rectOf, shownRectOf } from "./frame-elements";

/** A longer move is a drag, and picks nothing. */
const CLICK_PX = 8;

export interface FrameInspector {
  inspect: (active: boolean) => void;
  track: (elements: readonly TrackedElement[]) => void;
  pause: (active: boolean) => void;
  reveal: (element: Pick<TrackedElement, "path" | "name">) => void;
}

export function startInspector(
  send: (report: FrameReport) => void,
): FrameInspector {
  let isInspecting = false;
  let hovered: { element: Element; component: string | null } | null = null;
  let lastHover = "null";
  let tracked: readonly TrackedElement[] = [];
  let lastPins = "";
  let loop = 0;
  let start: { x: number; y: number } | null = null;
  /** Different in each page, because the studio shows several. */
  const page = Math.random().toString(36).slice(2);
  let picks = 0;
  let isPaused = false;
  const animations = new Set<Animation>();
  /** The found elements. One keeps its pin when its list gets a new order. */
  const elements = new Map<string, Element>();

  function reportHover() {
    if (hovered && !hovered.element.isConnected) hovered = null;
    const element = hovered && {
      name: hovered.element.localName,
      component: hovered.component,
      rect: rectOf(hovered.element),
    };
    const next = JSON.stringify(element);
    if (next !== lastHover) send({ type: "hover", element });
    lastHover = next;
  }
  function reportPins() {
    const pins = tracked.map(({ id, ...wanted }) => {
      const known = elements.get(id);
      const element =
        known?.isConnected && known.getClientRects().length > 0
          ? known
          : findElement(wanted);
      if (!element) return { id, rect: null, shown: null };
      elements.set(id, element);
      return { id, rect: rectOf(element), shown: shownRectOf(element) };
    });
    const next = JSON.stringify(pins);
    if (next !== lastPins) send({ type: "pins", pins });
    lastPins = next;
  }
  function follow() {
    reportHover();
    reportPins();
    // An animation can start while they are paused.
    if (isPaused) pauseRunning();
    const isNeeded = hovered || tracked.length > 0 || isPaused;
    loop = isNeeded ? requestAnimationFrame(follow) : 0;
  }
  function followNow() {
    cancelAnimationFrame(loop);
    follow();
  }

  function hover(event: PointerEvent) {
    // A play function moves no pointer of the reviewer.
    if (!isInspecting || !event.isTrusted || event.pointerType === "touch")
      return;
    const element = getElementAtPoint(event.clientX, event.clientY);
    if (element === (hovered?.element ?? null)) return;
    hovered = element && { element, component: componentOf(element) };
    followNow();
  }
  function leave() {
    hovered = null;
    reportHover();
  }

  function pick(
    element: Element | null,
    at: { x: number; y: number } | null,
    { timeStamp }: Event,
  ) {
    if (!element || element === document.documentElement) return;
    const { x, y, width, height } = rectOf(element);
    const within = (value: number, size: number) =>
      size > 0 ? Math.max(0, Math.min(1, value / size)) : 0.5;
    const point = at
      ? { x: within(at.x - x, width), y: within(at.y - y, height) }
      : { x: 0.5, y: 0.5 };
    const parts = partsOf(element);
    const storyId = currentStory();
    picks += 1;
    const id = `${page} ${picks}`;
    // Each page counts its own time from the moment that it opened.
    const clicked = Date.now() - (performance.now() - timeStamp);
    // Reading the source takes a moment, and the reviewer can click elsewhere.
    send({ type: "click", pick: id, storyId, at: clicked });
    void describe(element).then((found) => {
      // Another story, or a new render of this one, took its place.
      if (!element.isConnected) {
        send({ type: "lost", pick: id });
        return;
      }
      hovered = null;
      reportHover();
      send({
        ...{ type: "pick", pick: id },
        ...{ storyId, element: found, parts, point, isKeyboard: !at },
      });
    });
  }
  /**
   * Keeps the reviewer's press from the app. A play function clicks with events
   * that are not trusted, and those still reach it.
   */
  function press(event: MouseEvent) {
    if (!isInspecting || !event.isTrusted) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const { clientX: x, clientY: y } = event;
    switch (event.type) {
      case "pointerdown":
        start = event.button === 0 ? { x, y } : null;
        break;
      case "pointerup":
        // A disabled control gets no click, so this does not wait for one.
        if (start && Math.hypot(x - start.x, y - start.y) <= CLICK_PX)
          pick(getElementAtPoint(x, y), { x, y }, event);
        start = null;
        break;
      case "click":
        // The space bar on a focused control. It has no place.
        if (event.detail === 0 && event.target instanceof Element)
          pick(event.target, null, event);
        break;
    }
  }
  function enter(event: KeyboardEvent) {
    if (!isInspecting || !event.isTrusted || event.isComposing) return;
    const { activeElement } = document;
    if (event.key !== "Enter" || !activeElement) return;
    if (activeElement === document.body) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    pick(activeElement, null, event);
  }
  /**
   * A dialog in the app uses Escape first. The comment box can be open while
   * Inspect is off.
   */
  function escape(event: KeyboardEvent) {
    if (event.key === "Escape" && event.isTrusted && !event.defaultPrevented)
      send({ type: "escape" });
  }

  function pauseRunning() {
    for (const animation of document.getAnimations())
      if (animation.playState === "running") {
        animation.pause();
        animations.add(animation);
      }
  }
  function pause(active: boolean) {
    if (active === isPaused) return;
    isPaused = active;
    setStyle(
      "design-kit-review-paused",
      active &&
        "*,*::before,*::after{animation-play-state:paused!important;transition:none!important}",
    );
    for (const svg of document.querySelectorAll("svg"))
      if (active) svg.pauseAnimations();
      else svg.unpauseAnimations();
    if (!active) {
      for (const animation of animations)
        if (animation.playState === "paused") animation.play();
      animations.clear();
    }
    followNow();
  }

  window.addEventListener("pointermove", hover, true);
  document.documentElement.addEventListener("pointerleave", leave);
  for (const type of [
    "pointerdown",
    "pointerup",
    "mousedown",
    "mouseup",
    "click",
    "dblclick",
  ] as const)
    window.addEventListener(type, press, true);
  window.addEventListener("keydown", enter, true);
  window.addEventListener("keydown", escape);

  return {
    inspect(active) {
      isInspecting = active;
      start = null;
      setStyle(
        "design-kit-review-inspecting",
        active && "*,*::before,*::after{cursor:crosshair!important}",
      );
      leave();
    },
    track(next) {
      // The popover keeps its id when it is about another element.
      const same = new Set(
        next
          .filter(({ id, path, name }) =>
            tracked.some(
              (old) => old.id === id && old.path === path && old.name === name,
            ),
          )
          .map(({ id }) => id),
      );
      for (const id of elements.keys()) if (!same.has(id)) elements.delete(id);
      tracked = next;
      lastPins = "";
      followNow();
    },
    pause,
    reveal: (wanted) =>
      findElement(wanted)?.scrollIntoView({
        block: "center",
        inline: "nearest",
      }),
  };
}

/**
 * Storybook puts the story in the address of the page. Null when a router of the
 * app has replaced that.
 */
function currentStory(): string | null {
  const query = new URLSearchParams(location.search);
  // Storybook writes both. An "id" alone belongs to the app.
  return query.has("viewMode") ? query.get("id") : null;
}

/** Adds a style with this id, or removes it. */
function setStyle(id: string, text: string | false) {
  document.getElementById(id)?.remove();
  if (!text) return;
  const style = document.createElement("style");
  style.id = id;
  style.textContent = text;
  document.head.append(style);
}
