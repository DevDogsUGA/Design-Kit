/** Which variations the reviewer sees at once, and which come next. */
import type { ColorScheme } from "../../theme/types";
import type { ItemReview, Variation, VariationKey } from "../contract";
import type { View } from "../address";
import type { Device } from "../project";

const distinct = <T>(list: readonly T[]) => [...new Set(list)];

/** What a group has on screen. The next group is as large. */
export interface GroupSize {
  stories: number;
  devices: readonly Device[];
  themes: readonly ColorScheme[];
}

export type Group = Pick<View, "stories" | "devices" | "themes">;

export function variationsIn(
  { variations }: Pick<ItemReview, "variations">,
  { stories, devices, themes }: Group,
): Variation[] {
  return variations.filter(
    ({ story, device, theme }) =>
      stories.includes(story) &&
      devices.includes(device) &&
      themes.includes(theme),
  );
}

/** One row for each story, in the order of the item's stories. */
export function rowsOf(
  variations: readonly Variation[],
): { story: string; cells: Variation[] }[] {
  return distinct(variations.map(({ story }) => story)).map((story) => ({
    story,
    cells: variations.filter((variation) => variation.story === story),
  }));
}

/**
 * The next pending variations. The same devices and themes continue with the
 * next stories. When those are done, the first variation that is left starts
 * the next group. Null when nothing else is pending.
 */
export function nextGroup(
  variations: readonly Variation[],
  shown: readonly Variation[],
  size: GroupSize,
  /** Pending ones that nobody can approve now. */
  skipped: ReadonlySet<VariationKey> = new Set(),
): Group | null {
  const all = rowsOf(variations).flatMap(({ cells }) => cells);
  const seen = new Set(shown.map(({ key }) => key));
  const pending = all.filter(
    ({ key, isApproved }) => !isApproved && !seen.has(key) && !skipped.has(key),
  );
  // One variation moves to the next one in its row, and not to the next story.
  const isSingle =
    size.stories * size.devices.length * size.themes.length === 1;
  const same = isSingle
    ? []
    : pending.filter(
        ({ device, theme }) =>
          size.devices.includes(device) && size.themes.includes(theme),
      );
  const last = all.findLastIndex(({ key }) => seen.has(key));
  const pool = isSingle || same.length === 0 ? pending : same;
  const first =
    pool.find((variation) => all.indexOf(variation) > last) ?? pool[0];
  if (!first) return null;
  const isSame = pool === same;
  const from = pool.filter(
    (variation) => all.indexOf(variation) >= all.indexOf(first),
  );
  const row = from.filter(({ story }) => story === first.story);
  const devices = isSame
    ? size.devices
    : distinct(row.map(({ device }) => device)).slice(0, size.devices.length);
  const themes = isSame
    ? size.themes
    : distinct(row.map(({ theme }) => theme)).slice(0, size.themes.length);
  const [firstDevice = first.device, ...otherDevices] = devices;
  const [firstTheme = first.theme, ...otherThemes] = themes;
  return {
    stories: distinct(
      from
        .filter(
          ({ device, theme }) =>
            devices.includes(device) && themes.includes(theme),
        )
        .map(({ story }) => story),
    ).slice(0, size.stories),
    devices: [firstDevice, ...otherDevices],
    themes: [firstTheme, ...otherThemes],
  };
}
