/**
 * The studio's address is the only record of what is on screen, so Back,
 * Forward, a reload and a copied link all work.
 *
 *   /library/ui-button?story=outline,ghost&screen=phone&theme=dark
 *
 * A value that equals the default stays out of the address.
 */
import type { ColorScheme } from "../theme/types";
import type { ReviewItem } from "./items";
import { DEVICE_IDS, type Device, type ReviewProject } from "./project";

export const LIBRARY_PATH = "/library/";
export const REVIEW_PATH = "/review/";
export const SITE_PATH = "/site/";
/** The server answers these with the studio's page. */
export const PAGE_PATHS = [LIBRARY_PATH, REVIEW_PATH, SITE_PATH] as const;

type NonEmpty<T> = [T, ...T[]];

export interface View {
  /** Missing when the address names no item, or one that does not exist. */
  item: ReviewItem | null;
  /** The name in the address, for a message about a missing item. */
  requested: string | null;
  /** Slugs of the stories on screen. Empty only without an item. */
  stories: string[];
  devices: NonEmpty<Device>;
  themes: NonEmpty<ColorScheme>;
}

type Project = Pick<ReviewProject, "items" | "colorSchemes">;

function isNonEmpty<T>(list: T[]): list is NonEmpty<T> {
  return list.length > 0;
}

/** The known values of a comma-separated parameter, in the order of `known`. */
function read<T extends string>(
  params: URLSearchParams,
  name: string,
  known: readonly T[],
): T[] {
  const asked = params.get(name)?.split(",") ?? [];
  return known.filter((value) => asked.includes(value));
}

export function readAddress(
  { pathname, search }: { pathname: string; search: string },
  { items, colorSchemes }: Project,
): View {
  const params = new URLSearchParams(search);
  let requested: string | null = null;
  if (pathname.startsWith(LIBRARY_PATH)) {
    const part = pathname.slice(LIBRARY_PATH.length);
    try {
      requested = decodeURIComponent(part) || null;
    } catch {
      requested = part;
    }
  }
  const item = items.find(({ id }) => id === requested) ?? null;
  const slugs = item?.stories.map(({ slug }) => slug) ?? [];
  // Stories keep the order in which they were added. Props edit the last one.
  const asked = new Set(params.get("story")?.split(","));
  const stories = [...asked].filter((slug) => slugs.includes(slug));
  const devices = read(params, "screen", DEVICE_IDS);
  const themes = read(params, "theme", colorSchemes);
  return {
    item,
    requested,
    stories: stories.length > 0 ? stories : slugs.slice(0, 1),
    devices: isNonEmpty(devices) ? devices : ["desktop"],
    themes: isNonEmpty(themes) ? themes : [colorSchemes[0] ?? "light"],
  };
}

export function formatAddress(
  view: Pick<View, "stories" | "devices" | "themes"> & { item: ReviewItem },
  { colorSchemes }: Pick<Project, "colorSchemes">,
): string {
  const values = [
    ["story", view.stories, view.item.stories[0].slug],
    ["screen", view.devices, "desktop"],
    ["theme", view.themes, colorSchemes[0] ?? "light"],
  ] as const;
  const query = values
    .filter(([, list, first]) => list.length > 0 && list.join() !== first)
    // The values are ids, and a comma is legal in a query.
    .map(([name, list]) => `${name}=${list.map(encodeURIComponent).join(",")}`)
    .join("&");
  const path = LIBRARY_PATH + encodeURIComponent(view.item.id);
  return query ? `${path}?${query}` : path;
}

/**
 * A plain click replaces the selection. Adding keeps the rest, and removes a
 * value that is already there unless it is the last one.
 */
export function choose<T>(list: readonly T[], value: T, add: boolean): T[] {
  if (!add) return [value];
  if (!list.includes(value)) return [...list, value];
  return list.length > 1 ? list.filter((other) => other !== value) : [...list];
}
