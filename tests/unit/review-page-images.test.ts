import { describe, expect, it } from "vitest";
import type { BundleImage } from "../../src/bundle/images-file";
import {
  imagesOf,
  type ImagesState,
  textOfLoaded,
} from "../../src/review/page/images";

const place = {
  story: "a.tsx",
  variation: "plain",
  device: "desktop",
  width: 1280,
  height: 800,
  theme: "light",
} as const;
const CHANGED = {
  ...place,
  state: "changed",
  before: "1-before.png",
  after: "1-after.png",
} as const satisfies BundleImage;
const read = (images: BundleImage[], leftOut = 0): ImagesState => ({
  kind: "read",
  images: {
    ...{ designKitImages: 1, head: null, base: null, images, leftOut },
    folder: { files: 0, bytes: 0 },
  },
});
const item = { story: "a.tsx", place: "review" } as const;
const textOf = (state: ImagesState, story = "plain") =>
  imagesOf(state, item, story, "light")?.text;

describe("imagesOf", () => {
  it("shows both images of a story, in the theme that is on", () => {
    const state = read([
      { ...CHANGED, theme: "dark", before: "2-before.png" },
      CHANGED,
    ]);
    expect(imagesOf(state, item, "plain", "light")).toEqual({
      ...{ kind: "images", before: "1-before.png", after: "1-after.png" },
      text: expect.stringContaining("at least 10 pixels differ"),
      ...{ width: 1280, height: 800 },
    });
    expect(imagesOf(state, item, "plain", "dark")).toMatchObject({
      before: "2-before.png",
    });
  });

  it("shows only the image after of a new story", () => {
    const state = read([{ ...place, state: "added", after: "1-after.png" }]);
    expect(imagesOf(state, item, "plain", "light")).toMatchObject({
      ...{ kind: "images", before: null },
      text: expect.stringContaining("the story is new"),
    });
  });

  it("says who measured the difference, and what counts as none", () => {
    expect(textOf(read([{ ...CHANGED, state: "same" }]))).toBe(
      "The build of the pull request measured that fewer than 10 pixels differ. It does not count a pixel whose red, green, blue and opacity each differ by at most 3 of 255.",
    );
  });

  it("shows the result only when the browser has loaded both images", () => {
    const shown = imagesOf(read([CHANGED]), item, "plain", "light");
    if (shown?.kind !== "images") throw new Error("There are no images.");
    expect(textOfLoaded(shown, new Set())).toBeNull();
    expect(textOfLoaded(shown, new Set(["1-after.png"]))).toBeNull();
    expect(textOfLoaded(shown, new Set(["1-after.png", "1-before.png"]))).toBe(
      shown.text,
    );
    // One image has nothing to compare with.
    expect(textOfLoaded({ ...shown, before: null }, new Set())).toBe(
      shown.text,
    );
  });

  it("says why there are no images", () => {
    expect(textOf({ kind: "none" })).toBe(
      "The build took no images before and after.",
    );
    expect(textOf({ kind: "failed", reason: "It is damaged." })).toBe(
      "It is damaged.",
    );
    expect(
      textOf(read([{ ...place, state: "failed", reason: "It broke." }])),
    ).toBe("The build could not take images of this story. It broke.");
  });

  it("gives no reason that images.json does not name", () => {
    expect(textOf(read([]), "other")).toBe(
      "There are no images of this story in this theme.",
    );
    expect(textOf(read([CHANGED], 7), "other")).toBe(
      "There are no images of this story in this theme. The build takes at most 20 pairs in a limited time, and it left out 7 variations of this app.",
    );
  });

  it("says nothing about a component that did not change", () => {
    const unchanged = { story: "b.tsx", place: "other" } as const;
    for (const state of [
      read([CHANGED], 3),
      { kind: "none" as const },
      { kind: "failed" as const, reason: "x" },
    ])
      expect(imagesOf(state, unchanged, "plain", "light")).toBeNull();
  });
});
