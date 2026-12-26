/** Where comments belong: an item, a preview and a variation. */
import type { Comment, CommentPlace } from "./comments";
import type { ItemReview, VariationKey } from "./contract";
import type { FramePart } from "./frame-messages";
import type { ReviewItem } from "./items";

/** `story` is a slug, so a comment keeps its place when a draft moves. */
export type LibraryPlace = Extract<CommentPlace, { view: "library" }>;

/** An item around an element. The path is null for the item in the preview. */
export interface Part {
  item: ReviewItem;
  path: string | null;
  /** Tag of the element at `path`. */
  name: string | null;
}

const withoutSuffix = (file: string) =>
  file.replace(/(\.stories)?\.[^./]+$/, "");

/** A component is next to its story and has the same name. */
const isFileOf = (file: string, item: ReviewItem) =>
  !/\.stories\.[^./]+$/.test(file) &&
  `/${withoutSuffix(file)}`.endsWith(`/${withoutSuffix(item.file)}`);

/**
 * The items around an element, from the one in the preview inward. The others
 * are only those that it uses, because a preview can also have the app's own
 * providers around it.
 */
export function partsAt(
  /** From the inner component outward. */
  found: readonly FramePart[],
  {
    item,
    items,
    reviews,
  }: {
    item: ReviewItem;
    items: readonly ReviewItem[];
    reviews: Readonly<Record<string, Pick<ItemReview, "uses">>>;
  },
): [Part, ...Part[]] {
  const used = new Set(reviews[item.id]?.uses);
  // A set also visits what the loop adds.
  for (const id of used)
    for (const next of reviews[id]?.uses ?? []) used.add(next);
  used.delete(item.id);
  const others = items.filter(({ id }) => used.has(id));
  const inner = new Map<string, Part>();
  for (const { file, path, name } of found) {
    const match = others.find((other) => isFileOf(file, other));
    if (match && !inner.has(match.id))
      inner.set(match.id, { item: match, path, name });
  }
  return [{ item, path: null, name: null }, ...[...inner.values()].reverse()];
}

const sorted = (props: LibraryPlace["props"]) =>
  JSON.stringify(Object.entries(props).sort(([a], [b]) => (a < b ? -1 : 1)));

export const isSamePlace = (a: LibraryPlace, b: LibraryPlace): boolean =>
  (["item", "story", "design", "device", "theme"] as const).every(
    (key) => a[key] === b[key],
  ) && sorted(a.props) === sorted(b.props);

/** The comments that an item has to settle. */
export const commentsOn = (
  item: string,
  comments: readonly Comment[],
): Comment[] => comments.filter((comment) => comment.item === item);

/** Comments on components inside the item's preview. They hold up those. */
export const commentsInside = (
  item: string,
  comments: readonly Comment[],
): Comment[] =>
  comments.filter(
    ({ item: about, place }) =>
      about !== item && place?.view === "library" && place.item === item,
  );

export const isBlocking = ({
  severity,
  isResolved,
}: Pick<Comment, "severity" | "isResolved">): boolean =>
  severity === "blocking" && !isResolved;

/** Variations that wait for a comment, so nobody approves them until then. */
export function flaggedVariations(
  item: string,
  comments: readonly Comment[],
): Set<VariationKey> {
  return new Set(
    commentsOn(item, comments)
      .filter(isBlocking)
      .flatMap(({ place }): VariationKey[] =>
        place?.view === "library" &&
        place.item === item &&
        place.design === null &&
        Object.keys(place.props).length === 0
          ? [`${place.story}/${place.device}/${place.theme}`]
          : [],
      ),
  );
}
