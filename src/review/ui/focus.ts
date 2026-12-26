import { useEffect } from "react";

/** Time between the Tab key and the focus event of the preview it leads to. */
const TAB_MS = 500;
/** Time for the focus to reach a preview. */
const SETTLE_MS = 50;
/** Time between the message of a preview and the focus that it is about. */
const ARRIVE_MS = 200;

/** A preview on the page of the studio. */
interface Page {
  frame: HTMLIFrameElement;
  /** Asks the page to focus the element that had the focus there. */
  restore: () => void;
}

/** The last element of the studio that had the focus. */
let last: Element | null = null;
/** The preview that the user is in. */
let entered: Page | null = null;
/** Set until the focus reaches something in the studio. */
let tabbedAt = -Infinity;

export function useFocusMemory(): void {
  useEffect(() => {
    const stop = new AbortController();
    const options = { capture: true, signal: stop.signal };
    document.addEventListener(
      "focusin",
      ({ target }) => {
        if (!(target instanceof Element) || target instanceof HTMLIFrameElement)
          return;
        last = target;
        entered = null;
        tabbedAt = -Infinity;
      },
      options,
    );
    document.addEventListener("pointerdown", () => (entered = null), options);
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

/** The user clicked into a preview, so what they type belongs there. */
export function enterPreview(page: Page): void {
  entered = page;
}

/**
 * A story can take the focus with a script. The user gets it back, so the keys
 * of the studio still work and no text that they type gets lost.
 */
export function returnFocus(page: Page, isHidden: boolean): void {
  if (entered && !entered.frame.isConnected) entered = null;
  if (entered?.frame === page.frame) return;
  // The Tab key leads into a preview that the user sees.
  if (!isHidden && performance.now() - tabbedAt < TAB_MS) {
    tabbedAt = -Infinity;
    entered = page;
    return;
  }
  if (entered) {
    // `document.activeElement` can still be this frame, so `focus()` on it does
    // nothing. Its page takes the focus itself.
    entered.frame.focus();
    entered.restore();
    return;
  }
  // The message of the page can be here before the focus event is.
  const end = performance.now() + ARRIVE_MS;
  const giveBack = () => {
    if (entered) return;
    const active = document.activeElement;
    if (!(active instanceof HTMLIFrameElement)) {
      if (performance.now() < end) setTimeout(giveBack, 5);
      return;
    }
    if (last instanceof HTMLElement && last.isConnected) last.focus();
    if (document.activeElement === active) active.blur();
  };
  giveBack();
}
