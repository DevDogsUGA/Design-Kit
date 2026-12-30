import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { BundleItem } from "../../src/bundle/bundle-file";
import { comparePictures, trimPicture } from "../../src/bundle/compare-images";
import {
  type BundleImages,
  IMAGE_LIMITS,
  imageName,
  readImages,
  refusalOfImage,
  refusalOfImageBytes,
  sizeOfPng,
} from "../../src/bundle/images-file";
import { decodePng, encodePng, type Picture } from "../../src/bundle/png";
import { selectImages, type WantedImage } from "../../src/bundle/select-images";
import {
  type Camera,
  IMAGES_TIME_MS,
  takeImages,
} from "../../src/bundle/take-images";
import { pictureOf } from "./image-samples";

const RED = [200, 30, 30] as const;
const BLUE = [30, 30, 200] as const;

describe("PNG files", () => {
  it("come back as they were", () => {
    const picture = pictureOf(37, 23, [
      { x: 3, y: 4, width: 20, height: 9, color: RED },
      { x: 10, y: 8, width: 20, height: 9, color: BLUE },
    ]);
    const file = encodePng(picture);
    expect(sizeOfPng(file)).toEqual({ width: 37, height: 23 });
    expect(decodePng(file)).toEqual(picture);
  });

  /** A browser chooses a filter for each line. These are the five of the format. */
  it.each([
    [0, [10, 20, 30, 40, 50, 60]],
    [1, [10, 20, 30, 30, 30, 30]],
    [2, [9, 18, 27, 36, 45, 54]],
    // The numbers of the format: 40 - (10 + 4) / 2, and so on.
    [3, [10, 19, 29, 33, 38, 42]],
    [4, [9, 18, 27, 30, 30, 30]],
  ])("are read with the filter %i", (filter, line) => {
    const first = [0, 1, 2, 3, 4, 5, 6];
    const data = Buffer.from([...first, filter, ...line]);
    const file = encodePng({
      ...{ width: 2, height: 2 },
      pixels: new Uint8Array(16),
    });
    const start = file.indexOf("IDAT") - 4;
    const content = deflateSync(data);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(content.length);
    const parts = [length, Buffer.from("IDAT"), content, Buffer.alloc(4)];
    const { pixels } = decodePng(
      Buffer.concat([file.subarray(0, start), ...parts]),
    );
    expect([...pixels.subarray(8)]).toEqual([
      ...[10, 20, 30, 255],
      ...[40, 50, 60, 255],
    ]);
  });

  it("of another kind are an error", () => {
    const file = encodePng(pictureOf(2, 2));
    file[24] = 16;
    expect(() => decodePng(file)).toThrow("cannot read");
    expect(() => decodePng(Buffer.from("no image"))).toThrow("cannot read");
  });
});

describe("comparePictures", () => {
  const box = { x: 100, y: 100, width: 100, height: 60, color: RED };
  const page = (...boxes: Parameters<typeof pictureOf>[2] & object) =>
    pictureOf(1280, 800, boxes);

  it("finds no difference between equal pictures, and shows the content", () => {
    const { isSame, before, after } = comparePictures(page(box), page(box));
    expect(isSame).toBe(true);
    expect(before).toEqual(after);
    // With 16 empty pixels on each side.
    expect(before).toMatchObject({ width: 132, height: 92 });
  });

  it("finds another color of something small on a large page", () => {
    const icon = { x: 120, y: 120, width: 5, height: 5 };
    const { isSame } = comparePictures(
      page(box, { ...icon, color: BLUE }),
      page(box, { ...icon, color: [255, 255, 255] }),
    );
    // 25 pixels are few of the page, and more than the limit of 10.
    expect(isSame).toBe(false);
  });

  it.each([
    [9, true],
    [10, false],
  ])("counts %i different pixels as the same: %s", (width, isSame) => {
    const line = { x: 120, y: 120, width, height: 1, color: BLUE };
    expect(comparePictures(page(box), page(box, line)).isSame).toBe(isSame);
  });

  it("ignores a very small step of a color", () => {
    const shade = (step: number) =>
      page({ ...box, color: [RED[0] + step, RED[1], RED[2]] });
    expect(comparePictures(shade(0), shade(3)).isSame).toBe(true);
    expect(comparePictures(shade(0), shade(5)).isSame).toBe(false);
  });

  it("shows the same area of both when something moved or grew", () => {
    const { isSame, before, after } = comparePictures(
      page(box),
      pictureOf(1280, 1500, [{ ...box, y: 1300 }]),
    );
    expect(isSame).toBe(false);
    expect(before).toMatchObject({ width: 132, height: 1292 });
    expect(after).toMatchObject({ width: 132, height: 1292 });
  });

  it("keeps an empty page whole", () => {
    expect(trimPicture(pictureOf(30, 20))).toMatchObject({
      ...{ width: 30, height: 20 },
    });
  });
});

