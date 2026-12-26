/**
 * The studio's address is the only record of what is on screen, so Back,
 * Forward, a reload and a copied link all work.
 *
 *   /library/ui-button?story=outline,ghost&screen=phone&theme=dark
 *   /review/ui-button/decisions?design=field,orbit
 *   /site/events/42?screen=desktop,phone&with=/about
 *
 * A value that equals the default stays out of the address. The defaults depend
 * on the step, so a link to a step shows what that step needs.
 */
import type { ColorScheme } from "../theme/types";
import { REVIEW_STEPS, type ReviewStep } from "./contract";
import type { ReviewItem, ReviewStory } from "./items";
import { DEVICE_IDS, type Device, type ReviewProject } from "./project";
import { SITE_PAGE } from "./site";

export const LIBRARY_PATH = "/library/";
export const REVIEW_PATH = "/review/";
export const SITE_PATH = "/site/";
/** The server answers these with the studio's page. */
export const PAGE_PATHS = [LIBRARY_PATH, REVIEW_PATH, SITE_PATH] as const;

/**
 * The real component, next to its designs. A design's id has no underscore, so
 * this is never the id of a design.
 */
export const BUILT = "_built";

type NonEmpty<T> = [T, ...T[]];

export type Area = "library" | "review";

export interface View {
  area: Area;
  /** Null in the Library, and when an address in Review names no step. */
  step: ReviewStep | null;
  /** Missing when the address names no item, or one that does not exist. */
  item: ReviewItem | null;
  /** The name in the address, for a message about a missing item. */
  requested: string | null;
  /** Ids of the designs on screen, or BUILT. */
  designs: NonEmpty<string>;
  /** Slugs of the stories on screen. Empty only without an item. */
  stories: string[];
  /** False when `stories` is only the default. */
  namesStory: boolean;
  devices: NonEmpty<Device>;
  themes: NonEmpty<ColorScheme>;
}

type Project = Pick<ReviewProject, "items" | "colorSchemes">;

/** One way to show an item: its real component, or one of its designs. */
export interface ShownVersion {
  /** Design id, or BUILT. */
  design: string;
  file: string;
  stories: readonly [ReviewStory, ...ReviewStory[]];
}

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

/** The real component comes first. A planned item has only its designs. */
export function versionsOf(item: ReviewItem): ShownVersion[] {
  const { file, stories, isBuilt, versions } = item;
  const built = { design: BUILT, file, stories };
  return isBuilt || versions.length === 0 ? [built, ...versions] : versions;
}

/** The stories of these versions, once each. Two versions can share a slug. */
export function storiesOf(versions: readonly ShownVersion[]): ReviewStory[] {
  const found = new Map<string, ReviewStory>();
  for (const story of versions.flatMap(({ stories }) => stories))
    if (!found.has(story.slug)) found.set(story.slug, story);
  return [...found.values()];
}

/** The reviewer approves the app's code, so these steps show no design. */
export function showsOnlyBuilt(item: ReviewItem, step: View["step"]): boolean {
  return (
    item.isBuilt &&
    (step === "variations" || step === "checks" || step === "approve")
  );
}

function defaultDesigns(
  item: ReviewItem,
  { area, step }: Pick<View, "area" | "step">,
): NonEmpty<string> {
  const designs = item.versions.map(({ design }) => design);
  const compares = area === "review" && (step === "decisions" || !item.isBuilt);
  if (compares && isNonEmpty(designs)) return designs;
  return [item.isBuilt ? BUILT : (designs[0] ?? BUILT)];
}

/** One device and theme, or all of them while variations are reviewed. */
function defaultScreens(
  { step }: Pick<View, "step">,
  colorSchemes: readonly ColorScheme[],
): Pick<View, "devices" | "themes"> {
  const [first = "light", ...rest] = colorSchemes;
  return step === "variations"
    ? { devices: [...DEVICE_IDS], themes: [first, ...rest] }
    : { devices: ["desktop"], themes: [first] };
}

function firstStory(item: ReviewItem, designs: readonly string[]): ReviewStory {
  const shown = versionsOf(item).find(({ design }) => designs.includes(design));
  return (shown ?? item).stories[0];
}

function readPath(pathname: string): Pick<View, "area" | "step" | "requested"> {
  const area = pathname.startsWith(REVIEW_PATH) ? "review" : "library";
  const base = area === "review" ? REVIEW_PATH : LIBRARY_PATH;
  if (!pathname.startsWith(base)) return { area, step: null, requested: null };
  const rest = pathname.slice(base.length);
  const [part = "", name] = area === "review" ? rest.split("/") : [rest];
  const step = REVIEW_STEPS.find((id) => id === name) ?? null;
  try {
    return { area, step, requested: decodeURIComponent(part) || null };
  } catch {
    return { area, step, requested: part };
  }
}

export function readAddress(
  { pathname, search }: { pathname: string; search: string },
  { items, colorSchemes }: Project,
): View {
  const params = new URLSearchParams(search);
  const place = readPath(pathname);
  const item = items.find(({ id }) => id === place.requested) ?? null;
  const usual = defaultScreens(place, colorSchemes);
  const devices = read(params, "screen", DEVICE_IDS);
  const themes = read(params, "theme", colorSchemes);
  const screens = {
    devices: isNonEmpty(devices) ? devices : usual.devices,
    themes: isNonEmpty(themes) ? themes : usual.themes,
  };
  if (!item)
    return {
      ...place,
      ...screens,
      item,
      designs: [BUILT],
      stories: [],
      namesStory: false,
    };
  const versions = versionsOf(item);
  const known = versions.map(({ design }) => design);
  const picked = showsOnlyBuilt(item, place.step)
    ? []
    : read(params, "design", known);
  const designs = isNonEmpty(picked) ? picked : defaultDesigns(item, place);
  const slugs = storiesOf(versions).map(({ slug }) => slug);
  // Stories keep the order in which they were added. Props edit the last one.
  const asked = new Set(params.get("story")?.split(","));
  const stories = [...asked].filter((slug) => slugs.includes(slug));
  return {
    ...place,
    ...screens,
    item,
    designs,
    stories: stories.length > 0 ? stories : [firstStory(item, designs).slug],
    namesStory: stories.length > 0,
  };
}

