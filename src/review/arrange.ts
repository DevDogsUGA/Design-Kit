/** How the selected previews are placed on the canvas. */
import type { ColorScheme } from "../theme/types";
import type { ReviewStory } from "./items";
import { DEVICE_IDS, type Device, DEVICES } from "./project";

export interface Frame {
  /** Stays the same when only the story changes, so its page stays open. */
  id: string;
  story: ReviewStory;
  device: Device;
  theme: ColorScheme;
}

export interface Arrangement {
  frames: Frame[];
  /** Column counts that end each row after a complete group. */
  columns: number[];
  /** What differs between the frames. A label names only this. */
  varying: ("device" | "theme" | "story")[];
}

/** Every combination. The devices of one theme and story stay together. */
export function arrange(selected: {
  stories: readonly ReviewStory[];
  devices: readonly Device[];
  themes: readonly ColorScheme[];
}): Arrangement {
  const { stories } = selected;
  const devices = DEVICE_IDS.filter((id) => selected.devices.includes(id));
  const themes = (["light", "dark"] as const).filter((id) =>
    selected.themes.includes(id),
  );
  const frames = stories.flatMap((story, index) =>
    themes.flatMap((theme) =>
      devices.map((device) => ({
        id: `${index}/${theme}/${device}`,
        story,
        device,
        theme,
      })),
    ),
  );
  const columns = [1];
  for (const { length } of [devices, themes, stories])
    if (length > 1) columns.push((columns.at(-1) ?? 1) * length);
  const varying: Arrangement["varying"] = [];
  if (devices.length > 1) varying.push("device");
  if (themes.length > 1) varying.push("theme");
  if (stories.length > 1) varying.push("story");
  return { frames, columns, varying };
}

export interface Size {
  width: number;
  height: number;
}

/** The column count that shows the frames at the largest scale. */
export function bestColumns(
  { frames, columns }: Pick<Arrangement, "frames" | "columns">,
  sizeOf: (frame: Frame) => Size,
  area: Size,
): number {
  const sizes = frames.map(sizeOf);
  const tallest = Math.max(0, ...sizes.map(({ height }) => height));
  function scale(count: number): number {
    const width = sizes
      .slice(0, count)
      .reduce((sum, size) => sum + size.width + 44, 0);
    const height = (frames.length / count) * (tallest + 70);
    return Math.min(area.width / width, area.height / height, 1);
  }
  // A different count must be clearly better, so small changes move nothing.
  return columns.reduce(
    (best, count) => (scale(count) > scale(best) * 1.05 ? count : best),
    columns.at(-1) ?? 1,
  );
}

export function labelOf(frame: Frame, varying: Arrangement["varying"]): string {
  const names = {
    device: DEVICES[frame.device].name,
    theme: frame.theme === "dark" ? "Dark" : "Light",
    story: frame.story.name,
  };
  return varying.map((key) => names[key]).join(", ");
}
