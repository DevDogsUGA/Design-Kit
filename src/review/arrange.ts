/** How the selected previews are placed on the canvas. */
import type { ColorScheme } from "../theme/types";
import type { ShownVersion } from "./address";
import type { ReviewRect } from "./frame-messages";
import type { ReviewStory } from "./items";
import { DEVICE_IDS, type Device, DEVICES } from "./project";

export interface Frame {
  /** Stays the same when only the story changes, so its page stays open. */
  id: string;
  /** Its place in the grid. A design without the story leaves its place empty. */
  at: number;
  /** Design id, or BUILT. */
  design: string;
  story: ReviewStory;
  /** The design has no such story, so this is its first one. */
  isOtherStory: boolean;
  device: Device;
  theme: ColorScheme;
}

export interface Arrangement {
  frames: Frame[];
  /** Places in the grid, with the empty ones. */
  places: number;
  /** Column counts that end each row after a complete group. */
  columns: number[];
  /** What differs between the frames. A label names only this. */
  varying: ("design" | "device" | "theme" | "story")[];
}

/**
 * Every combination. The devices of one design stay together, then the designs
 * of one theme, then the themes of one story.
 */
export function arrange(selected: {
  versions: readonly ShownVersion[];
  /** Slugs. */
  stories: readonly string[];
  devices: readonly Device[];
  themes: readonly ColorScheme[];
}): Arrangement {
  const { versions, stories } = selected;
  const devices = DEVICE_IDS.filter((id) => selected.devices.includes(id));
  const themes = (["light", "dark"] as const).filter((id) =>
    selected.themes.includes(id),
  );
  const places = stories.flatMap((slug, storyIndex) =>
    themes.flatMap((theme) =>
      versions.flatMap(({ design, stories: own }, designIndex) => {
        const same = own.find((story) => story.slug === slug);
        const story = same ?? (stories.length === 1 ? own[0] : null);
        return devices.map((device) => ({
          id: `${storyIndex}/${theme}/${designIndex}/${device}`,
          isOtherStory: !same,
          ...{ design, story, device, theme },
        }));
      }),
    ),
  );
  const columns = [1];
  for (const { length } of [devices, versions, themes, stories])
    if (length > 1) columns.push((columns.at(-1) ?? 1) * length);
  const varying: Arrangement["varying"] = [];
  if (versions.length > 1) varying.push("design");
  if (devices.length > 1) varying.push("device");
  if (themes.length > 1) varying.push("theme");
  if (stories.length > 1) varying.push("story");
  return {
    frames: places.flatMap(({ story, ...place }, at) =>
      story ? [{ ...place, story, at }] : [],
    ),
    places: places.length,
    columns,
    varying,
  };
}

/** One page of the site on one device. */
export interface PageFrame {
  /** Stays the same when only the page changes, so its window stays open. */
  id: string;
  at: number;
  /** Path of the page, with its query. */
  page: string;
  device: Device;
  theme: ColorScheme;
}

export interface PageArrangement {
  frames: PageFrame[];
  places: number;
  columns: number[];
  varying: ("device" | "theme" | "page")[];
}

/** The devices of one page stay together, then the themes of one page. */
export function arrangePages(selected: {
  pages: readonly string[];
  devices: readonly Device[];
  themes: readonly ColorScheme[];
}): PageArrangement {
  const { pages } = selected;
  const devices = DEVICE_IDS.filter((id) => selected.devices.includes(id));
  const themes = (["light", "dark"] as const).filter((id) =>
    selected.themes.includes(id),
  );
  const frames = pages.flatMap((page, index) =>
    themes.flatMap((theme) =>
      devices.map((device) => ({
        id: `${index}/${theme}/${device}`,
        ...{ page, device, theme },
      })),
    ),
  );
  const columns = [1];
  for (const { length } of [devices, themes, pages])
    if (length > 1) columns.push((columns.at(-1) ?? 1) * length);
  const varying: PageArrangement["varying"] = [];
  if (devices.length > 1) varying.push("device");
  if (themes.length > 1) varying.push("theme");
  if (pages.length > 1) varying.push("page");
  return {
    frames: frames.map((frame, at) => ({ ...frame, at })),
    places: frames.length,
    ...{ columns, varying },
  };
}

export interface Size {
  width: number;
  height: number;
}

/** Space around the content, for focus rings and shadows. */
const MARGIN = 24;
const SMALLEST = 240;

/** The part of the device to show, or all of it before the first message. */
export function crop(rect: ReviewRect | null, device: Size): ReviewRect {
  if (!rect) return { x: 0, y: 0, ...device };
  // The space is the same on both sides, also when the content is near an edge.
  const sides = Math.min(MARGIN, rect.x) * 2;
  const ends = Math.min(MARGIN, rect.y) * 2;
  const width = Math.min(device.width, Math.max(SMALLEST, rect.width + sides));
  const height = Math.min(device.height, rect.height + ends);
  const place = (start: number, size: number, shown: number, all: number) =>
    Math.max(0, Math.min(all - shown, start + (size - shown) / 2));
  return {
    x: place(rect.x, rect.width, width, device.width),
    y: place(rect.y, rect.height, height, device.height),
    width,
    height,
  };
}

/** The column count that shows the frames at the largest scale. */
export function bestColumns<Shown>(
  {
    frames,
    places,
    columns,
  }: { frames: readonly Shown[] } & Pick<Arrangement, "places" | "columns">,
  sizeOf: (frame: Shown) => Size,
  area: Size,
): number {
  const sizes = frames.map(sizeOf);
  const tallest = Math.max(0, ...sizes.map(({ height }) => height));
  function scale(count: number): number {
    const width = sizes
      .slice(0, count)
      .reduce((sum, size) => sum + size.width + 44, 0);
    const height = (places / count) * (tallest + 70);
    return Math.min(area.width / width, area.height / height, 1);
  }
  // Fewer columns must be clearly better, so small changes move nothing and the
  // devices of one theme share a row where they fit.
  return columns.reduceRight(
    (best, count) => (scale(count) > scale(best) * 1.05 ? count : best),
    columns.at(-1) ?? 1,
  );
}

export function labelOf(
  frame: Frame,
  varying: Arrangement["varying"],
  nameOf: (design: string) => string,
): string {
  const names = {
    design: nameOf(frame.design),
    device: DEVICES[frame.device].name,
    theme: frame.theme === "dark" ? "Dark" : "Light",
    story: frame.story.name,
  };
  const shown = varying.map((key) => names[key]);
  if (frame.isOtherStory) shown.push(names.story);
  return shown.join(", ");
}
