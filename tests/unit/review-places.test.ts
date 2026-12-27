import { describe, expect, it } from "vitest";
import { isLatePick, readMessage } from "../../src/review/channel";
import type { Comment, CommentPlace } from "../../src/review/comments";
import type { Variation } from "../../src/review/contract";
import type { ReviewItem } from "../../src/review/items";
import {
  commentsInPages,
  commentsInside,
  commentsOn,
  findPreview,
  flaggedVariations,
  isSamePlace,
  type LibraryPlace,
  partsAt,
  partsOnPage,
  pinsIn,
  type SitePlace,
  sortPageComments,
  strayComments,
  subjectsOnPage,
  threadsOf,
} from "../../src/review/places";
import type { SitePage } from "../../src/review/site";
import { isComponentOf, pathInStack } from "../../src/review/story-file";

const item = (id: string, file: string): ReviewItem => ({
  ...{ id, file, name: id, group: "Components", kind: "component" },
  ...{ otherFiles: [], status: null, isBuilt: true, versions: [] },
  stories: [{ id: `${id}--plain`, slug: "plain", name: "Plain" }],
});
const panel = item("panel", "src/components/panel.stories.tsx");
const card = item("card", "src/components/ui/card.stories.tsx");
const button = item("button", "src/components/ui/button.stories.tsx");
const toaster = item("toaster", "src/components/toaster.stories.tsx");
const items = [panel, card, button, toaster];
const reviews = {
  panel: { uses: ["card"] },
  card: { uses: ["button"] },
  button: { uses: [] },
  toaster: { uses: [] },
};

const place: LibraryPlace = {
  ...{ view: "library", item: "panel", story: "plain", design: null },
  ...{ device: "phone", theme: "dark", props: {} },
};
function comment(number: number, values: Partial<Comment> = {}): Comment {
  return {
    ...{ id: `c${number}`, number, item: "panel", place, element: null },
    ...{ text: "Too wide", severity: "blocking", at: 1, isSent: false },
    ...{ by: { role: "human", name: "Ada" }, replies: [], addressed: null },
    ...{
      isResolved: false,
      version: "1",
      isAboutOldCode: false,
      earlierMoves: [],
    },
    ...values,
  };
}

describe("the pins of a preview", () => {
  const element = {
    ...{ path: "#title", name: "h2", text: "", html: "", sources: [] },
  };
  const numbers = (preview: LibraryPlace, comments: Comment[]) =>
    pinsIn(preview, comments).map(({ number }) => number);
  it("shows a comment only in the preview where someone wrote it", () => {
    const list = [
      comment(1, { element }),
      comment(2, { element, item: "card" }),
    ];
    expect(numbers(place, list)).toEqual([1, 2]);
    expect(numbers({ ...place, theme: "light" }, list)).toEqual([]);
    expect(numbers({ ...place, props: { a: 1 } }, list)).toEqual([]);
  });
  it("leaves out resolved comments and those without an element", () => {
    const list = [comment(1, { element, isResolved: true }), comment(2)];
    expect(numbers(place, list)).toEqual([]);
  });
});

describe("a comment on a page of the site", () => {
  const page: SitePlace = {
    ...{ view: "site", item: "panel", path: "/events/7?tab=map" },
    ...{ device: "phone", theme: "dark" },
  };
  const element = {
    ...{ path: "#title", name: "h2", text: "", html: "", sources: [] },
  };
  it("has a pin on the same page and screen, at any place of the page", () => {
    const list = [comment(1, { element, place: page })];
    const shown = (change: Partial<SitePlace>) =>
      pinsIn({ ...page, ...change }, list).length;
    expect(shown({})).toBe(1);
    expect(shown({ path: "/events/7?tab=map#top" })).toBe(1);
    // The page can become an item later.
    expect(shown({ item: undefined })).toBe(1);
    expect(shown({ path: "/events/7" })).toBe(0);
    expect(shown({ theme: "light" })).toBe(0);
    expect(pinsIn(place, list)).toEqual([]);
  });
  it("is listed with the item of the page too", () => {
    const inner = comment(1, { item: "card", place: page });
    expect(commentsInside("panel", [inner])).toEqual([inner]);
    const { item: _, ...older } = page;
    expect(commentsInside("panel", [{ ...inner, place: older }])).toEqual([]);
  });
  it("goes to the item of the page, or to one around the element", () => {
    const found = [
      ...["button", "card", "toaster"].map((name) => ({
        ...{ component: name, path: `#${name}`, name: "div" },
        file: `/src/components/${name === "toaster" ? "" : "ui/"}${name}.tsx`,
      })),
      {
        ...{ component: "Events", path: "#page", name: "main" },
        file: "/src/routes/events.tsx",
      },
    ];
    const ids = (item: ReviewItem | null) =>
      partsOnPage(found, { item, items }).map((part) => part.item.id);
    expect(ids(panel)).toEqual(["panel", "toaster", "card", "button"]);
    expect(ids(null)).toEqual(["toaster", "card", "button"]);
    expect(partsOnPage([], { item: null, items })).toEqual([]);
  });
});

