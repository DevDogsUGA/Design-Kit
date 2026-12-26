import { useEffect } from "react";

/** Time between the Tab key and the focus event of the preview it leads to. */
const TAB_MS = 500;
/** Time for the focus to reach a preview. */
const SETTLE_MS = 50;

/** The last element of the studio that had the focus. */
let last: Element | null = null;
let tabbedAt = -Infinity;

export function useFocusMemory(): void {
  useEffect(() => {
    const stop = new AbortController();
    const options = { capture: true, signal: stop.signal };
    document.addEventListener(
      "focusin",
      ({ target }) => {
        if (target instanceof Element && !(target instanceof HTMLIFrameElement))
          last = target;
      },
      options,
    );
    // A click on the background leaves no element with the focus. A preview that
    // takes the focus sends the same event first, and is the active element later.
    document.addEventListener(
      "focusout",
      ({ target, relatedTarget }) => {
        if (relatedTarget || target instanceof HTMLIFrameElement) return;
        setTimeout(() => {
          if (last === target && document.activeElement === document.body)
            last = null;
        }, SETTLE_MS);
      },
      options,
    );
    document.addEventListener(
      "keydown",
      ({ key }) => {
        if (key === "Tab") tabbedAt = performance.now();
      },
      options,
    );
    return () => stop.abort();
  }, []);
}

/**
 * A story can take the focus with a script. The user gets it back, so the keys
 * of the studio still work and no text that they type gets lost.
 */
export function returnFocus(frame: HTMLIFrameElement): void {
  if (document.activeElement !== frame) return;
  if (performance.now() - tabbedAt < TAB_MS) return;
  if (last instanceof HTMLElement && last.isConnected) last.focus();
  if (document.activeElement === frame) frame.blur();
}