const item = (
  story: string,
  files: Record<string, string>,
  { uses = [] as string[], slugs = ["plain"] } = {},
): BundleItem => {
  const stories = slugs.map((slug) => ({
    ...{ id: `${story}--${slug}`, slug, name: slug },
  }));
  const [first = { id: "", slug: "", name: "" }, ...rest] = stories;
  return {
    ...{ story, id: story, name: story, group: "Components", status: null },
    ...{ kind: "component", props: null, stories: [first, ...rest] },
    ...{ uses, files },
  };
};
const light = (...items: BundleItem[]) => ({
  items,
  colorSchemes: ["light" as const],
});
const namesOf = (wanted: readonly WantedImage[]) =>
  wanted.map(
    ({ story, variation, theme, before }) =>
      `${story}/${variation}/${theme}${before === null ? " new" : ""}`,
  );

describe("selectImages", () => {
  it("takes only items whose files differ, and new variations", () => {
    const { wanted, leftOut } = selectImages(
      light(
        item("same", { a: "1" }),
        item("changed", { b: "2" }, { slugs: ["plain", "extra"] }),
        item("less", { c: "1" }),
      ),
      light(
        item("same", { a: "1" }),
        item("changed", { b: "1" }),
        item("less", { c: "1", d: "1" }),
        item("gone", { e: "1" }),
      ),
    );
    expect(namesOf(wanted)).toEqual([
      "changed/plain/light",
      "less/plain/light",
      "changed/extra/light new",
    ]);
    expect(leftOut).toBe(0);
  });

  it("puts own changes first, then users of a changed item, then new items", () => {
    const button = { "button.tsx": "2" };
    const { wanted } = selectImages(
      light(
        item("new", { "new.tsx": "1" }),
        item("form", button, { uses: ["button"] }),
        item("card", { ...button, "card.tsx": "2" }, { uses: ["button"] }),
        item("button", button, { slugs: ["z", "a"] }),
      ),
      light(
        item("form", { "button.tsx": "1" }),
        item("card", { "button.tsx": "1", "card.tsx": "1" }),
        item("button", { "button.tsx": "1" }, { slugs: ["a", "z"] }),
      ),
    );
    expect(namesOf(wanted)).toEqual([
      "card/plain/light",
      // The order of the story file, and not of the alphabet.
      "button/z/light",
      "form/plain/light",
      "new/plain/light new",
      // The second one of any item comes after the first one of each.
      "button/a/light",
    ]);
  });

  it("takes both themes, and knows when the base has only one", () => {
    const both: ("light" | "dark")[] = ["light", "dark"];
    const head = { ...light(item("a", { a: "2" })), colorSchemes: both };
    const base = light(item("a", { a: "1" }));
    expect(
      namesOf(selectImages(head, { ...base, colorSchemes: both }).wanted),
    ).toEqual(["a/plain/light", "a/plain/dark"]);
    expect(namesOf(selectImages(head, base).wanted)).toEqual([
      "a/plain/light",
      "a/plain/dark new",
    ]);
  });

  it("puts an own edit before those of a file that many share", () => {
    const shared = (name: string, more: Record<string, string> = {}) =>
      [
        item(name, { "sdk.ts": "2", ...more }),
        item(name, {
          "sdk.ts": "1",
          ...Object.fromEntries(Object.keys(more).map((path) => [path, "1"])),
        }),
      ] as const;
    const pairs = [
      shared("button"),
      shared("card"),
      shared("tag", { "tag.tsx": "2" }),
    ];
    const { wanted } = selectImages(
      light(...pairs.map(([head]) => head)),
      light(...pairs.map(([, base]) => base)),
    );
    expect(wanted.map(({ story }) => story)).toEqual(["tag", "button", "card"]);
  });

  it("leaves room for each item when one has many variations", () => {
    const slugs = Array.from({ length: 30 }, (_, index) => `s${index}`);
    const { wanted } = selectImages(
      light(item("many", { a: "2" }, { slugs }), item("tag", { b: "2" })),
      light(item("many", { a: "1" }, { slugs }), item("tag", { b: "1" })),
    );
    expect(namesOf(wanted).slice(0, 2)).toEqual([
      "many/s0/light",
      "tag/plain/light",
    ]);
    expect(wanted).toHaveLength(20);
  });

  it("counts what is over 20", () => {
    const slugs = Array.from({ length: 23 }, (_, index) => `s${index}`);
    const { wanted, leftOut } = selectImages(
      light(item("a", { a: "2" }, { slugs })),
      light(item("a", { a: "1" }, { slugs })),
    );
    expect(wanted.map(({ variation }) => variation)).toEqual(
      slugs.slice(0, 20),
    );
    expect(leftOut).toBe(3);
  });
});

