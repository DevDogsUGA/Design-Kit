import { describe, expect, it } from "vitest";
import type { DesignFile } from "../../src/review/contract";
import { placeDesigns } from "../../src/review/designs";
import type { ItemGroup, ReviewItem } from "../../src/review/items";
import { mergeDevices } from "../../src/review/project";

const item = (
  id: string,
  name: string,
  group: ItemGroup = "Components",
): ReviewItem => ({
  id,
  name,
  group,
  kind: "component",
  file: `src/${id}.stories.tsx`,
  status: "proposed",
  stories: [{ id: `${id}--default`, slug: "default", name: "Default" }],
  isBuilt: true,
  versions: [],
});
const listed = [
  item("ui-button", "Button", "UI components"),
  item("card", "Card"),
  item("orbit-card", "Orbit card"),
  item("field-card", "Field card"),
];
const file = (change: Partial<DesignFile> = {}): DesignFile => ({
  schemaVersion: 1,
  designs: [
    { id: "orbit", name: "Orbit" },
    { id: "field", name: "Field" },
  ],
  items: [
    {
      id: "card",
      name: "Event card",
      versions: { field: "field-card", orbit: "orbit-card" },
    },
  ],
  decisions: [
    {
      id: "banner",
      name: "Banner",
      items: ["card"],
      options: { orbit: "Red", field: "Green" },
    },
  ],
  ...change,
});
const ids = (items: readonly ReviewItem[]) => items.map(({ id }) => id);

describe("placeDesigns", () => {
  it("moves the designs into the item, in the order of the file", () => {
    const placed = placeDesigns(listed, file());
    expect(ids(placed.items)).toEqual(["ui-button", "card"]);
    expect(placed.items[1]).toMatchObject({
      name: "Card",
      isBuilt: true,
      file: "src/card.stories.tsx",
      versions: [
        { design: "orbit", file: "src/orbit-card.stories.tsx" },
        { design: "field", stories: [{ id: "field-card--default" }] },
      ],
    });
    expect(placed.decisions).toEqual(file().decisions);
    expect(placed.problems).toEqual([]);
  });
  it("lists an item that has only designs", () => {
    const placed = placeDesigns(
      listed.filter(({ id }) => id !== "card"),
      file(),
    );
    expect(placed.items[1]).toMatchObject({
      id: "card",
      name: "Event card",
      isBuilt: false,
      file: "src/orbit-card.stories.tsx",
      stories: [{ id: "orbit-card--default" }],
    });
  });
  it("keeps the app's own component when it is also a design", () => {
    const placed = placeDesigns(
      listed,
      file({
        items: [
          {
            id: "card",
            name: "Card",
            versions: { orbit: "card", field: "field-card" },
          },
        ],
      }),
    );
    expect(ids(placed.items)).toEqual(["ui-button", "card", "orbit-card"]);
    expect(placed.items[1]?.versions).toHaveLength(2);
  });
  it("reports ids that name nothing, and uses the rest", () => {
    const placed = placeDesigns(
      listed,
      file({
        items: [
          {
            id: "card",
            name: "Card",
            versions: { broad: "orbit-card", field: "gone" },
          },
          { id: "nothing", name: "Nothing", versions: {} },
        ],
        decisions: [
          {
            id: "banner",
            name: "Banner",
            items: ["missing", "card"],
            options: { orbit: "Red", broad: "Blue" },
          },
          {
            id: "icon",
            name: "Icon",
            items: ["missing"],
            options: { orbit: "Star" },
          },
        ],
      }),
    );
    expect(ids(placed.items).sort()).toEqual(ids(listed).sort());
    expect(placed.decisions).toEqual([
      {
        id: "banner",
        name: "Banner",
        items: ["card"],
        options: { orbit: "Red" },
      },
    ]);
    const text = placed.problems.join("\n");
    for (const part of [
      'the item "card" has a version for "broad"',
      'the item "card" names "gone" for "field"',
      'the item "nothing" has no stories',
      'the decision "banner" names the item "missing"',
      'the decision "banner" has an option for "broad"',
      'the decision "icon" names the item "missing"',
    ])
      expect(text).toContain(part);
    expect(placed.problems).toHaveLength(6);
  });
});

describe("mergeDevices", () => {
  it("replaces only the sizes that the app sets", () => {
    expect(mergeDevices().tablet).toEqual({ width: 768, height: 1024 });
    expect(mergeDevices({ phone: { width: 400, height: 900 } })).toEqual({
      desktop: { width: 1280, height: 800 },
      tablet: { width: 768, height: 1024 },
      phone: { width: 400, height: 900 },
    });
  });
});
