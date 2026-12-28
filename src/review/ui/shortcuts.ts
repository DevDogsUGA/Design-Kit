/** The keys of the workspace, also while the focus is in a preview. */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { isWorkspaceCovered } from "./drawer";

export const isMac = /Mac|iPhone|iPad/.test(navigator.userAgent);
/** A click adds to the selection while the reviewer holds it. */
export const COMPARE_KEY = isMac ? "⌘" : "Ctrl";
export const INSPECT_KEY = "I";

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

/** The name of a key in tooltips. */
function nameOf({ key }: KeyboardEvent): string {
  if (key === "Control" || key === "Meta") return COMPARE_KEY;
  // Without Shift, it is on the same key.
  return key === "=" ? "+" : key.toUpperCase();
}
const hasModifier = ({ ctrlKey, metaKey, altKey }: KeyboardEvent) =>
  ctrlKey || metaKey || altKey;

const NONE: ReadonlySet<string> = new Set();
/** Names of the keys that are down. */
let held = NONE;
const listeners = new Set<() => void>();
function setHeld(next: ReadonlySet<string>) {
  if (next.size === 0 && held.size === 0) return;
  held = next;
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** True while the reviewer holds a key, so its button can show that. */
export const useIsHeld = (name: string | undefined): boolean =>
  useSyncExternalStore(subscribe, () => name !== undefined && held.has(name));

/**
 * Forgets the keys when the focus left the browser window, which then gets no
 * "keyup". A preview that has the focus sends its keys, so it does not count.
 */
export function checkFocus() {
  setTimeout(() => {
    if (!document.hasFocus()) setHeld(NONE);
  });
}

/** Follows the keys that are down. The studio uses it once. */
export function useHeldKeys() {
  useEffect(() => {
    function down(event: KeyboardEvent) {
      const name = nameOf(event);
      if (event.repeat) {
        // A pick moves the focus to the text of the comment.
        if (name === INSPECT_KEY && held.has(name)) event.preventDefault();
        return;
      }
      if (isTyping(event) || isWorkspaceCovered()) return;
      // A Mac sends no "keyup" for a key that goes up while Command is down.
      if (event.key === "Meta") setHeld(new Set([name]));
      else if (name === COMPARE_KEY) setHeld(new Set([...held, name]));
      else if (!hasModifier(event)) setHeld(new Set([...held, name]));
    }
    function up(event: KeyboardEvent) {
      const name = nameOf(event);
      if (held.has(name))
        setHeld(new Set([...held].filter((other) => other !== name)));
    }
    /** Another window can get the "keyup". */
    function move({ ctrlKey, metaKey }: PointerEvent) {
      if (held.has(COMPARE_KEY) && !ctrlKey && !metaKey) setHeld(NONE);
    }
    const stop = new AbortController();
    const options = { capture: true, signal: stop.signal };
    window.addEventListener("keydown", down, options);
    window.addEventListener("keyup", up, options);
    window.addEventListener("pointermove", move, options);
    window.addEventListener("blur", checkFocus, options);
    return () => {
      stop.abort();
      setHeld(NONE);
    };
  }, []);
}

/** Zooming goes on while the key is down. */
const REPEATS: readonly string[] = ["+", "-"];

/** Runs an action by the name of its key, except while someone types. */
export function useShortcuts(actions: Readonly<Record<string, () => void>>) {
  const latest = useRef(actions);
  useLayoutEffect(() => {
    latest.current = actions;
  });
  useEffect(() => {
    function press(event: KeyboardEvent) {
      if (event.defaultPrevented || hasModifier(event)) return;
      const name = nameOf(event);
      if (event.repeat && !REPEATS.includes(name)) return;
      if (isTyping(event) || isWorkspaceCovered()) return;
      const action = Object.hasOwn(latest.current, name)
        ? latest.current[name]
        : undefined;
      if (!action) return;
      event.preventDefault();
      action();
    }
    window.addEventListener("keydown", press);
    return () => window.removeEventListener("keydown", press);
  }, []);
}
