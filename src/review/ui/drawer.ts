/** In a narrow window, a panel covers the workspace and acts as a dialog. */
import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";

export type Side = "left" | "right";

const isDialogOpen = () => document.querySelector("dialog[open]") !== null;

/**
 * The keys of the workspace do nothing while the user cannot see it, or writes a
 * comment.
 */
export const isWorkspaceCovered = () =>
  document.querySelector("dialog[open], [aria-modal=true], .commentBox") !==
  null;

/** For the element around a panel. Empty while nothing covers the workspace. */
type DrawerProps = (label: string) =>
  | {
      ref: RefObject<HTMLDivElement | null>;
      role: "dialog";
      "aria-modal": true;
      "aria-label": string;
      tabIndex: -1;
    }
  | undefined;

/**
 * Moves the focus into the open panel, and back when it closes. Everything else
 * must be `inert`. That does not reach the page inside a preview, so a play
 * function can still use the focus there.
 */
export function useDrawer(side: Side | null, close: () => void): DrawerProps {
  const ref = useRef<HTMLDivElement>(null);
  const before = useRef<Element | null>(null);
  const latest = useRef(close);
  useLayoutEffect(() => {
    latest.current = close;
  });
  useLayoutEffect(() => {
    if (!side) return;
    before.current = document.activeElement;
    ref.current?.focus();
  }, [side]);
  useEffect(() => {
    if (!side) return;
    const stop = new AbortController();
    const { signal } = stop;
    function press(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (isDialogOpen()) return;
      event.preventDefault();
      latest.current();
    }
    function touch({ target }: PointerEvent) {
      if (isDialogOpen()) return;
      if (target instanceof Node && !ref.current?.contains(target))
        latest.current();
    }
    window.addEventListener("keydown", press, { signal });
    window.addEventListener("pointerdown", touch, { signal });
    return () => {
      stop.abort();
      // The page can already have another place for it.
      if (document.activeElement !== document.body) return;
      const last = before.current;
      const isUsable =
        last instanceof HTMLElement &&
        last !== document.body &&
        last.isConnected;
      const target = isUsable
        ? last
        : document.querySelector<HTMLElement>(`[data-panel=${side}]`);
      target?.focus();
    };
  }, [side]);
  return (label) =>
    side
      ? {
          ...{ ref, role: "dialog", "aria-modal": true, tabIndex: -1 },
          "aria-label": label,
        }
      : undefined;
}
