import { describe, expect, it } from "vitest";
import {
  formatSiteAddress,
  readSiteAddress,
  type SiteView,
} from "../../src/review/address";
import { arrangePages } from "../../src/review/arrange";
import { followPages } from "../../src/review/site";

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
