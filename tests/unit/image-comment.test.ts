import { describe, expect, it } from "vitest";
import type { BundleImage, BundleImages } from "../../src/bundle/images-file";
import { readRecord } from "../../src/gate/record";
import {
  formatImageComment,
  IMAGE_COMMENT_MARKER,
} from "../../src/publish/image-comment";

const PAGE = "https://acme.github.io/web/pr/12/";
const place = {
  story: "apps/web/card.stories.tsx",
  variation: "plain",
  device: "desktop",
  width: 1280,
  height: 800,
  theme: "light",
} as const;
const changedAt = (index: number, state: "changed" | "same" = "changed") =>
  ({
    ...place,
    state,
    before: `${index}-before.png`,
    after: `${index}-after.png`,
  }) satisfies BundleImage;
const failedWith = (reason: string): BundleImage => ({
  ...place,
  state: "failed",
  reason,
});
const appWith = (images: BundleImage[], leftOut = 0, id = "apps--web") => ({
  app: { id, folder: id.replaceAll("--", "/") },
  images: {
    ...{ designKitImages: 1, head: null, base: null, images, leftOut },
    folder: { files: 0, bytes: 0 },
  } satisfies BundleImages,
});
const format = (...apps: ReturnType<typeof appWith>[]) =>
  formatImageComment({ page: PAGE, apps }) ?? "";
const rowsOf = (text: string) =>
  text.split("\n").filter((line) => line.startsWith("| `"));

describe("formatImageComment", () => {
  it("starts with its marker and links to the images", () => {
    const added: BundleImage = {
      ...place,
      variation: "new",
      state: "added",
      after: "2-after.png",
    };
    const text = format(appWith([changedAt(1), added]));
    expect(text.split("\n")[0]).toBe(IMAGE_COMMENT_MARKER);
    const folder = `${PAGE}bundle/apps--web/images/`;
    expect(rowsOf(text)).toEqual([
      `| \`${place.story}\` | \`plain\` | light | Changed | [Before](${folder}1-before.png), [After](${folder}1-after.png) |`,
      `| \`${place.story}\` | \`new\` | light | New | [After](${folder}2-after.png) |`,
    ]);
    expect(text).toContain(`[review page](${PAGE})`);
    expect(text).toContain("The images decide nothing about the design review");
  });

  it("has at most 20 rows for all apps, and counts the others", () => {
    const many = Array.from({ length: 15 }, (_, index) => changedAt(index + 1));
    const same = changedAt(16, "same");
    const text = format(
      appWith([...many, same], 3),
      appWith(many, 4, "apps--docs"),
    );
    expect(rowsOf(text)).toHaveLength(20);
    expect(text).toContain("Stories without a visible difference: 1.");
    // 10 changed ones, and the 7 without images.
    expect(text).toContain("Stories that are not in this list: 17.");
  });

  it("keeps text of the pull request inside a code span", () => {
    const text = format(
      appWith([
        failedWith(
          "`x` | @ada [a](https://evil.example) \\| <img src=x>\n| b |",
        ),
        failedWith(`\u202e${"y".repeat(900)}`),
        failedWith("`"),
      ]),
    );
    const rows = rowsOf(text);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      // Five cells, and nothing of the reason outside of its span.
      expect(row.match(/\|/g)).toHaveLength(6);
      expect(row.replace(/`[^`]*`/g, "")).toBe(
        "|  |  | light | No image:  |  |",
      );
    }
    expect(text).not.toContain("\u202e");
    expect(Math.max(...rows.map((row) => row.length))).toBeLessThan(400);
  });

  it("is no review, also with the text of one in it", () => {
    const review = '```json\n{"designKitReview":1,"items":[]}\n```';
    expect(readRecord(review).kind).toBe("record");
    expect(readRecord(format(appWith([failedWith(review)]))).kind).toBe("none");
  });

  it("says nothing without images", () => {
    expect(formatImageComment({ page: PAGE, apps: [] })).toBeNull();
    expect(formatImageComment({ page: PAGE, apps: [appWith([])] })).toBeNull();
    expect(format(appWith([], 2))).toContain("not in this list: 2.");
  });
});
