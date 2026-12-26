import { useSyncExternalStore } from "react";

const CHANGED = "design-kit-address";

function subscribe(notify: () => void): () => void {
  window.addEventListener("popstate", notify);
  window.addEventListener(CHANGED, notify);
  return () => {
    window.removeEventListener("popstate", notify);
    window.removeEventListener(CHANGED, notify);
  };
}

export const currentAddress = () => location.pathname + location.search;

/** The current path and query. The component renders again when it changes. */
export function useAddress(): string {
  return useSyncExternalStore(subscribe, currentAddress);
}

/**
 * "push" adds a history entry, so Back returns here. "replace" is for changes to
 * how the same thing is shown.
 */
export function navigate(address: string, how: "push" | "replace"): void {
  if (address === currentAddress()) return;
  if (how === "push") history.pushState(null, "", address);
  else history.replaceState(null, "", address);
  window.dispatchEvent(new Event(CHANGED));
}
