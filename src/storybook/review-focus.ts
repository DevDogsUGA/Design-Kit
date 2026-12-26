/**
 * Several previews are on the page of the studio, and only one of them can have
 * the focus. When a play function focuses a button, another preview takes the
 * focus away right after it, or the studio takes it back for the user. The next
 * key would then go to the body, and the play function would fail.
 *
 * So the story does not see that loss. `document.activeElement` still gives the
 * last element, and no blur event reaches the story until its own focus moves.
 * That ends when the user clicks into the page or tabs through it.
 *
 * A loss that the story causes stays visible, such as a field that it disables.
 * Otherwise a check of the focus could pass here and fail in its own window.
 */
export function keepFocus(report: {
  /** The page got the focus, and the user did not click into it. */
  onTake: () => void;
  /** The user clicked into the page. */
  onEnter: () => void;
}): {
  /** Call it when the page starts a story. */
  restart: () => void;
  /** Puts the focus back where the user had it in this page. */
  restore: () => void;
} {
  let isOn = true;
  /** The story itself takes the focus from the element. */
  let isLeaving = false;
  let kept: HTMLElement | SVGElement | null = null;
  /** Its focus came back, and `focusin` follows the `focus` event. */
  let returned: EventTarget | null = null;
  /** The Tab key could reach the element when it got the focus. */
  let wasInOrder = false;
  /** Had the focus when the page lost it, also after the user came in. */
  let lost: HTMLElement | SVGElement | null = null;
  const hasFocus = document.hasFocus.bind(document);
  const readActive = Object.getOwnPropertyDescriptor(
    Document.prototype,
    "activeElement",
  )?.get;
  if (!readActive) return { restart: () => {}, restore: () => {} };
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

  /** The browser takes the focus from an element that can no longer have it. */
  const canHaveFocus = (element: HTMLElement | SVGElement) =>
    isUsable(element) && (!wasInOrder || isInOrder(element));
  function dropUnusable() {
    if (kept && !canHaveFocus(kept)) letGo(null);
  }
  function watch() {
    if (!kept) return;
    dropUnusable();
    requestAnimationFrame(watch);
  }
  // An element that comes back to another place has lost the focus too.
  const moves = new MutationObserver((records) => {
    const isGone = records.some(({ removedNodes }) =>
      [...removedNodes].some((node) => node.contains(kept)),
    );
    if (kept && isGone) letGo(null);
    if (!kept) moves.disconnect();
  });
  function keep(element: HTMLElement | SVGElement) {
    if (kept === element) return;
    kept = element;
    moves.observe(document, { childList: true, subtree: true });
    requestAnimationFrame(watch);
    // The page itself lost the focus only when it has none after the event.
    setTimeout(() => {
      if (kept === element && hasFocus() && activeNow() !== element)
        letGo(null);
    });
  }

  Object.defineProperty(document, "activeElement", {
    configurable: true,
    get: () => {
      const active = activeNow();
      if (active && active !== document.body) return active;
      dropUnusable();
      return kept ?? active;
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
    if (!event.isTrusted || relatedTarget || isLeaving) return;
    if (target instanceof HTMLElement || target instanceof SVGElement) {
      if (!canHaveFocus(target)) return;
      lost = target;
      // `document.hasFocus()` is still true when the page loses the focus.
      if (isOn) keep(target);
    }
    if (isOn) event.stopImmediatePropagation();
  }
  function gain(event: FocusEvent) {
    const { target, type } = event;
    if (!event.isTrusted) return;
    if (target === window && isOn) report.onTake();
    if (!(target instanceof Element)) return;
    lost = null;
    if (target instanceof HTMLElement || target instanceof SVGElement)
      wasInOrder = isInOrder(target);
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
    lost = null;
    letGo(null);
    report.onEnter();
  }
  window.addEventListener("blur", lose, true);
  window.addEventListener("focusout", lose, true);
  window.addEventListener("focus", gain, true);
  window.addEventListener("focusin", gain, true);
  window.addEventListener("pointerdown", stop, true);
  window.addEventListener("keydown", stop, true);
  return {
    restart: () => {
      isOn = true;
    },
    restore: () => {
      const element = kept ?? lost;
      if (element?.isConnected) element.focus();
      else window.focus();
    },
  };
}

function isUsable(element: Element): boolean {
  return (
    element.isConnected &&
    !element.matches(":disabled") &&
    !element.closest("[inert]") &&
    element.checkVisibility({ visibilityProperty: true })
  );
}

/** False for a dialog, which can have the focus without a `tabindex`. */
function isInOrder(element: HTMLElement | SVGElement): boolean {
  return (
    element.tabIndex >= 0 ||
    element.hasAttribute("tabindex") ||
    (element instanceof HTMLElement && element.isContentEditable)
  );
}
