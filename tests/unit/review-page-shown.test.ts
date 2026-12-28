import { describe, expect, it } from "vitest";
import { formatShown, readShown } from "../../src/review/page/shown";

const digest = "a".repeat(64);

describe("shown.json", () => {
  it("has one digest for each app", () => {
    const digests = new Map([
      ["root", digest],
      ["apps--web", "b".repeat(64)],
    ]);
    expect(readShown(formatShown(digests))).toEqual(digests);
    expect(formatShown(new Map([["root", digest]]))).toBe(
      `{"apps":{"root":{"shownDigest":"${digest}"}}}\n`,
    );
  });

  it("says nothing about an app that nobody can read", () => {
    const read = (value: unknown) => readShown(JSON.stringify(value)).size;
    expect(readShown("<html>").size).toBe(0);
    for (const value of [null, [], {}, { apps: null }, { root: digest }])
      expect(read(value)).toBe(0);
    for (const app of [null, digest, {}, { shownDigest: 1 }])
      expect(read({ apps: { root: app } })).toBe(0);
    expect(read({ apps: { root: { shownDigest: "A".repeat(64) } } })).toBe(0);
    const mixed = { apps: { a: {}, b: { shownDigest: digest } } };
    expect([...readShown(JSON.stringify(mixed))]).toEqual([["b", digest]]);
  });
});
