import { describe, expect, it } from "vitest";
import {
  formatSiteAddress,
  readSiteAddress,
  type SiteView,
} from "../../src/review/address";
import { arrangePages } from "../../src/review/arrange";
import { readMessage } from "../../src/review/channel";
import { addAnswer, followPages, type PageAnswer } from "../../src/review/site";
import { readPlace } from "../../src/review/values";

const project = { colorSchemes: ["light", "dark"] as const };
const read = (address: string) => {
  const { pathname, search } = new URL(address, "http://127.0.0.1:4400");
  return readSiteAddress({ pathname, search }, project);
};
const view = (change: Partial<SiteView> = {}): SiteView => ({
  pages: ["/"],
  devices: ["desktop"],
  themes: ["light"],
  item: null,
  ...change,
});

describe("the address of the site", () => {
  it("gives defaults, and leaves them out again", () => {
    expect(read("/site/")).toEqual(view());
    expect(formatSiteAddress(view(), project)).toBe("/site/");
    expect(read("/library/ui-button")).toBeNull();
  });

  it("keeps the path of the page readable", () => {
    const address = "/site/events/42?screen=desktop,phone&theme=dark";
    expect(read(address)).toEqual(
      view({
        pages: ["/events/42"],
        devices: ["desktop", "phone"],
        themes: ["dark"],
      }),
    );
    expect(
      formatSiteAddress(
        {
          pages: ["/events/42"],
          devices: ["phone", "desktop"],
          themes: ["dark"],
        },
        project,
      ),
    ).toBe(address);
  });

  it("reads back what it writes, with the queries of the pages", () => {
    const all = view({
      pages: ["/a%20b?screen=tv&q=1%262#part", "/", "/events?tab=map&with=x"],
      item: "ui-card",
    });
    const address = formatSiteAddress(all, project);
    expect(read(address)).toEqual(all);
    // The page's own "screen" does not choose a device.
    expect(read(address)?.devices).toEqual(["desktop"]);
  });

  it("never reads another site", () => {
    expect(read("/site//example.com/x")?.pages).toEqual(["/"]);
    expect(
      read("/site/a?with=https://example.com&with=//b.com")?.pages,
    ).toEqual(["/a"]);
    expect(read("/site/a?query=.example.com")?.pages).toEqual(["/a"]);
  });

  it("lists a page once", () => {
    expect(read("/site/a?with=/a&with=/b")?.pages).toEqual(["/a", "/b"]);
  });
});

describe("the frames of the site", () => {
  it("puts the devices of one page together, and labels what differs", () => {
    const { frames, columns, varying, places } = arrangePages({
      pages: ["/", "/events"],
      devices: ["phone", "desktop"],
      themes: ["light"],
    });
    expect(frames.map(({ page, device }) => [page, device])).toEqual([
      ["/", "desktop"],
      ["/", "phone"],
      ["/events", "desktop"],
      ["/events", "phone"],
    ]);
    expect({ columns, varying, places }).toEqual({
      columns: [1, 2, 4],
      varying: ["device", "page"],
      places: 4,
    });
  });

  it("keeps the id of a frame when its page changes", () => {
    const ids = (page: string) =>
      arrangePages({
        pages: [page],
        devices: ["phone"],
        themes: ["dark"],
      }).frames.map(({ id }) => id);
    expect(ids("/a")).toEqual(ids("/b"));
  });
});

describe("a link in a page", () => {
  it("changes that page and leaves the others", () => {
    expect(followPages(["/a", "/b"], "/a", "/c")).toEqual(["/c", "/b"]);
    // The other page is already there.
    expect(followPages(["/a", "/b"], "/a", "/b")).toEqual(["/b"]);
  });

  it("changes nothing for a page that is no longer on screen", () => {
    expect(followPages(["/b"], "/a", "/c")).toBeNull();
    expect(followPages(["/a"], "/a", "/a")).toBeNull();
  });
});

describe("pages that go on by themselves", () => {
  /** True for each answer that would close a circle. */
  function circles(...by: string[]): boolean[] {
    let answers: readonly PageAnswer[] = [];
    return by.map((by, index) => {
      const next = addAnswer(answers, { at: index * 100, by });
      answers = next.answers;
      return next.isCircle;
    });
  }
  it("can change their address with every letter of a search", () => {
    expect(circles(..."desktop ".repeat(9).trim().split(" "))).not.toContain(
      true,
    );
  });
  it("stop when two frames keep sending each other away", () => {
    expect(circles("a", "b", "a", "b", "a")).toEqual([
      ...[false, false, false, true, true],
    ]);
  });
  it("may do it again later", () => {
    const old = ["a", "b", "a"].map((by, at) => ({ at, by }));
    expect(addAnswer(old, { at: 16_000, by: "b" })).toEqual({
      answers: [{ at: 16_000, by: "b" }],
      isCircle: false,
    });
  });
});

describe("the place of a comment on a page", () => {
  it("keeps a long query", () => {
    const path = `/search?q=${"a".repeat(3000)}`;
    const place = { view: "site", path, device: "phone", theme: "dark" };
    expect(readPlace(place)).toEqual(place);
  });
});

describe("the messages of a page", () => {
  const send = (data: object) =>
    readMessage({ channel: "design-kit-review", ...data });

  it("name a path of the site", () => {
    expect(send({ type: "arrived", path: "/events?tab=map#a" })).toEqual({
      ...{ kind: "arrived", path: "/events?tab=map#a", isRestored: false },
    });
    expect(
      send({ type: "arrived", path: "/a", isRestored: true }),
    ).toMatchObject({ isRestored: true });
    expect(
      send({ type: "navigated", path: "/a", how: "restore" }),
    ).toMatchObject({ how: "restore" });
    expect(send({ type: "navigated", path: "/a", how: "push" })).toEqual({
      ...{ kind: "navigated", path: "/a", how: "push", isWaiting: false },
    });
    expect(
      send({ type: "navigated", path: "/a", how: "push", isWaiting: true }),
    ).toMatchObject({ isWaiting: true });
    // Only a click of the reviewer adds an entry to the history.
    expect(send({ type: "navigated", path: "/a", how: "other" })).toEqual({
      ...{ kind: "navigated", path: "/a", how: "replace", isWaiting: false },
    });
  });

  it.each([
    "//example.com",
    "https://example.com",
    "",
    "/a b",
    4,
    "/" + "a".repeat(5000),
  ])("cannot name %j", (path) => {
    expect(send({ type: "arrived", path })).toBeNull();
    expect(send({ type: "navigated", path, how: "push" })).toBeNull();
  });

  it("say where a link to another site leads", () => {
    const outside = (url: unknown) => send({ type: "outside", url });
    expect(outside("https://example.com/a?b=c")).toEqual({
      ...{ kind: "outside", url: "https://example.com/a?b=c" },
    });
    expect(outside("mailto:team@example.com")).toMatchObject({
      url: "mailto:team@example.com",
    });
    expect(outside("javascript:alert(1)")).toBeNull();
    expect(outside("nothing")).toBeNull();
    expect(outside(`https://example.com/${"a".repeat(900)}`)).toMatchObject({
      url: expect.stringMatching(/^.{300}…$/),
    });
  });

  it("list the elements of a component", () => {
    const found = (elements: unknown) => send({ type: "found", elements });
    expect(
      found([{ path: "main > a", name: "a", extra: 1 }, { path: 4 }, null]),
    ).toEqual({ kind: "found", elements: [{ path: "main > a", name: "a" }] });
    expect(found("all")).toEqual({ kind: "found", elements: [] });
  });
});
