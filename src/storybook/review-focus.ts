/**
 * Several previews are on the page of the studio, and only one of them can have
 * the focus. When a play function focuses a button, another preview takes the
 * focus away right after it, or the studio takes it back for the user. The next
 * key would then go to the body, and the play function would fail.
 *
 * So the story does not see that loss. `document.activeElement` still gives the
 * last element, and no blur event reaches the story until its own focus moves.
 * That ends when the user clicks into the page or tabs through it. Call the
 * returned function when the page starts a story. `onTake` runs when the page
 * gets the focus and the user did not click into it.
 */
export function keepFocus(onTake: () => void): () => void {
  let isOn = true;
  /** The story itself takes the focus from the element. */
  let isLeaving = false;
  let kept: HTMLElement | SVGElement | null = null;
  /** Its focus came back, and `focusin` follows the `focus` event. */
  let returned: EventTarget | null = null;
  const hasFocus = document.hasFocus.bind(document);
  const readActive = Object.getOwnPropertyDescriptor(
    Document.prototype,
    "activeElement",
  )?.get;
  if (!readActive) return () => {};
  const activeNow = () => readActive.call(document) as Element | null;

  /** The events that the browser sends when the focus moves inside a page. */
  function sendBlur(element: Element, relatedTarget: EventTarget | null) {
    const options = { composed: true, relatedTarget };
    element.dispatchEvent(new FocusEvent("blur", options));
    element.dispatchEvent(
      new FocusEvent("focusout", { ...options, bubbles: true }),
    );
  }
  function letGo(next: EventTarget | null) {
    const last = kept;
    kept = null;
    if (last?.isConnected && last !== activeNow()) sendBlur(last, next);
  }

  Object.defineProperty(document, "activeElement", {
    configurable: true,
    get: () => {
      const active = activeNow();
      if (active && active !== document.body) return active;
      return kept?.isConnected ? kept : active;
    },
  });
  Object.defineProperty(document, "hasFocus", {
    configurable: true,
    value: () => isOn || hasFocus(),
  });
  for (const { prototype } of [HTMLElement, SVGElement]) {
    const blur = prototype.blur;
    prototype.blur = function (this: HTMLElement | SVGElement) {
      if (this === kept) letGo(null);
      isLeaving = true;
      try {
        blur.call(this);
      } finally {
        isLeaving = false;
      }
    };
  }

  function lose(event: FocusEvent) {
    const { target, relatedTarget } = event;
    // `document.hasFocus()` is still true when the page loses the focus.
    if (!isOn || !event.isTrusted || relatedTarget || isLeaving) return;
    if (target instanceof HTMLElement || target instanceof SVGElement)
      kept = target;
    event.stopImmediatePropagation();
  }
  function gain(event: FocusEvent) {
    const { target, type } = event;
    if (!event.isTrusted) return;
    if (target === window && isOn) onTake();
    if (!(target instanceof Element)) return;
    if (type === "focusin" && target === returned) {
      returned = null;
      event.stopImmediatePropagation();
    } else if (type === "focus" && target === kept) {
      kept = null;
      returned = target;
      event.stopImmediatePropagation();
    } else if (kept) letGo(target);
  }
  function stop(event: PointerEvent | KeyboardEvent) {
    // A play function sends its own events, which are not trusted.
    if (!event.isTrusted || ("key" in event && event.key !== "Tab")) return;
    isOn = false;
    letGo(null);
  }
  window.addEventListener("blur", lose, true);
  window.addEventListener("focusout", lose, true);
  window.addEventListener("focus", gain, true);
  window.addEventListener("focusin", gain, true);
  window.addEventListener("pointerdown", stop, true);
  window.addEventListener("keydown", stop, true);
  return () => {
    isOn = true;
  };
}