describe("a comment about a page", () => {
  const page = (route: string): SitePage => ({
    ...{ route, name: route, path: null, item: null, uses: [] },
    file: `src/routes${route}.tsx`,
  });
  const pages = [page("/about"), page("/events/$id")];
  const on = (number: number, path: string, values: Partial<Comment> = {}) =>
    comment(number, {
      item: null,
      place: { ...{ view: "site", path, device: "phone", theme: "dark" } },
      ...values,
    });
  const list = [
    on(1, "/events/7?tab=map"),
    on(2, "/gone"),
    on(3, "/about#team"),
    on(4, "/events/8", { isResolved: true }),
    on(5, "/events/7", { item: "card" }),
    comment(6),
  ];
  const sorted = (known: SitePage[] | null, ...shown: string[]) => {
    const found = sortPageComments(list, { pages: known, shown });
    const numbers = (comments: Comment[]) =>
      comments.map(({ number }) => number);
    return [found.here, found.elsewhere, found.unlisted].map(numbers);
  };

  it("is listed with its page, whatever the parameters are", () => {
    expect(sorted(pages, "/events/9")).toEqual([[1, 4], [3], [2]]);
    expect(sorted(pages, "/")).toEqual([[], [3, 1, 4], [2]]);
    expect(sorted(pages, "/about", "/events/1")).toEqual([[1, 3, 4], [], [2]]);
  });
  it("stays listed when no page has its path", () => {
    expect(sorted(pages, "/gone?a=1")[0]).toEqual([2]);
    expect(sorted([], "/")).toEqual([[], [], [1, 2, 3, 4]]);
  });
  it("is not outside the page list before the studio knows the pages", () => {
    expect(sorted(null, "/gone")).toEqual([[2], [1, 3, 4], []]);
  });
  it("is no comment on a missing item, and holds up no item", () => {
    expect(strayComments(items, list)).toEqual([]);
    expect(strayComments([], list).map(({ number }) => number)).toEqual([5, 6]);
    // The page got a story after someone wrote it.
    const place: SitePlace = {
      ...{ view: "site", item: "panel", path: "/" },
      ...{ device: "phone", theme: "dark" },
    };
    expect(threadsOf("panel", [on(1, "/", { place })])).toEqual([]);
    // Nothing says where this one was, so only the other list can have it.
    const lost = comment(7, { item: null, place: null });
    expect(strayComments(items, [lost])).toEqual([lost]);
  });
  it("is apart from a comment on a component of the page", () => {
    const shown = { pages, shown: ["/events/1"] };
    expect(commentsInPages(list, shown)).toEqual([list[4]]);
  });
  it("is the first choice on a page, unless the page is an item", () => {
    const found = [
      {
        ...{ component: "Card", path: "#card", name: "div" },
        file: "/src/components/ui/card.tsx",
      },
    ];
    const names = (item: ReviewItem | null, parts = found) =>
      subjectsOnPage(parts, { item, items }).map((subject) =>
        subject.kind === "page" ? "page" : subject.part.item.id,
      );
    expect(names(null)).toEqual(["page", "card"]);
    expect(names(null, [])).toEqual(["page"]);
    expect(names(panel)).toEqual(["panel", "card"]);
  });
});

