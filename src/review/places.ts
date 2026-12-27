/** Where comments belong: an item, a preview and a variation. */
import { BUILT, versionsOf } from "./address";
import type { Comment, CommentPlace } from "./comments";
import type { ItemReview, VariationKey } from "./contract";
import type { FramePart } from "./frame-messages";
import type { ReviewItem, ReviewStory } from "./items";
import { pageAt, pageKeyOf, type SitePage } from "./site";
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

/** What a comment is about: a page of the site, or an item. */
export type Subject = { kind: "page" } | { kind: "item"; part: Part };

/**
 * What a comment on an element of a page can be about. The page comes first. A
 * page with a story is an item of the library, so that item stands for it.
 */
export function subjectsOnPage(
  found: readonly FramePart[],
  about: Parameters<typeof partsOnPage>[1],
): [Subject, ...Subject[]] {
  const [first, ...others] = partsOnPage(found, about).map((part): Subject => ({
    kind: "item",
    part,
  }));
  if (!first) return [{ kind: "page" }];
  return about.item ? [first, ...others] : [{ kind: "page" }, first, ...others];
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

/** A comment on a page of the site. It has no item, and holds nothing up. */
export type PageComment = Comment & { item: null; place: SitePlace };
export const isOnPage = (comment: Comment): comment is PageComment =>
  comment.item === null && comment.place?.view === "site";

export interface PageComments {
  /** On the pages that are on screen, with any parameters. */
  here: PageComment[];
  /** In the order of the page list. */
  elsewhere: PageComment[];
  /**
   * The page list has no page for their path. The page can be gone, or it is one
   * that the list never had, such as a static file.
   */
  unlisted: PageComment[];
}

interface ShownPages {
  /** Null until the studio knows the pages. */
  pages: readonly SitePage[] | null;
  /** Paths of the pages on screen. */
  shown: readonly string[];
}

/** True for a path of a page that is on screen. */
function createIsShown({ pages, shown }: ShownPages) {
  const known = pages ?? [];
  const keys = new Set(shown.map((path) => pageKeyOf(known, path)));
  return (path: string) => keys.has(pageKeyOf(known, path));
}

/** Comments on components that someone wrote on a page that is on screen. */
export function commentsInPages(
  comments: readonly Comment[],
  shown: ShownPages,
): Comment[] {
  const isShown = createIsShown(shown);
  return comments.filter(
    ({ item, place }) =>
      item !== null && place?.view === "site" && isShown(place.path),
  );
}

/** Every comment on a page, once. */
export function sortPageComments(
  comments: readonly Comment[],
  { pages, shown }: ShownPages,
): PageComments {
  const known = pages ?? [];
  const isShown = createIsShown({ pages, shown });
  const isHere = ({ place }: PageComment) => isShown(place.path);
  const orderOf = ({ place }: PageComment) => {
    const page = pageAt(known, place.path);
    return page ? known.indexOf(page) : -1;
  };
  const all = comments.filter(isOnPage);
  const others = all.filter((comment) => !isHere(comment));
  const isListed = (comment: PageComment) =>
    pages === null || orderOf(comment) !== -1;
  return {
    here: all.filter(isHere),
    elsewhere: others
      .filter(isListed)
      .sort((a, b) => orderOf(a) - orderOf(b) || a.number - b.number),
    unlisted: others.filter((comment) => !isListed(comment)),
  };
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
    (comment) =>
      comment.item !== item &&
      comment.place?.item === item &&
      !isOnPage(comment),
  );

/** Every comment that the item's panel lists. */
export const threadsOf = (
  item: string,
  comments: readonly Comment[],
): Comment[] => [
  ...commentsOn(item, comments),
  ...commentsInside(item, comments),
];

/**
 * Comments that no panel lists, because the app lost their item. The panel of
 * Site preview has those on a page.
 */
export const strayComments = (
  items: readonly Pick<ReviewItem, "id">[],
  comments: readonly Comment[],
): Comment[] =>
  comments.filter(
    (comment) =>
      !isOnPage(comment) &&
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
