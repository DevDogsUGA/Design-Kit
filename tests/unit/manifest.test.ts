import { satisfies } from "semver";
import { describe, expect, it } from "vitest";
import pkg from "../../package.json";
import {
  CN_VERSION,
  STORYBOOK_PACKAGES,
  STORYBOOK_VERSION,
  storyRegistryUrl,
  TAG_BADGES_VERSION,
} from "../../src/core/upstream";
import { KIT_VERSION, kitDriftNotice } from "../../src/core/version";

const peers: Record<string, string> = pkg.peerDependencies;

describe("package.json", () => {
  it("marks every peer as optional", () => {
    expect(pkg.peerDependenciesMeta).toEqual(
      Object.fromEntries(
        Object.keys(peers).map((name) => [name, { optional: true }]),
      ),
    );
  });

  it("has no root export", () => {
    expect(Object.keys(pkg.exports)).toEqual([
      "./eslint",
      "./vitest",
      "./storybook",
      "./schema.json",
      "./package.json",
    ]);
  });

  it.each([
    ...STORYBOOK_PACKAGES.map((name) => [name, STORYBOOK_VERSION]),
    ["storybook-addon-tag-badges", TAG_BADGES_VERSION],
    ["cn", CN_VERSION],
  ] as [string, string][])(
    "accepts the pinned %s@%s as a peer",
    (name, version) => {
      expect(satisfies(version, peers[name]!)).toBe(true);
    },
  );
});

it("builds story URLs from the pinned commit", () => {
  expect(storyRegistryUrl("button")).toBe(
    "https://raw.githubusercontent.com/lloydrichards/shadcn-storybook-registry/6f021b67e3dcaa90290bbf5cc510c7d2d4d8f573/public/v4/radix/button-story.json",
  );
});

describe("kitDriftNotice", () => {
  it.each([
    ["0.1.0", "0.1.1"],
    ["0.9.0", "0.10.0"],
    ["0.1.0-dev.2", "0.1.0-dev.10"],
    ["0.1.0-dev.2", "0.1.0"],
  ])("reports that %s is behind %s", (recorded, installed) => {
    expect(kitDriftNotice(recorded, installed)).toContain(
      "npx --no design-kit update",
    );
    expect(kitDriftNotice(installed, recorded)).toBeNull();
  });

  it("says nothing for the installed version", () => {
    expect(kitDriftNotice(KIT_VERSION)).toBeNull();
  });
});