/** With the start of the hash of the file. */
const named = (start: string): unknown =>
  expect.stringMatching(new RegExp(`^${start}-[\\da-f]{16}\\.png$`));

describe("takeImages", () => {
  const wanted = (...before: (string | null)[]): WantedImage[] =>
    before.map((id, index) => ({
      ...{ story: `item-${index}`, variation: "plain", theme: "light" },
      ...{ viewMode: "story", before: id, after: `new-${index}` },
    }));
  const SHOWN: Record<string, Picture> = {
    red: pictureOf(100, 80, [
      { x: 20, y: 20, width: 30, height: 30, color: RED },
    ]),
    blue: pictureOf(100, 80, [
      { x: 20, y: 20, width: 30, height: 30, color: BLUE },
    ]),
  };
  /** Each view shows the picture with its name, and any other name fails. */
  const run = async (
    pairs: WantedImage[],
    views: Record<string, string>,
    now?: () => number,
  ) => {
    const files = new Map<string, Buffer>();
    const asked: string[] = [];
    const camera: Camera = {
      take: async (side, { id }) => {
        asked.push(`${side} ${id}`);
        const picture = SHOWN[views[id] ?? ""];
        if (!picture) throw new Error(`No ${id}\u202e.`);
        return encodePng(picture);
      },
    };
    const taken = await takeImages({
      wanted: { wanted: pairs, leftOut: 2 },
      ...{ camera, size: { width: 1280, height: 800 } },
      write: (name, file) => void files.set(name, file),
      signal: new AbortController().signal,
      ...(now && { now }),
    });
    return { ...taken, files, asked };
  };

  it("says for each variation what the images show", async () => {
    const { images, leftOut, files, asked } = await run(
      wanted("old-0", "old-1", null),
      {
        "old-0": "red",
        "new-0": "blue",
        "old-1": "red",
        "new-1": "red",
        "new-2": "blue",
      },
    );
    expect(images).toEqual([
      {
        ...{ story: "item-0", variation: "plain", theme: "light" },
        ...{ device: "desktop", width: 1280, height: 800, state: "changed" },
        ...{ before: named("1-before"), after: named("1-after") },
      },
      expect.objectContaining({
        ...{
          state: "same",
          before: named("2-before"),
          after: named("2-after"),
        },
      }),
      expect.objectContaining({ state: "added", after: named("3-after") }),
    ]);
    expect(leftOut).toBe(2);
    expect([...files.keys()]).toEqual([
      ...[
        named("1-before"),
        named("1-after"),
        named("2-before"),
        named("2-after"),
      ],
      named("3-after"),
    ]);
    expect(asked).toEqual([
      ...["base old-0", "head new-0", "base old-1", "head new-1", "head new-2"],
    ]);
  });

  it("goes on after one that fails, and names its side", async () => {
    const { images, files } = await run(wanted("old-0", "old-1", "old-2"), {
      "new-0": "red",
      "old-1": "red",
      "old-2": "red",
      "new-2": "blue",
    });
    expect(images).toEqual([
      expect.objectContaining({
        state: "failed",
        reason: "In the version before: No old-0 .",
      }),
      expect.objectContaining({ state: "failed", reason: "No new-1 ." }),
      expect.objectContaining({ state: "changed" }),
    ]);
    expect([...files.keys()]).toEqual([named("3-before"), named("3-after")]);
  });

  it("starts no pair after its time, and counts the rest", async () => {
    // It asks at the start, and before each pair.
    const times = [0, 0, IMAGES_TIME_MS - 1, IMAGES_TIME_MS];
    const { images, leftOut } = await run(
      wanted("old", "old", "old", "old"),
      { old: "red", "new-0": "red", "new-1": "red" },
      () => times.shift() ?? 0,
    );
    expect(images).toHaveLength(2);
    expect(leftOut).toBe(4);
  });
});

const COMMIT = "a".repeat(40);
const PLACE = {
  ...{ story: "src/a.stories.tsx", variation: "plain", device: "desktop" },
  ...{ width: 1280, height: 800, theme: "dark" },
};
const FILE = {
  ...{ designKitImages: 1, head: COMMIT, base: null, leftOut: 3 },
  folder: { files: 3, bytes: 900 },
  images: [
    {
      ...{ ...PLACE, state: "changed" },
      ...{ before: "1-before.png", after: "1-after.png" },
    },
    { ...PLACE, theme: "light", state: "added", after: "20-after.png" },
    { ...PLACE, variation: "x", state: "failed", reason: "It\nfailed." },
  ],
};
const first = (change: object) => ({
  ...FILE,
  images: [{ ...FILE.images[0], ...change }],
});