/** What a link leads to. A missing or empty list means the default. */
export interface Target {
  area: Area;
  step?: ReviewStep | null;
  item: ReviewItem;
  designs?: readonly string[];
  stories?: readonly string[];
  devices?: readonly Device[];
  themes?: readonly ColorScheme[];
}

export function formatAddress(
  { area, step = null, item, ...lists }: Target,
  { colorSchemes }: Pick<Project, "colorSchemes">,
): string {
  const place = { area, step };
  const screens = defaultScreens(place, colorSchemes);
  const usual = defaultDesigns(item, place);
  const picked = showsOnlyBuilt(item, step) ? [] : (lists.designs ?? []);
  const designs = picked.length > 0 ? picked : usual;
  // One selection has one address, whatever the order of the clicks.
  const inOrder = <T>(known: readonly T[], list: readonly T[] = []) =>
    known.filter((value) => list.includes(value));
  const values: [name: string, list: readonly string[], usual: string][] = [
    [
      "story",
      lists.stories ?? [],
      // Without a story, the variations open at the first one that is pending.
      step === "variations" ? "" : firstStory(item, designs).slug,
    ],
    [
      "design",
      inOrder(
        versionsOf(item).map(({ design }) => design),
        designs,
      ),
      usual.join(),
    ],
    ["screen", inOrder(DEVICE_IDS, lists.devices), screens.devices.join()],
    ["theme", inOrder(colorSchemes, lists.themes), screens.themes.join()],
  ];
  const query = values
    .filter(([, list, usual]) => list.length > 0 && list.join() !== usual)
    // The values are ids, and a comma is legal in a query.
    .map(([name, list]) => `${name}=${list.map(encodeURIComponent).join(",")}`)
    .join("&");
  const base = area === "library" ? LIBRARY_PATH : REVIEW_PATH;
  const path = base + encodeURIComponent(item.id) + (step ? `/${step}` : "");
  return query ? `${path}?${query}` : path;
}

// ---- The site

/** The site preview. A page is its path with its own query and hash. */
export interface SiteView {
  pages: NonEmpty<string>;
  devices: NonEmpty<Device>;
  themes: NonEmpty<ColorScheme>;
  /** Id of the item that the pages outline. */
  item: string | null;
}

interface Schemes {
  colorSchemes: readonly ColorScheme[];
}

/**
 * `query` holds the query and the hash of the first page, so its names cannot be
 * mistaken for the studio's own. `with` holds each other page. Null for an
 * address of another view.
 */
export function readSiteAddress(
  { pathname, search }: { pathname: string; search: string },
  { colorSchemes }: Schemes,
): SiteView | null {
  if (!pathname.startsWith(SITE_PATH)) return null;
  const params = new URLSearchParams(search);
  const path = pathname.slice(SITE_PATH.length - 1);
  const query = params.get("query") ?? "";
  const asked = [
    /^[?#]/.test(query) ? path + query : path,
    ...params.getAll("with"),
  ].filter((page) => SITE_PAGE.test(page));
  const pages = [...new Set(asked)];
  const usual = defaultScreens({ step: null }, colorSchemes);
  const devices = read(params, "screen", DEVICE_IDS);
  const themes = read(params, "theme", colorSchemes);
  return {
    pages: isNonEmpty(pages) ? pages : ["/"],
    devices: isNonEmpty(devices) ? devices : usual.devices,
    themes: isNonEmpty(themes) ? themes : usual.themes,
    item: params.get("item") || null,
  };
}

export function formatSiteAddress(
  {
    pages: [first = "/", ...others],
    item = null,
    ...lists
  }: Partial<Pick<SiteView, "item">> & {
    pages: readonly string[];
    devices?: readonly Device[];
    themes?: readonly ColorScheme[];
  },
  { colorSchemes }: Schemes,
): string {
  const usual = defaultScreens({ step: null }, colorSchemes);
  const [path = "/"] = first.split(/[?#]/, 1);
  const query = first.slice(path.length);
  const encode = (value: string) =>
    encodeURIComponent(value).replaceAll("%2F", "/");
  const devices = DEVICE_IDS.filter((id) => lists.devices?.includes(id));
  const themes = colorSchemes.filter((id) => lists.themes?.includes(id));
  const isNew = (list: readonly string[], known: readonly string[]) =>
    list.length > 0 && list.join() !== known.join();
  const values = [
    ...(query ? [`query=${encode(query)}`] : []),
    ...others.map((page) => `with=${encode(page)}`),
    ...(item ? [`item=${encodeURIComponent(item)}`] : []),
    ...(isNew(devices, usual.devices) ? [`screen=${devices.join(",")}`] : []),
    ...(isNew(themes, usual.themes) ? [`theme=${themes.join(",")}`] : []),
  ];
  const address = SITE_PATH.slice(0, -1) + path;
  return values.length > 0 ? `${address}?${values.join("&")}` : address;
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
