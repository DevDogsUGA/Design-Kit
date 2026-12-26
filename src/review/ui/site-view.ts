/** What the reviewer and the pages can change in the site view. */
import { useRef } from "react";
import { choose, formatSiteAddress, type SiteView } from "../address";
import type { PageFrame } from "../arrange";
import { followPages } from "../site";
import { useStudio } from "./context";
import type { PickEvent } from "./palette-search";
import type { PageMove } from "./site-frame";
import { navigate } from "./use-address";

/** More than this within a few seconds is a circle, and no redirect. */
const MOST_ANSWERS = 3;
const CIRCLE_MS = 5000;

export interface SiteActions {
  page: (path: string, event?: PickEvent) => void;
  device: (id: SiteView["devices"][0], event?: PickEvent) => void;
  theme: (id: SiteView["themes"][0], event?: PickEvent) => void;
  isolate: (frame: PageFrame) => void;
  /** Takes the outline away. */
  clear: () => void;
  move: (move: PageMove) => void;
  outside: (url: string) => void;
}

export function useSiteActions({
  site,
  adds,
  say,
}: {
  site: SiteView | null;
  /** True when a click adds to the selection. */
  adds: (event?: PickEvent) => boolean;
  say: (text: string) => void;
}): SiteActions | null {
  const { project } = useStudio();
  const answers = useRef<number[]>([]);
  if (!site) return null;
  const show = (change: Partial<SiteView>, how: "push" | "replace") =>
    navigate(formatSiteAddress({ ...site, ...change }, project), how);
  const nonEmpty = <T>(
    [first, ...rest]: T[],
    known: [T, ...T[]],
  ): [T, ...T[]] => (first === undefined ? known : [first, ...rest]);

  return {
    page: (path, event) =>
      show(
        {
          pages: nonEmpty(choose(site.pages, path, adds(event)), site.pages),
          item: null,
        },
        "push",
      ),
    device: (id, event) =>
      show(
        {
          devices: nonEmpty(
            choose(site.devices, id, adds(event)),
            site.devices,
          ),
        },
        "replace",
      ),
    theme: (id, event) =>
      show(
        {
          themes: nonEmpty(choose(site.themes, id, adds(event)), site.themes),
        },
        "replace",
      ),
    isolate: ({ page, device, theme }) =>
      show({ pages: [page], devices: [device], themes: [theme] }, "replace"),
    clear: () => show({ item: null }, "replace"),
    move({ from, to, how, isAnswer }) {
      const pages = followPages(site.pages, from, to);
      if (!pages) return;
      const hasFollowers = site.devices.length * site.themes.length > 1;
      if (isAnswer && hasFollowers) {
        // One device can send the page on to an address that another device
        // sends back. Then each one stays where it is.
        const now = Date.now();
        const recent = answers.current.filter((at) => now - at < CIRCLE_MS);
        answers.current = [...recent, now];
        if (recent.length === MOST_ANSWERS)
          say(
            "These frames send each other to other pages, so they stopped following each other.",
          );
        if (recent.length >= MOST_ANSWERS) return;
      }
      const isNew = how === "push";
      show(
        {
          pages: nonEmpty(pages, site.pages),
          ...(isNew && { item: null }),
        },
        how,
      );
    },
    outside: (url) =>
      say(
        `This link leads to another site, ${url}. The preview stays on this one.`,
      ),
  };
}
