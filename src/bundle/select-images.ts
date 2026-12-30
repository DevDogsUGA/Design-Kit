/** Decides which variations of two bundles get images, and in which order. */
import type { ColorScheme } from "../theme/types";
import { countPaths, fewest } from "../review/page/shared-files";
import type { BundleItem, ReviewBundle } from "./bundle-file";
import { IMAGE_LIMITS } from "./images-file";

/** One variation. `before` and `after` are ids of stories in Storybook. */
export interface WantedImage {
  /** The key of the item. */
  story: string;
  variation: string;
  viewMode: "story" | "docs";
  theme: ColorScheme;
  /** Null when the base has no such variation. */
  before: string | null;
  after: string;
}

export interface WantedImages {
  wanted: WantedImage[];
  /** How many variations are over the limit. */
  leftOut: number;
}

/**
 * An item differs when the hashes of its files do. They cover the story file,
 * everything that it imports from the app, and its parts of the theme. They do
 * not cover `.storybook` and packages. So the pictures only say whether such an
 * item looks different, and an item with equal hashes gets none.
 *
 * Items that changed themselves come first, those with a file that the fewest
 * others share before the rest. Then come those that only use a changed
 * one, then new ones, because nobody can compare a new one with anything. Within
 * them the order is that of the bundle and of the story file. The first variation
 * of each item comes before the second one of any, so that an item with many
 * leaves room for the others.
 */
export function selectImages(
  head: Pick<ReviewBundle, "items" | "colorSchemes">,
  base: Pick<ReviewBundle, "items" | "colorSchemes">,
): WantedImages {
  const old = new Map(base.items.map((item) => [item.story, item]));
  const changes = new Map(
    head.items.map((item) => [
      item.story,
      changedFiles(item, old.get(item.story)),
    ]),
  );
  const groups: Record<Rank, BundleItem[]> = { own: [], used: [], added: [] };
  for (const item of head.items) {
    const rank = rankOf(item, old.has(item.story), changes);
    if (rank !== null) groups[rank].push(item);
  }
  // One edit of a shared file changes many items. An item with a change that few
  // others have is more likely the one that somebody worked on.
  const shared = countPaths(changes.values());
  groups.own.sort(
    (a, b) =>
      fewest(changes.get(a.story) ?? [], shared) -
      fewest(changes.get(b.story) ?? [], shared),
  );
  const perItem = [...groups.own, ...groups.used, ...groups.added].map(
    (item) => {
      const before = old.get(item.story);
      return item.stories.flatMap(({ id, slug }) =>
        head.colorSchemes.map((theme): WantedImage => {
          const same = base.colorSchemes.includes(theme)
            ? before?.stories.find((story) => story.slug === slug)
            : undefined;
          return {
            ...{ story: item.story, variation: slug, theme },
            viewMode: item.kind === "docs" ? "docs" : "story",
            before: same?.id ?? null,
            after: id,
          };
        }),
      );
    },
  );
  const all = [
    ...perItem.flatMap((images) => images.slice(0, 1)),
    ...perItem.flatMap((images) => images.slice(1)),
  ];
  const wanted = all.slice(0, IMAGE_LIMITS.pairs);
  return { wanted, leftOut: all.length - wanted.length };
}

type Rank = "own" | "used" | "added";

function rankOf(
  { story, uses }: BundleItem,
  isOld: boolean,
  changes: ReadonlyMap<string, ReadonlySet<string>>,
): Rank | null {
  if (!isOld) return "added";
  const changed = [...(changes.get(story) ?? [])];
  if (changed.length === 0) return null;
  const isUsed = changed.every((path) =>
    uses.some((key) => changes.get(key)?.has(path)),
  );
  return isUsed ? "used" : "own";
}

/** Paths whose hash differs, or that only one side has. */
function changedFiles(
  { files }: BundleItem,
  before: BundleItem | undefined,
): Set<string> {
  const old = before?.files ?? {};
  return new Set(
    [...Object.keys(files), ...Object.keys(old)].filter(
      (path) => !Object.hasOwn(files, path) || files[path] !== old[path],
    ),
  );
}
