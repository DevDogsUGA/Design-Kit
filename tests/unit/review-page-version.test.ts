import { describe, expect, it } from "vitest";
import type { BundleItem, ReviewBundle } from "../../src/bundle/bundle-file";
import type { Draft } from "../../src/review/page/drafts";
import type { BundleState } from "../../src/review/page/items";
import {
  isLost,
  OUTDATED_VERSION,
  pinsOf,
  versionOf,
} from "../../src/review/page/version";

const DIGEST = "a".repeat(64);
const PHONE = "plain/phone/dark";
const shown: BundleItem = {
  ...{ story: "tile.stories.tsx", id: "tile", name: "Tile", uses: [] },
  ...{ group: "Components", kind: "component", status: null, props: null },
  files: { "tile.tsx": "b".repeat(64) },
  stories: [{ id: "tile--plain", slug: "plain", name: "Plain" }],
};
const bundle: ReviewBundle = {
  ...{ designKitBundle: 1, kitVersion: "0.6.0", base: null, items: [shown] },
  ...{ head: "1".repeat(40), app: { name: "web", path: "" } },
  colorSchemes: ["light", "dark"],
  devices: {
    desktop: { width: 1280, height: 800 },
    tablet: { width: 768, height: 1024 },
    phone: { width: 390, height: 844 },
  },
  ...{ design: null, storyTests: null, problems: [] },
  storybook: { files: 1, bytes: 1 },
  digests: { file: DIGEST, storybook: DIGEST, images: null },
};
const stateOf = (change: Partial<ReviewBundle> = {}): BundleState => ({
  ...{ kind: "current", bundle: { ...bundle, ...change } },
});
const version = versionOf({ shown }, stateOf(), DIGEST);

describe("the version of a preview", () => {
  it("is the same for another commit that shows the same", () => {
    const later = stateOf({
      ...{ head: "2".repeat(40), kitVersion: "0.6.1", problems: ["No."] },
      digests: { ...bundle.digests, file: "c".repeat(64) },
    });
    const files = { "tile.tsx": "c".repeat(64) };
    expect(version.isKnown).toBe(true);
    expect(versionOf({ shown: { ...shown, files } }, later, DIGEST)).toEqual(
      version,
    );
  });

  it.each<[string, () => unknown]>([
    [
      "the files that the page shows, whatever review.json says",
      () => versionOf({ shown }, stateOf(), "c".repeat(64)),
    ],
    [
      "the size of a device",
      () => {
        const phone = { width: 600, height: 844 };
        const devices = { ...bundle.devices, phone };
        return versionOf({ shown }, stateOf({ devices }), DIGEST);
      },
    ],
    [
      "the color schemes, because one alone gives the preview no theme",
      () => versionOf({ shown }, stateOf({ colorSchemes: ["dark"] }), DIGEST),
    ],
    [
      "the story that a name opens",
      () => {
        const [plain] = shown.stories;
        const stories: BundleItem["stories"] = [{ ...plain, id: "x--plain" }];
        return versionOf({ shown: { ...shown, stories } }, stateOf(), DIGEST);
      },
    ],
  ])("is another one after a change of %s", (_, next) => {
    expect(next()).toMatchObject({ isKnown: true });
    expect(next()).not.toEqual(version);
  });

  it("is unknown without the digest of the shown files, or without previews", () => {
    const none: BundleState = { kind: "none", reason: "No." };
    for (const unknown of [
      versionOf({ shown }, stateOf(), undefined),
      versionOf({ shown }, none, DIGEST),
      versionOf({ shown }, undefined, DIGEST),
      versionOf({ shown: null }, stateOf(), DIGEST),
    ])
      expect(unknown.isKnown).toBe(false);
  });
});

describe("the elements that the page outlines", () => {
  const pin = { path: "main > h2", name: "h2", version: version.id };
  const comments = [
    { text: "No element.", variation: PHONE },
    { text: "Why?", variation: PHONE, pin },
    { text: "Elsewhere.", variation: "plain/desktop/dark", pin },
  ];
  const draft: Draft = {
    ...{ text: "", variation: PHONE },
    element: { ...pin, path: "main > p", name: "p", text: "Hello" },
  };
  const now = { comments, draft, variation: PHONE, version, isConfirmed: true };

  it("are those of the comments and the draft on the screen", () => {
    expect(pinsOf(now)).toEqual([
      { id: "1", label: "2", path: "main > h2", name: "h2" },
      { id: "picked", label: "New comment", path: "main > p", name: "p" },
    ]);
    expect(isLost(draft, version)).toBe(false);
  });

  it("are none in another version, or in one that nobody knows", () => {
    const other = versionOf({ shown }, stateOf(), "c".repeat(64));
    const unknown = versionOf({ shown }, stateOf(), undefined);
    for (const next of [other, unknown, OUTDATED_VERSION]) {
      expect(pinsOf({ ...now, version: next })).toEqual([]);
      expect(isLost(draft, next)).toBe(true);
    }
    // Also not when someone picked the element in just that unknown version.
    const element = { ...pin, text: "", version: unknown.id };
    const picked = { ...draft, element };
    expect(isLost(picked, unknown)).toBe(false);
    expect(pinsOf({ ...now, draft: picked, version: unknown })).toEqual([]);
  });

  it("wait until the page knows that the preview is of no newer build", () => {
    expect(pinsOf({ ...now, isConfirmed: false })).toEqual([]);
  });
});