describe("readImages", () => {
  it("reads what the command writes", () => {
    const reading = readImages(JSON.stringify(FILE));
    if (reading.kind !== "read") throw new Error(reading.error);
    const images: BundleImages = reading.images;
    expect(images).toEqual(FILE);
  });

  it.each([
    ["no JSON", "{", "not valid JSON"],
    ["another file", "{}", "did not write it"],
    ["a list", "[]", "did not write it"],
    ["another version", { ...FILE, designKitImages: 2 }, "Another version"],
    ["an unknown key", { ...FILE, html: "<b>" }, "unknown key"],
    ["a missing key", { ...FILE, leftOut: undefined }, 'no "leftOut"'],
    ["a negative count", { ...FILE, leftOut: -1 }, "whole number"],
    ["another commit", { ...FILE, head: "main" }, "head"],
    ["too many", { ...FILE, images: Array(21).fill(PLACE) }, "more than 20"],
    [
      "a variation twice",
      { ...FILE, images: [FILE.images[2], FILE.images[2]] },
      "variation twice",
    ],
    ["an unknown state", first({ state: "approved" }), "state"],
    ["a reason next to images", first({ reason: "x" }), "unknown key"],
    ["a state without its image", first({ state: "failed" }), 'no "reason"'],
    ["another folder", first({ before: "../1-before.png" }), "before"],
    ["another address", first({ after: "https://a.b/1-after.png" }), "after"],
    ["another ending", first({ after: "1-after.svg" }), "after"],
    ["a line after the name", first({ after: "1-after.png\n" }), "after"],
    ["one file twice", first({ after: "1-before.png" }), "file twice"],
    ["another path", first({ story: "../a.tsx" }), "story"],
    ["another device", first({ device: "phone" }), "device"],
    ["another theme", first({ theme: "red" }), "theme"],
  ])("refuses %s", (_, value, text) => {
    const reading = readImages(
      typeof value === "string" ? value : JSON.stringify(value),
    );
    expect(reading).toEqual({
      kind: "invalid",
      error: expect.stringContaining(text),
    });
  });

  it("refuses a very long file before it reads it", () => {
    expect(readImages(" ".repeat(200_001))).toMatchObject({ kind: "invalid" });
  });

  it("refuses a text that turns the direction", () => {
    const images = [{ ...FILE.images[2], reason: "a\u202eb" }];
    expect(readImages(JSON.stringify({ ...FILE, images })).kind).toBe(
      "invalid",
    );
  });

  it("takes every name that the command gives", () => {
    for (const index of [0, 9, IMAGE_LIMITS.pairs - 1])
      expect(
        readImages(
          JSON.stringify(
            first({
              before: imageName(index, "before", "0".repeat(64)),
              after: imageName(index, "after", "0".repeat(64)),
            }),
          ),
        ).kind,
      ).toBe("read");
  });
});

describe("refusalOfImage", () => {
  const fileOf = (width: number, height: number) => {
    const file = encodePng(pictureOf(1, 1));
    file.writeUInt32BE(width, 16);
    file.writeUInt32BE(height, 20);
    return file;
  };
  const whole = fileOf(10, 10);
  const end = whole.length;

  it("takes a PNG up to the limits", () => {
    expect(refusalOfImage(fileOf(4000, 10_000))).toBeNull();
    expect(refusalOfImageBytes(2_000_000)).toBeNull();
  });

  it.each([
    ["too large", Buffer.concat([whole, Buffer.alloc(2_000_000)]), "2 MB"],
    ["too wide", fileOf(4001, 10), "4,000 by 10,000"],
    ["too high", fileOf(10, 10_001), "4,000 by 10,000"],
    ["empty", fileOf(0, 10), "no PNG"],
    ["cut in its first part", whole.subarray(0, 23), "no PNG"],
    ["cut after its size", whole.subarray(0, 24), "no complete PNG"],
    ["cut before its end", whole.subarray(0, end - 12), "no complete PNG"],
    ["cut in its end", whole.subarray(0, end - 1), "no complete PNG"],
    [
      "without a picture",
      Buffer.concat([whole.subarray(0, 33), whole.subarray(end - 12)]),
      "no complete PNG",
    ],
    [
      "longer than its parts",
      Buffer.concat([whole, Buffer.from("<script>")]),
      "no complete PNG",
    ],
    ["HTML", Buffer.from("<script>alert(1)</script>".padEnd(30)), "no PNG"],
  ])("refuses one that is %s", (_, file, text) => {
    expect(refusalOfImage(file)).toContain(text);
  });
});
