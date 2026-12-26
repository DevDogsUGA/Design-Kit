/** Where comments belong: an item, a preview and a variation. */
import { BUILT, versionsOf } from "./address";
import type { Comment, CommentPlace } from "./comments";
import type { ItemReview, VariationKey } from "./contract";
import type { FramePart } from "./frame-messages";
import type { ReviewItem, ReviewStory } from "./items";
import { isComponentOf } from "./story-file";

/** `story` is a slug, so a comment keeps its place when a draft moves. */
export type LibraryPlace = Extract<CommentPlace, { view: "library" }>;
export type SitePlace = Extract<CommentPlace, { view: "site" }>;

/** An item around an element. The path is null for the item in the preview. */
export interface Part {
  item: ReviewItem;
  path: string | null;
  /** Tag of the element at `path`. */
  name: string | null;
}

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
  return [{ item, path: null, name: null }, ...innerParts(found, others)];
}

/**
 * The items around an element of a page. Everything on a page belongs to the
 * app, so each item counts. Empty when the page is no item and none is around
 * the element.
 */
export function partsOnPage(
  /** From the inner component outward. */
  found: readonly FramePart[],
  { item, items }: { item: ReviewItem | null; items: readonly ReviewItem[] },
): Part[] {
  const others = items.filter(({ id }) => id !== item?.id);
  return [
    ...(item ? [{ item, path: null, name: null }] : []),
    ...innerParts(found, others),
  ];
}

function innerParts(
  found: readonly FramePart[],
  others: readonly ReviewItem[],
): Part[] {
  const inner = new Map<string, Part>();
  for (const { file, path, name } of found) {
    const match = others.find((other) => isComponentOf(file, other.file));
    if (match && !inner.has(match.id))
      inner.set(match.id, { item: match, path, name });
  }
  return [...inner.values()].reverse();
}

const sorted = (props: LibraryPlace["props"]) =>
  JSON.stringify(Object.entries(props).sort(([a], [b]) => (a < b ? -1 : 1)));

/** A hash only moves the page. */
const withoutHash = (path: string) => path.replace(/#.*$/, "");

export function isSamePlace(a: CommentPlace, b: CommentPlace): boolean {
  if (a.device !== b.device || a.theme !== b.theme) return false;
  if (a.view === "site")
    return b.view === "site" && withoutHash(a.path) === withoutHash(b.path);
  return (
    b.view === "library" &&
    (["item", "story", "design"] as const).every((key) => a[key] === b[key]) &&
    sorted(a.props) === sorted(b.props)
  );
}

/** Null when the app no longer has the preview. */
export function findPreview(
  place: CommentPlace | null,
  items: readonly ReviewItem[],
): { item: ReviewItem; story: ReviewStory; place: LibraryPlace } | null {
  if (place?.view !== "library") return null;
  const item = items.find(({ id }) => id === place.item);
  const story =
    item &&
    versionsOf(item)
      .find(({ design }) => design === (place.design ?? BUILT))
      ?.stories.find(({ slug }) => slug === place.story);
  return story ? { item, story, place } : null;
}

/** The comments that an item has to settle. */
export const commentsOn = (
  item: string,
  comments: readonly Comment[],
): Comment[] => comments.filter((comment) => comment.item === item);

/**
 * Comments on components inside the item's preview, or inside the page that the
 * item is. They hold up those.
 */
export const commentsInside = (
  item: string,
  comments: readonly Comment[],
): Comment[] =>
  comments.filter(
    ({ item: about, place }) => about !== item && place?.item === item,
  );

/** Every comment that the item's panel lists. */
export const threadsOf = (
  item: string,
  comments: readonly Comment[],
): Comment[] => [
  ...commentsOn(item, comments),
  ...commentsInside(item, comments),
];

/** Comments that no item's panel lists, because the app lost their item. */
export const strayComments = (
  items: readonly Pick<ReviewItem, "id">[],
  comments: readonly Comment[],
): Comment[] =>
  comments.filter((comment) =>
    items.every(({ id }) => threadsOf(id, [comment]).length === 0),
  );

export const countOpenThreads = (comments: readonly Comment[]): number =>
  comments.filter(({ isResolved }) => !isResolved).length;

/** The open comments that have a pin in this preview, or on this page. */
export const pinsIn = (
  preview: CommentPlace,
  comments: readonly Comment[],
): Pinned[] =>
  comments.filter(
    (comment): comment is Pinned =>
      !comment.isResolved &&
      comment.element !== null &&
      comment.place !== null &&
      isSamePlace(comment.place, preview),
  );
export type Pinned = Comment & { element: NonNullable<Comment["element"]> };

export const isBlocking = ({
  severity,
  isResolved,
}: Pick<Comment, "severity" | "isResolved">): boolean =>
  severity === "blocking" && !isResolved;

/**
 * Variations that wait for a comment, so nobody approves them until then. A
 * comment holds up its whole story, as the server's `storyOf` says.
 */
export function flaggedVariations(
  item: string,
  { variations }: Pick<ItemReview, "variations">,
  comments: readonly Comment[],
): Set<VariationKey> {
  const stories = new Set(
    commentsOn(item, comments)
      .filter(isBlocking)
      .flatMap(({ place }) =>
        place?.view === "library" &&
        place.item === item &&
        place.design === null
          ? [place.story]
          : [],
      ),
  );
  return new Set(
    variations.filter(({ story }) => stories.has(story)).map(({ key }) => key),
  );
}
