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
  otherFiles: [],
  isBuilt: true,
  versions: [],
});
const listed = [
  item("ui-button", "Button", "UI components"),
  item("card", "Card"),
  item("orbit-card", "Orbit card", "Drafts"),
  item("field-card", "Field card", "Other"),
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
      otherFiles: [],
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
    expect(ids(placed.items)).toEqual(["card", "ui-button"]);
    expect(placed.items[0]).toMatchObject({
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
    expect(ids(placed.items)).toEqual(["orbit-card", "ui-button", "card"]);
    expect(placed.items[2]?.versions).toHaveLength(2);
  });
  it("keeps a component of the app that is a design of another item", () => {
    const versions = { orbit: "ui-button", field: "field-card" };
    const items = [{ id: "chip", name: "Chip", versions }];
    const placed = placeDesigns(listed, file({ items, decisions: [] }));
    expect(ids(placed.items).sort()).toEqual([
      ...["card", "chip", "orbit-card", "ui-button"],
    ]);
    const chip = placed.items.find(({ id }) => id === "chip");
    expect(chip).toMatchObject({ isBuilt: false, name: "Chip" });
  });
  it("blocks every item of a decision that shows a design in two files", () => {
    const [banner] = file().decisions;
    const other = "src/orbit-card-2.stories.tsx";
    const placed = placeDesigns(
      [...listed, item("chip", "Chip")].map((one) =>
        one.id === "orbit-card" ? { ...one, otherFiles: [other] } : one,
      ),
      file({
        decisions: [
          { ...banner!, items: ["ui-button", "card"] },
          { ...banner!, id: "icon", items: ["card", "ui-button"] },
          { ...banner!, id: "gap", items: ["chip"] },
        ],
      }),
    );
    expect(placed.problems).toEqual([
      expect.stringContaining(`src/orbit-card.stories.tsx and ${other}`),
    ]);
    expect(placed.blocked).toEqual({
      card: placed.problems,
      "ui-button": placed.problems,
    });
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
  it.each<[string, Record<string, string>, number]>([
    ["its only option", { red: "Red" }, 0],
    ["one of its options", { orbit: "Red", red: "Red" }, 1],
  ])(
    "blocks the items of a decision when %s names no design",
    (_, options, decisions) => {
      const [banner] = file().decisions;
      const placed = placeDesigns(
        listed,
        file({
          decisions: [{ ...banner!, items: ["card", "gone"], options }],
        }),
      );
      expect(placed.decisions).toHaveLength(decisions);
      expect(placed.blocked).toEqual({
        card: [
          'In design-review.json, the decision "banner" has an option for "red", which is not in designs. Add the design or remove the option.',
        ],
      });
      expect(placed.problems).toHaveLength(2);
    },
  );
});
