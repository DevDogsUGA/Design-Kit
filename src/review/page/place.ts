/**
 * Where the person is on the page. It is in the hash of the address, so Back and
 * a reload work in every folder of a static site.
 *
 *   #/design/apps%2Fweb%2Fcard.stories.tsx
 */
import { useSyncExternalStore } from "react";

export const STEPS = ["design", "code", "finish"] as const;
export type Step = (typeof STEPS)[number];

export interface Place {
  step: Step;
  /** The key of an item. It can name one that does not exist. */
  story: string | null;
}

export function readPlace(hash: string): Place {
  const [, name, ...rest] = hash.replace(/^#/, "").split("/");
  const step = STEPS.find((one) => one === name) ?? "design";
  try {
    return { step, story: decodeURIComponent(rest.join("/")) || null };
  } catch {
    return { step, story: null };
  }
}

export const placeLink = (step: Step, story: string | null = null): string =>
  `#/${step}${story === null ? "" : `/${encodeURIComponent(story)}`}`;

function watch(listener: () => void): () => void {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
}

export const usePlace = (): Place =>
  readPlace(useSyncExternalStore(watch, () => location.hash));