describe("the preview of a comment", () => {
  it("finds the story of the built version", () => {
    expect(findPreview(place, items)?.story.id).toBe("panel--plain");
  });
  it("finds the story of a design", () => {
    const story = { id: "panel-b--plain", slug: "plain", name: "Plain" };
    const design = "b";
    const found = findPreview({ ...place, design }, [
      {
        ...panel,
        versions: [{ design, file: "src/b.stories.tsx", stories: [story] }],
      },
    ]);
    expect(found?.story.id).toBe("panel-b--plain");
  });
  it("is null when the item, the design or the story is gone", () => {
    expect(findPreview(null, items)).toBeNull();
    expect(findPreview(place, [card])).toBeNull();
    expect(findPreview({ ...place, design: "b" }, items)).toBeNull();
    expect(findPreview({ ...place, story: "other" }, items)).toBeNull();
  });
});

describe("the file of an element", () => {
  const read = (name: string) => pathInStack(name, "http://127.0.0.1:5173/a");
  it("is the path on the dev server", () => {
    expect(read("http://127.0.0.1:5173/src/routes/events.%24id.tsx?t=1")).toBe(
      "/src/routes/events.$id.tsx",
    );
    expect(read("/@fs/home/ada/ui/card.tsx")).toBe("/@fs/home/ada/ui/card.tsx");
  });
  it("is an absolute path for a server component", () => {
    const file = read(
      "about://React/Server/file:///home/ada/app/src/app/%5Bid%5D/page.tsx?7",
    );
    expect(file).toBe("/@fs/home/ada/app/src/app/[id]/page.tsx");
    expect(isComponentOf(file, "src/app/[id]/page.stories.tsx")).toBe(true);
    expect(read("about://React/Server/file:///C:/app/page.tsx")).toBe(
      "/@fs/C:/app/page.tsx",
    );
  });
});

describe("the components around an element", () => {
  const part = (component: string, file: string) => ({
    ...{ component, file, path: `#${component}`, name: "div" },
  });
  const wanted = { item: panel, items, reviews };

  it("go from the item in the preview inward", () => {
    const parts = [
      part("Button", "/src/components/ui/button.tsx"),
      part("Card", "/@fs/home/ada/app/src/components/ui/card.tsx"),
      part("Panel", "/src/components/panel.tsx"),
      part("Plain", "/src/components/panel.stories.tsx"),
      part("Toaster", "/src/components/toaster.tsx"),
    ];
    expect(partsAt(parts, wanted)).toEqual([
      { item: panel, path: null, name: null },
      { item: card, path: "#Card", name: "div" },
      { item: button, path: "#Button", name: "div" },
    ]);
  });
  it("have only the item for an element of its own", () => {
    expect(partsAt([], wanted)).toEqual([
      { item: panel, path: null, name: null },
    ]);
  });
  it("name an item once, for the element that is nearest", () => {
    const parts = [
      { ...part("Card", "/src/components/ui/card.tsx"), path: "#inner" },
      { ...part("CardFrame", "/src/components/ui/card.tsx"), path: "#outer" },
    ];
    expect(partsAt(parts, wanted)).toHaveLength(2);
    expect(partsAt(parts, wanted)[1]?.path).toBe("#inner");
  });
});

describe("the place of a comment", () => {
  it("is one preview with the same props", () => {
    expect(isSamePlace(place, { ...place })).toBe(true);
    expect(isSamePlace(place, { ...place, device: "tablet" })).toBe(false);
    expect(isSamePlace(place, { ...place, design: "orbit" })).toBe(false);
    const large = { ...place, props: { size: "large", wide: true } };
    expect(isSamePlace(place, large)).toBe(false);
    // The order in which a reviewer changes them means nothing.
    const same = { ...place, props: { wide: true, size: "large" } };
    expect(isSamePlace(large, same)).toBe(true);
  });
  it("puts a comment on an inner component in both reviews", () => {
    const own = comment(1);
    const inner = comment(2, { item: "card" });
    const onSite: CommentPlace = {
      ...{ view: "site", path: "/", device: "phone", theme: "dark" },
    };
    const all = [own, inner, comment(3, { item: null, place: onSite })];
    expect(commentsOn("panel", all)).toEqual([own]);
    expect(commentsInside("panel", all)).toEqual([inner]);
    expect(commentsOn("card", all)).toEqual([inner]);
    expect(commentsInside("card", all)).toEqual([]);
  });
});

