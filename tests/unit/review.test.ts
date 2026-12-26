import { describe, expect, it } from "vitest";
import {
  BUILT,
  choose,
  formatAddress,
  readAddress,
  storiesOf,
  versionsOf,
} from "../../src/review/address";
import { arrange, bestColumns, labelOf } from "../../src/review/arrange";
import { readMessage, storybookMessage } from "../../src/review/channel";
import {
  listItems,
  type ReviewItem,
  type ReviewStory,
} from "../../src/review/items";
import { listFields, unionOptions } from "../../src/review/props";

const paths = {
  draft: "src/components/ui-draft",
  ui: "src/components/ui",
  components: "./src/components/",
  routes: "src/routes",
  foundations: "src/design",
};
function entry(
  id: string,
  title: string,
  importPath: string,
  { type = "story", name = "Default", tags = ["dev", "proposed"] } = {},
) {
  return { [id]: { id, type, title, name, importPath, tags } };
}
const index = {
  v: 5,
  entries: {
    ...entry(
      "ui-button--docs",
      "ui/Button",
      "./src/components/ui/button.stories.tsx",
      {
        type: "docs",
        tags: ["autodocs", "agreed"],
      },
    ),
    ...entry(
      "ui-button--default",
      "ui/Button",
      "./src/components/ui/button.stories.tsx",
      {
        tags: ["agreed"],
      },
    ),
    ...entry(
      "ui-button--outline",
      "ui/Button",
      "./src/components/ui/button.stories.tsx",
      {
        name: "Outline",
      },
    ),
    ...entry(
      "ui-item--default",
      "ui/Item",
      "./src/components/ui-draft/item.stories.tsx",
    ),
    ...entry("home--default", "Home", "./src/routes/home.stories.tsx", {
      tags: [],
    }),
    ...entry(
      "card--default",
      "Events/Card",
      "./src/components/card.stories.tsx",
    ),
    ...entry("odd--default", "Odd", "./other/odd.stories.tsx"),
    ...entry(
      "foundations--docs",
      "Foundations",
      "./src/design/Foundations.mdx",
      {
        type: "docs",
        tags: ["proposed", "unattached-mdx"],
      },
    ),
    ...entry(
      "ui-button--guide",
      "ui/Button",
      "./src/components/ui/button-guide.mdx",
      {
        type: "docs",
        name: "Guide",
        tags: ["autodocs", "attached-mdx"],
      },
    ),
    "ui-button--default:clicks": {
      ...entry(
        "ui-button--default:clicks",
        "ui/Button",
        "./src/components/ui/button.stories.tsx",
      )["ui-button--default:clicks"],
      subtype: "test",
    },
    broken: { id: 4 },
  },
};
const items = listItems(index, paths);
const project = {
  items,
  colorSchemes: ["light", "dark"] as ("light" | "dark")[],
};
const button = items.find(({ id }) => id === "ui-button")!;

describe("listItems", () => {
  it("groups by the deepest folder, in a fixed order", () => {
    expect(items.map(({ name, group }) => `${group}: ${name}`)).toEqual([
      "Foundations: Foundations",
      "Drafts: Item",
      "UI components: Button",
      "UI components: Button: Guide",
      "Components: Card",
      "Pages: Home",
      "Other: Odd",
    ]);
  });
  it("keeps the stories of a component and leaves out its autodocs page", () => {
    expect(button.stories.map(({ slug }) => slug)).toEqual([
      "default",
      "outline",
    ]);
    expect(button).toMatchObject({
      kind: "component",
      status: "agreed",
      file: "src/components/ui/button.stories.tsx",
    });
  });
  it("lists a written docs page as an item of its own", () => {
    expect(items[0]).toMatchObject({ id: "foundations--docs", kind: "docs" });
    expect(items.find(({ id }) => id === "home")?.status).toBeNull();
  });
  it("lists a written page that also has the autodocs tag", () => {
    expect(items.find(({ id }) => id === "ui-button--guide")?.kind).toBe(
      "docs",
    );
  });
  it("rejects a value that is not an index", () => {
    expect(() => listItems({ error: "x" }, paths)).toThrow("no entries");
    expect(() => listItems(null, paths)).toThrow("no entries");
  });
});

describe("the address", () => {
  const read = (address: string) => {
    const { pathname, search } = new URL(address, "http://127.0.0.1");
    return readAddress({ pathname, search }, project);
  };
  it("gives defaults, and leaves them out again", () => {
    const view = read("/library/ui-button");
    expect(view).toMatchObject({
      stories: ["default"],
      devices: ["desktop"],
      themes: ["light"],
    });
    expect(formatAddress({ ...view, item: button }, project)).toBe(
      "/library/ui-button",
    );
  });
  it("reads back what it writes", () => {
    const address =
      "/library/ui-button?story=outline,default&screen=desktop,phone&theme=dark";
    const view = read(address);
    expect(view.stories).toEqual(["outline", "default"]);
    expect(formatAddress({ ...view, item: button }, project)).toBe(address);
  });
  it("drops values that do not exist", () => {
    expect(
      read("/library/ui-button?story=nope&screen=watch&theme=blue"),
    ).toMatchObject({
      stories: ["default"],
      devices: ["desktop"],
      themes: ["light"],
    });
  });
  it("names a missing item, and survives a broken escape", () => {
    expect(read("/library/gone")).toMatchObject({
      item: null,
      requested: "gone",
    });
    expect(read("/library/%E0%A4%A")).toMatchObject({ item: null });
    expect(read("/")).toMatchObject({ item: null, requested: null });
  });
  it("uses the only theme of the app", () => {
    expect(
      readAddress(
        { pathname: "/", search: "" },
        { items, colorSchemes: ["dark"] },
      ).themes,
    ).toEqual(["dark"]);
  });
});

