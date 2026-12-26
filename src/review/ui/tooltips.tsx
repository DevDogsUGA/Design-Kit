import { useEffect, useLayoutEffect, useRef, useState } from "react";

const WAIT_MS = 350;
const GAP = 8;
const clamp = (n: number, low: number, high: number) =>
  Math.max(low, Math.min(high, n));

/**
 * Attributes that give a control a tooltip: its name, what it does, and its key.
 * A screen reader gets the purpose as the description.
 */
export const tip = (name: string, hint?: string, keys?: string) => ({
  "data-tip": name,
  "data-hint": hint,
  "data-keys": keys,
  "aria-description": hint,
});

function targetOf(event: Event): HTMLElement | undefined {
  return event
    .composedPath()
    .find(
      (node): node is HTMLElement =>
        node instanceof HTMLElement && node.dataset.tip !== undefined,
    );
}

/** One tooltip for every control. It is in the top layer, so nothing clips it. */
export function Tooltips() {
  const box = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState<HTMLElement | null>(null);
  useEffect(() => {
    let timer = 0;
    let over: HTMLElement | undefined;
    let shown: HTMLElement | null = null;
    let closedAt = 0;
    // A click in a text field also counts as visible focus.
    let pressed = false;
    function show(node: HTMLElement | null) {
      shown = node;
      setTarget(node);
    }
    function hide() {
      clearTimeout(timer);
      if (shown) closedAt = Date.now();
      show(null);
    }
    function hover(event: PointerEvent) {
      if (event.pointerType === "touch") return;
      const node = targetOf(event);
      if (node === over) return;
      over = node;
      hide();
      if (!node) return;
      // After the first tooltip, the next one opens at once.
      const wait = Date.now() - closedAt < 200 ? 0 : WAIT_MS;
      timer = window.setTimeout(() => node.isConnected && show(node), wait);
    }
    function focus(event: FocusEvent) {
      const node = targetOf(event);
      if (!pressed && node?.matches(":focus-visible")) show(node);
    }
    function key(event: KeyboardEvent) {
      pressed = false;
      if (event.key !== "Tab") hide();
    }
    function press() {
      pressed = true;
      hide();
    }
    function leave() {
      over = undefined;
      hide();
    }
    const stop = new AbortController();
    const options = { capture: true, passive: true, signal: stop.signal };
    window.addEventListener("pointerover", hover, options);
    window.addEventListener("focusin", focus, options);
    window.addEventListener("focusout", hide, options);
    window.addEventListener("wheel", hide, options);
    window.addEventListener("blur", hide, options);
    window.addEventListener("keydown", key, options);
    window.addEventListener("pointerdown", press, options);
    document.documentElement.addEventListener("pointerleave", leave, {
      signal: stop.signal,
    });
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
  }, []);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node || !target?.isConnected) return;
    node.showPopover();
    const r = target.getBoundingClientRect();
    const { offsetWidth: w, offsetHeight: h } = node;
    // The controls of a column would cover each other's tooltips.
    const isBeside = target.closest("[data-tips=right]") !== null;
    const below = r.bottom + GAP;
    const y = isBeside
      ? r.top + (r.height - h) / 2
      : below + h > innerHeight - GAP
        ? r.top - h - GAP
        : below;
    const x = isBeside ? r.right + GAP : r.left + (r.width - w) / 2;
    node.style.left = `${clamp(x, GAP, innerWidth - w - GAP)}px`;
    node.style.top = `${clamp(y, GAP, innerHeight - h - GAP)}px`;
    return () => {
      if (node.matches(":popover-open")) node.hidePopover();
    };
  }, [target]);
  const { tip: name, hint, keys } = target?.dataset ?? {};
  return (
    <div ref={box} popover="manual" className="tip" aria-hidden="true">
      <b>
        {name}
        {keys && <kbd>{keys}</kbd>}
      </b>
      {hint}
    </div>
  );
}