describe("a story with a blocking comment", () => {
  const variations = (
    ["plain/phone/dark", "plain/desktop/light", "wide/phone/dark"] as const
  ).map((key): Variation => {
    const [story = ""] = key.split("/");
    const screen = { device: "phone", theme: "dark" } as const;
    return { key, story, ...screen, isApproved: false, issues: null };
  });
  const flagged = (values: Partial<Comment>) => [
    ...flaggedVariations("panel", { variations }, [comment(1, values)]),
  ];
  it("is flagged until the comment is resolved", () => {
    const story = ["plain/phone/dark", "plain/desktop/light"];
    expect(flagged({})).toEqual(story);
    expect(flagged({ place: { ...place, props: { wide: true } } })).toEqual(
      story,
    );
    expect(flagged({ isResolved: true })).toEqual([]);
    expect(flagged({ severity: "suggestion" })).toEqual([]);
  });
  it("is not flagged by a comment on something else", () => {
    // It belongs to the inner component, and holds up only that one.
    expect(flagged({ item: "card" })).toEqual([]);
    expect(flagged({ place: { ...place, design: "orbit" } })).toEqual([]);
    expect(flagged({ place: null })).toEqual([]);
  });
});

describe("what a frame says about its elements", () => {
  const read = (message: object) =>
    readMessage({ channel: "design-kit-review", ...message });
  const rect = { x: 1, y: 2, width: 3, height: 4 };
  const element = {
    ...{ name: "button", path: "#save", text: "Save", html: "<button>", rect },
    sources: [{ component: "Button", file: "/src/button.tsx", line: 7 }],
  };
  it("reads a pick with the parts around the element", () => {
    const part = { component: null, file: "/src/a.tsx", path: "#a", name: "p" };
    const pick = {
      ...{ type: "pick", pick: "page 1", storyId: "a--plain", element },
      ...{ point: { x: 0.5, y: 1 }, isKeyboard: true },
      parts: [part, { file: 3 }, "no"],
    };
    expect(read(pick)).toEqual({
      kind: "report",
      report: { ...pick, parts: [part] },
    });
    expect(read({ ...pick, pick: undefined })).toBeNull();
    expect(read({ ...pick, point: null })).toBeNull();
    expect(read({ ...pick, element: { ...element, path: 3 } })).toBeNull();
    expect(read({ ...pick, element: { ...element, rect: {} } })).toBeNull();
  });
  it("reads a click, which comes before its pick", () => {
    const click = { type: "click", pick: "page 1", storyId: null, at: 5 };
    expect(read(click)).toEqual({ kind: "report", report: click });
    expect(read({ ...click, at: "5" })).toBeNull();
    expect(read({ ...click, pick: 1 })).toBeNull();
    const lost = { type: "lost", pick: "page 1" };
    expect(read(lost)).toEqual({ kind: "report", report: lost });
    expect(read({ type: "lost" })).toBeNull();
  });
  it.each(["click", "pick"])(
    "drops a %s that comes after its story",
    (type) => {
      const pickIn = (storyId: string | null) => {
        const about = { pick: "page 1", at: 5, element, point: { x: 0, y: 0 } };
        const message = read({ type, storyId, ...about });
        if (message?.kind !== "report") throw new Error("Not a report");
        return message.report;
      };
      const shown = { wanted: "a--plain", rendered: "a--plain" };
      expect(isLatePick(pickIn("a--plain"), shown)).toBe(false);
      expect(isLatePick(pickIn(null), shown)).toBe(false);
      expect(isLatePick(pickIn("a--other"), shown)).toBe(true);
      // The other story is still on the page while this one loads.
      const loading = { wanted: "a--plain", rendered: "a--other" };
      expect(isLatePick(pickIn("a--plain"), loading)).toBe(true);
      expect(isLatePick({ type: "escape" }, loading)).toBe(false);
    },
  );
  it("reads where elements are, and which are gone", () => {
    const pins = [
      { id: "a", rect, shown: rect },
      { id: "b", rect, shown: null },
      { id: "c", rect: null, shown: null },
    ];
    expect(read({ type: "pins", pins: [...pins, { rect }] })).toEqual({
      kind: "report",
      report: { type: "pins", pins },
    });
  });
  it("reads what the pointer is over", () => {
    const over = { name: "li", component: "List", rect };
    expect(read({ type: "hover", element: over })).toEqual({
      kind: "report",
      report: { type: "hover", element: over },
    });
    expect(read({ type: "hover", element: null })).toEqual({
      kind: "report",
      report: { type: "hover", element: null },
    });
    expect(read({ type: "hover", element: { name: "li" } })).toBeNull();
  });
});