describe("the address of the review", () => {
  const story = (component: string, slug: string) => ({
    id: `${component}--${slug}`,
    slug,
    name: slug,
  });
  const versions = [
    {
      design: "orbit",
      file: "orbit.stories.tsx",
      stories: [story("orbit-button", "default")] as [ReviewStory],
    },
    {
      design: "field",
      file: "field.stories.tsx",
      stories: [
        story("field-button", "wide"),
        story("field-button", "default"),
      ] as [ReviewStory, ReviewStory],
    },
  ];
  const designed: ReviewItem = { ...button, versions };
  const planned: ReviewItem = { ...designed, id: "planned", isBuilt: false };
  const designProject = { ...project, items: [designed, planned] };
  const read = (address: string) => {
    const { pathname, search } = new URL(address, "http://127.0.0.1");
    return readAddress({ pathname, search }, designProject);
  };
  it("reads the area, the item and the step", () => {
    expect(read("/review/")).toMatchObject({
      area: "review",
      item: null,
      requested: null,
      step: null,
    });
    expect(read("/review/ui-button")).toMatchObject({
      area: "review",
      item: designed,
      step: null,
    });
    expect(read("/review/ui-button/nope").step).toBeNull();
    expect(read("/library/ui-button")).toMatchObject({
      area: "library",
      step: null,
      designs: [BUILT],
    });
  });
  it("compares every design while a decision is made", () => {
    expect(read("/review/ui-button/decisions").designs).toEqual([
      "orbit",
      "field",
    ]);
    expect(read("/review/ui-button/changes").designs).toEqual([BUILT]);
    expect(read("/review/planned/changes").designs).toEqual(["orbit", "field"]);
    expect(read("/library/planned").designs).toEqual(["orbit"]);
  });
  it("shows only the built version where the reviewer approves it", () => {
    expect(read("/review/ui-button/variations?design=field").designs).toEqual([
      BUILT,
    ]);
    expect(
      formatAddress(
        {
          area: "review",
          step: "checks",
          item: designed,
          designs: ["field"],
        },
        designProject,
      ),
    ).toBe("/review/ui-button/checks");
  });
  it("shows a variation on every device and theme, and names its story", () => {
    const bare = read("/review/ui-button/variations");
    expect(bare).toMatchObject({
      namesStory: false,
      devices: ["desktop", "tablet", "phone"],
      themes: ["light", "dark"],
    });
    const target = {
      area: "review",
      step: "variations",
      item: designed,
      stories: ["default"],
      devices: bare.devices,
      themes: ["dark"],
    } as const;
    const address = formatAddress(target, designProject);
    expect(address).toBe(
      "/review/ui-button/variations?story=default&theme=dark",
    );
    expect(read(address)).toMatchObject({
      namesStory: true,
      stories: ["default"],
      themes: ["dark"],
    });
  });
  it.each([
    "/review/ui-button/decisions?story=default&design=field",
    "/library/ui-button?design=orbit,field&screen=phone",
    "/library/ui-button?story=wide&design=_built,field",
    "/review/planned/changes?design=orbit",
  ])("writes back %s", (address) => {
    const view = read(address);
    expect(formatAddress({ ...view, item: view.item! }, designProject)).toBe(
      address,
    );
  });
  it("lists the stories of several versions once", () => {
    expect(storiesOf(versionsOf(designed)).map(({ id }) => id)).toEqual([
      "ui-button--default",
      "ui-button--outline",
      "field-button--wide",
    ]);
    expect(versionsOf(planned).map(({ design }) => design)).toEqual([
      "orbit",
      "field",
    ]);
  });
});

it("choose replaces, adds, and keeps the last value", () => {
  expect(choose(["a", "b"], "c", false)).toEqual(["c"]);
  expect(choose(["a"], "b", true)).toEqual(["a", "b"]);
  expect(choose(["a", "b"], "a", true)).toEqual(["b"]);
  expect(choose(["a"], "a", true)).toEqual(["a"]);
});

describe("arrange", () => {
  const layout = arrange({
    stories: button.stories,
    devices: ["phone", "desktop"],
    themes: ["dark", "light"],
  });
  it("makes every combination and labels what differs", () => {
    expect(layout.frames).toHaveLength(8);
    expect(layout.columns).toEqual([1, 2, 4, 8]);
    expect(labelOf(layout.frames[0]!, layout.varying)).toBe(
      "Desktop, Light, Default",
    );
    expect(labelOf(layout.frames[7]!, layout.varying)).toBe(
      "Phone, Dark, Outline",
    );
  });
  it("keeps the id of a frame when its story changes", () => {
    const ids = button.stories.map(
      (story) =>
        arrange({ stories: [story], devices: ["phone"], themes: ["light"] })
          .frames[0]!.id,
    );
    expect(new Set(ids).size).toBe(1);
  });
  it("picks the columns that show the frames largest", () => {
    const size = () => ({ width: 400, height: 100 });
    expect(bestColumns(layout, size, { width: 1000, height: 900 })).toBe(2);
    expect(bestColumns(layout, size, { width: 460, height: 2000 })).toBe(1);
  });
});

describe("unionOptions", () => {
  it.each([
    ['"sm" | "lg" | null | undefined', ["sm", "lg"]],
    ['"a | b" | "c\\"d"', ["a | b", 'c"d']],
    ["1 | 2", [1, 2]],
    ["false | true | undefined", [false, true]],
    ["ReactNode", null],
    ['"a" | string', null],
    ["undefined", null],
    ["", null],
  ])("reads %s", (text, options) => {
    expect(unionOptions(text)).toEqual(options);
  });
});

describe("listFields", () => {
  const docgen = {
    variant: {
      type: { name: "other", value: '"solid" | "ghost" | undefined' },
      table: { defaultValue: { summary: '"solid"' } },
      description: "Look of the button",
    },
    disabled: { type: { name: "boolean" } },
    size: { type: { name: "number" } },
    icon: { type: { name: "other", value: "ReactNode" } },
    asChild: { type: { name: "boolean" } },
    hidden: { type: { name: "string" } },
    tone: { type: { name: "string" } },
  };
  const fields = listFields({
    docgen,
    storyArgTypes: {
      hidden: { table: { disable: true } },
      tone: { options: ["warm", "cold"] },
    },
    initialArgs: { label: "Save", icon: { $$typeof: "x" }, size: 3 },
  });
  it("joins the types, the story's options and its args", () => {
    expect(fields).toEqual([
      {
        name: "variant",
        description: "Look of the button",
        kind: "select",
        options: ["solid", "ghost"],
        initial: "solid",
      },
      {
        name: "disabled",
        description: "",
        kind: "boolean",
        initial: undefined,
      },
      { name: "size", description: "", kind: "number", initial: 3 },
      {
        name: "tone",
        description: "",
        kind: "select",
        options: ["warm", "cold"],
        initial: undefined,
      },
      { name: "label", description: "", kind: "text", initial: "Save" },
    ]);
  });
  it("accepts missing data", () => {
    expect(
      listFields({
        docgen: undefined,
        storyArgTypes: null,
        initialArgs: undefined,
      }),
    ).toEqual([]);
  });
});

describe("readMessage", () => {
  const storybook = (type: string, ...args: unknown[]) =>
    JSON.stringify({ key: "storybook-channel", event: { type, args } });
  it("reads Storybook's messages", () => {
    expect(
      readMessage(
        storybook("storyPrepared", {
          id: "a--b",
          initialArgs: {},
          argTypes: {},
        }),
      ),
    ).toEqual({
      kind: "prepared",
      storyId: "a--b",
      initialArgs: {},
      argTypes: {},
    });
    expect(readMessage(storybook("storyRendered", "a--b"))).toEqual({
      kind: "rendered",
      storyId: "a--b",
    });
    const phase = (newPhase: string) =>
      readMessage(
        storybook("storyRenderPhaseChanged", { storyId: "a--b", newPhase }),
      );
    expect(phase("playing")).toEqual({ kind: "rendered", storyId: "a--b" });
    expect(phase("loading")).toBeNull();
    expect(readMessage(storybook("storyMissing", "a--b"))).toEqual({
      kind: "rendered",
      storyId: null,
    });
  });
  it("reads the frame script's messages", () => {
    const rect = { x: 1, y: 2, width: 3, height: 4 };
    const channel = "design-kit-review";
    expect(readMessage({ channel, type: "content", rect })).toEqual({
      kind: "content",
      rect,
    });
    expect(
      readMessage({ channel, type: "content", rect: { ...rect, x: "1" } }),
    ).toBeNull();
    expect(
      readMessage({ channel, type: "wheel", x: 1, y: 1, deltaX: 0, deltaY: 9 }),
    ).toMatchObject({ kind: "wheel", deltaY: 9, zoom: false, shift: false });
  });
  it.each([null, 4, "text", "{}", '{"key":"storybook-channel"}', {}, []])(
    "ignores %j",
    (data) => {
      expect(readMessage(data)).toBeNull();
    },
  );
  it("writes the text that Storybook expects", () => {
    expect(
      JSON.parse(
        storybookMessage({
          type: "resetStoryArgs",
          storyId: "a--b",
          argNames: ["x"],
        }),
      ),
    ).toEqual({
      key: "storybook-channel",
      event: {
        type: "resetStoryArgs",
        args: [{ storyId: "a--b", argNames: ["x"] }],
        from: "design-kit-review",
      },
    });
  });
});
