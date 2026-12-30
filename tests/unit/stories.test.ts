import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { format } from "prettier";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PATHS } from "../../src/core/config";
import {
  readComponentsConfig,
  resolveProjectPaths,
} from "../../src/core/paths";
import {
  createProjectImports,
  findImportedFile,
  hasSyntaxErrors,
  isFallbackStory,
  moduleExports,
  moduleSpecifiers,
  openStories,
  renderFallbackStory,
  setStoryStatus,
  syntaxErrors,
} from "../../src/core/stories";
import {
  LUCIDE_REACT_VERSION,
  storyRegistryUrl,
} from "../../src/core/upstream";
import {
  fetchRegistryStory,
  loadRegistryStory,
  missingStoryDeps,
  missingStoryPackages,
  storyComponentImports,
  transformRegistryStory,
} from "../../src/plugins/shadcn/story-registry";
import { readMetaTags } from "../../src/vitest/story-meta";

const REGISTRY_STORY = `import { Loader2 } from "lucide-react";
import preview from "@/.storybook/preview";
import { expect } from "storybook/test";

import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";

/**
 * Use a button for actions.
 */
const meta = preview.meta({
  id: "ui-radix-button",
  title: "ui/Button",
  component: Button,
  tags: ["autodocs"], // keep this comment
});

export default meta;

export const Default = meta.story();

export const Hidden = meta.story({
  tags: ["!dev", "!autodocs", "!manifest"],
  render: () => <Separator />,
});
`;

const respond = (body: unknown, status = 200) =>
  vi.fn<typeof fetch>(
    async () =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), {
        status,
      }),
  );

const tagsOf = (story: string) => [...readMetaTags(story, "x.stories.tsx")];

describe("loadRegistryStory", () => {
  it("downloads the file for the component from the pinned commit", async () => {
    const fetchImpl = respond({
      dependencies: ["lucide-react"],
      registryDependencies: ["button"],
      files: [
        { target: "@ui/other.stories.tsx", content: "wrong" },
        { target: "@ui/button.stories.tsx", content: "story" },
      ],
    });
    const story = {
      content: "story",
      dependencies: ["lucide-react"],
      devDependencies: [],
      registryDependencies: ["button"],
      sourceUrl: storyRegistryUrl("button"),
    };
    expect(await loadRegistryStory("button", fetchImpl)).toEqual({
      status: "found",
      story,
    });
    expect(await fetchRegistryStory("button", fetchImpl)).toEqual(story);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(storyRegistryUrl("button"));
    expect(storyRegistryUrl("button")).toContain(
      "6f021b67e3dcaa90290bbf5cc510c7d2d4d8f573",
    );
  });

  it("separates a missing story from a failed download", async () => {
    expect(await loadRegistryStory("button", respond("", 404))).toEqual({
      status: "missing",
    });
    for (const [fetchImpl, reason] of [
      [respond("", 500), "HTTP 500"],
      [respond("not json"), "did not load"],
      [respond({ files: [] }), "no file with the target"],
      [respond("null"), "no file with the target"],
      [
        vi.fn<typeof fetch>(() => Promise.reject(new Error("offline"))),
        "offline",
      ],
    ] as const) {
      const result = await loadRegistryStory("button", fetchImpl);
      expect(result).toMatchObject({
        status: "failed",
        reason: expect.stringContaining(reason),
      });
      expect(await fetchRegistryStory("button", fetchImpl)).toBeNull();
    }
  });
});

describe("story dependencies", () => {
  it("lists the base components that a story imports", () => {
    const story = `
      import { A } from "@/components/ui/radio-group";
      import { B } from "~/components/ui/slider";
      import { C } from "./switch";
      import { D } from "@/components/ui/slider";
      import { E } from "@/components/chart-demo";
      import "react";
    `;
    expect(storyComponentImports(story)).toEqual([
      "radio-group",
      "slider",
      "switch",
    ]);
    expect(missingStoryDeps(story, ["slider", "button"])).toEqual([
      "radio-group",
      "switch",
    ]);
  });

  it("pins lucide-react and skips what the project has", () => {
    const story = {
      content: `${REGISTRY_STORY}import { format } from "date-fns/format";\nimport { x } from "~/lib/x";\nimport "node:path";\n`,
      dependencies: ["lucide-react", "recharts@^3.2.0", "sonner"],
      devDependencies: ["@faker-js/faker"],
    };
    expect(
      missingStoryPackages(story, { devDependencies: { sonner: "1.0.0" } }),
    ).toEqual([
      "@faker-js/faker",
      "date-fns",
      `lucide-react@${LUCIDE_REACT_VERSION}`,
      "recharts@^3.2.0",
    ]);
    expect(
      missingStoryPackages(
        { content: REGISTRY_STORY, dependencies: [], devDependencies: [] },
        { dependencies: { "lucide-react": "0.1.0" } },
      ),
    ).toEqual([]);
  });

  it("finds lucide-react from the import alone", () => {
    expect(
      missingStoryPackages(
        { content: REGISTRY_STORY, dependencies: [], devDependencies: [] },
        {},
      ),
    ).toEqual([`lucide-react@${LUCIDE_REACT_VERSION}`]);
  });

  it("ignores registry values that are not package names", () => {
    expect(
      missingStoryPackages(
        {
          content: "",
          dependencies: [
            "--registry=https://evil.example",
            "-g",
            "file:../x",
            "https://evil.example/x.tgz",
            "a b",
            "x@https://evil.example/x.tgz",
          ],
          devDependencies: [],
        },
        {},
      ),
    ).toEqual([]);
  });
});

describe("transformRegistryStory", () => {
  const transform = (content: string) =>
    transformRegistryStory(content, {
      sourceUrl: "https://example.com/button-story.json",
      resolveComponent: (name) =>
        name === "separator" ? `~/components/ui/${name}` : `./${name}`,
    });

  it("edits the imports and the tags, and leaves the rest alone", () => {
    expect(transform(REGISTRY_STORY)).toBe(
      `// Source: https://example.com/button-story.json (MIT)\n${REGISTRY_STORY}`
        .replace("@/.storybook/preview", "#.storybook/preview")
        .replace("@/components/ui/button", "./button")
        .replace("@/components/ui/separator", "~/components/ui/separator")
        .replace('tags: ["autodocs"]', 'tags: ["autodocs", "proposed"]'),
    );
  });

  it("rewrites the preview path that shadcn writes", () => {
    expect(
      transform(REGISTRY_STORY.replace("@/.storybook", "~/.storybook")),
    ).toContain('import preview from "#.storybook/preview";');
  });

  it.each([
    ['tags: ["proposed"]', ["proposed"]],
    ['tags: ["autodocs", "proposed"]', ["autodocs", "proposed"]],
    ['tags: ["autodocs", "agreed"]', ["autodocs", "proposed"]],
    [
      'tags: ["open", "autodocs", "agreed", "x"]',
      ["proposed", "autodocs", "x"],
    ],
    ["tags: []", ["proposed"]],
    ['tags: [\n    "autodocs",\n  ]', ["autodocs", "proposed"]],
    ['tags: ["autodocs"] as const', ["autodocs", "proposed"]],
    ['parameters: { tags: ["agreed"] }', ["proposed"]],
    ["", ["proposed"]],
  ])("sets the status of %j", (tags, expected) => {
    const story = `const meta = preview.meta({ ${tags} });\nexport default meta;\n`;
    const result = setStoryStatus(story, "proposed");
    expect(tagsOf(result)).toEqual(expected);
    expect(hasSyntaxErrors(result, "x.stories.tsx")).toBe(false);
  });

  it.each([
    'const meta = { tags: ["autodocs"] } satisfies Meta<typeof Button>;\nexport default meta;',
    'const meta: Meta = { tags: ["autodocs"] };\nexport { meta as default };',
    'export default { tags: ["autodocs"] };',
    'const tags = ["autodocs"];\nexport default preview.meta({ tags });',
    'const base = ["autodocs"];\nexport default preview.meta({ tags: [...base] });',
  ])("supports the meta form %j", (story) => {
    expect(tagsOf(setStoryStatus(story, "proposed"))).toEqual([
      "autodocs",
      "proposed",
    ]);
  });

  it("rejects tags that it cannot read", () => {
    expect(() =>
      setStoryStatus("export default { tags: getTags() };", "proposed"),
    ).toThrow("not an array literal");
    expect(() => setStoryStatus("export const a = 1;", "proposed")).toThrow(
      "no story meta",
    );
  });

  it.each([
    // The constant is only for the tags, also through another constant.
    'const status = "agreed";\nexport default { tags: ["x", status] };',
    'const status = "agreed";\nconst tags = [status];\nconst meta = { tags };\nexport default meta;\nexport const A = { tags: ["y"] };',
    'const base = ["agreed"];\nconst meta = preview.meta({ tags: [...base] });\nexport default meta;',
  ])("changes a constant that only the tags use: %j", (story) => {
    expect(setStoryStatus(story, "proposed")).toBe(
      story.replace('"agreed"', '"proposed"'),
    );
  });

  it.each([
    [
      "a label",
      'const S = "agreed";\nexport default { tags: [S], args: { label: S } };',
    ],
    [
      "a story",
      'const S = "agreed";\nexport default { tags: [S] };\nexport const A = { args: { S } };',
    ],
    [
      "a constant with another use",
      'const S = "agreed";\nconst text = `It is ${S}`;\nexport default { tags: [S], title: text };',
    ],
    [
      "the tags of a story",
      'const tags = ["agreed"];\nexport default { tags };\nexport const A = { tags: [...tags, "x"] };',
    ],
    ["an export", 'export const S = "agreed";\nexport default { tags: [S] };'],
    [
      "an export list",
      'const S = "agreed";\nexport default { tags: [S] };\nexport { S };',
    ],
    [
      "a new tag in a shared list",
      'const list = ["x"];\nexport default { tags: list, args: { list } };',
    ],
  ])("changes no constant that is also for %s", (_, story) => {
    expect(() => setStoryStatus(story, "proposed")).toThrow(
      "for more than the tags",
    );
  });

  it.each([
    'const meta = { tags: ["agreed"] };\nexport default meta;\nexport const A = { args: { label: meta.tags[0] } };',
    'const meta = preview.meta({ tags: ["agreed"] });\nexport default meta;\nexport const A = meta.story({ args: { label: meta.input["tags"] } });',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nconst { tags: list } = meta as Meta;\nexport const A = { args: { list } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nconst alias = meta;\nexport const A = { args: { label: alias.tags[0] } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nconst label = (meta) => meta.tags[0];\nexport const A = { args: { label: label(meta) } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nconst label = (one) => one.tags[0];\nexport const A = { args: { label: label(meta as Meta) } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nconst last = () => first.tags;\nconst first = meta;\nexport const A = { render: (args) => last() };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nlet alias;\nalias = meta;\nexport const A = { args: { label: alias.tags[0] } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nconst all = { meta };\nexport const A = { args: { label: all.meta.tags[0] } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nconst [first] = [meta];\nexport const A = { args: { label: first.tags[0] } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nconst copy = { ...meta };\nexport const A = { args: { label: copy.tags[0] } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nfunction label(alias = meta) { return alias.tags[0]; }\nexport const A = { args: { label: label() } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nexport const A = { args: { tags: meta.tags } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nif (true) { var late = meta; }\nexport const A = { args: { label: late.tags[0] } };',
    // A `var` with the name of a parameter is the parameter.
    'const meta = { tags: ["agreed"] };\nexport default meta;\nfunction label(alias) { var alias = meta; return alias.tags[0]; }\nexport const A = { args: { label: label() } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nfunction label(alias = meta) { var alias; return alias.tags[0]; }\nexport const A = { args: { label: label() } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nfunction label() { var alias = null; var alias = meta; return alias.tags[0]; }\nexport const A = { args: { label: label() } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nfunction label() { try { run(); } catch (alias) { var alias = meta; return alias.tags[0]; } }\nexport const A = { args: { label: label() } };',
    // The default of a parameter cannot see what the body declares.
    'const meta = { tags: ["agreed"] };\nexport default meta;\nfunction label(value = meta.tags[0]) { var meta = { tags: [] }; return value; }\nexport const A = { args: { label: label() } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nconst label = (get = () => meta.tags[0]) => { var { meta } = other; return get(); };\nexport const A = { args: { label: label() } };',
  ])("changes no tag that the story shows: %j", (story) => {
    expect(() => setStoryStatus(story, "proposed")).toThrow(
      "reads the tags of its meta",
    );
    // Nothing changes here, so nothing can go wrong.
    expect(setStoryStatus(story, "agreed")).toBe(story);
  });

  it.each([
    // Another object can have tags too, and a story can add one to its own.
    'const meta = { tags: ["agreed"] };\nexport default meta;\nexport const A = { render: (args) => args.tags.join() };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nexport const A = { tags: [...meta.tags, "x"] };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nexport const A = { render: (meta) => meta.tags.join() };',
    'const meta = { tags: ["agreed"], component: Card };\nexport default meta;\nexport const A = { args: { name: nameOf(meta.component) } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nexport const A = { render: ({ meta }) => meta.tags.join() };',
    // Two functions can use one name for different things.
    'const meta = { tags: ["agreed"] };\nexport default meta;\nconst title = () => { const alias = meta; return alias.title; };\nconst list = (post) => { const alias = post; return alias.tags.join(); };\nexport const A = { render: (args) => title() + list(args) };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nconst title = () => { const alias = meta; return alias.title; };\nexport const A = { render: () => { const alias = usePost(); return alias.tags; } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nconst alias = meta;\nexport const A = { render: () => posts.map((alias) => alias.tags) };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nexport const A = { render: () => { for (const meta of posts) show(meta); try { run(); } catch (meta) { show(meta); } } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nexport const A = { render: function meta() { return label(meta); } };',
    // A render function can have defaults and variables of its own.
    'const meta = { tags: ["agreed"] };\nexport default meta;\nexport const A = { render: ({ size = "sm", ...args } = {}) => { var meta = usePost(); const tags = meta.tags; return show(size, args, tags); } };',
    'const meta = { tags: ["agreed"] };\nexport default meta;\nexport const A = { render: function (args, alias = args.post) { var alias = args.other; return alias.tags.join(); } };',
  ])("changes the tag when the story shows other tags: %j", (story) => {
    expect(setStoryStatus(story, "proposed")).toBe(
      story.replace('"agreed"', '"proposed"'),
    );
  });

  it("flips only the meta tag, and not a negated or story tag", () => {
    const story = `export default preview.meta({ tags: ["autodocs", "proposed"] });
export const A = meta.story({ tags: ["!proposed"], args: { label: "proposed" } });
`;
    expect(setStoryStatus(story, "agreed")).toBe(
      story.replace('"autodocs", "proposed"', '"autodocs", "agreed"'),
    );
  });
});

describe("openStories", () => {
  it("finds exported stories with the open tag", () => {
    const story = `
      const meta = preview.meta({ tags: ["proposed"] });
      export default meta;
      const base = meta.story({ tags: ["open"] });
      export const Plain = meta.story();
      export const Direct = meta.story({ tags: ["!proposed", "open"] });
      export const Object = { tags: ["open"] } satisfies Story;
      export const Extended = base.extend({ args: {} });
      export const Closed = base.extend({ tags: ["!open"] });
      export const Args = meta.story({ args: { tags: ["open"] } });
      export const Computed = meta.story({ tags: getTags() });
      const hidden = meta.story({ tags: ["open"] });
      export { hidden as Renamed };
    `;
    expect(openStories(story)).toEqual([
      { name: "Direct", readable: true },
      { name: "Object", readable: true },
      { name: "Extended", readable: true },
      { name: "Computed", readable: false },
      { name: "Renamed", readable: true },
    ]);
  });

  it("reads the type assertions that only a .ts file can have", () => {
    const story =
      'const meta = preview.meta({ tags: ["proposed"] });\nexport default meta;\nexport const A = <Story>{ tags: ["open"] };\n';
    expect(openStories(story, "x.stories.ts")).toEqual([
      { name: "A", readable: true },
    ]);
  });
});

describe("renderFallbackStory", () => {
  it("uses the export that matches the file name in PascalCase", () => {
    const story = renderFallbackStory(
      "src/components/ui-draft/date-range-picker.tsx",
      "export function Other() {}\nfunction DateRangePicker() {}\nexport { DateRangePicker };\n",
    );
    expect(story)
      .toBe(`// @design-kit-fallback-story Replace this fallback story with real component states, then delete this comment.
import preview from "#.storybook/preview";

import { DateRangePicker } from "./date-range-picker";

const meta = preview.meta({
  title: "ui/DateRangePicker",
  component: DateRangePicker,
  tags: ["autodocs", "proposed"],
});

export default meta;

export const Default = meta.story();
`);
    expect(hasSyntaxErrors(story!, "x.stories.tsx")).toBe(false);
  });

  it.each([
    [
      "export interface Props {}\nexport type Size = 1;\nexport const sizes = 1;\nexport const Picker = () => null;\nexport class Last {}",
      "Picker",
    ],
    [
      "type Root = 1;\nfunction Field() {}\nexport { type Root, Field };",
      "Field",
    ],
    ["interface Props {}\nfunction A() {}\nexport { Props, A };", "A"],
    ['export { default as Field } from "./field";', "Field"],
    ["export const Root = Primitive.Root;", "Root"],
    ["export const Root = forwardRef(() => null);", "Root"],
    ["export function Named() {}\nexport default function Other() {}", "Named"],
    [
      "export const Sizes = ['a'];\nexport const MAX_ITEMS = 2 * 3;\nexport const PickerContext = createContext(null);\nenum Kind {}\nexport { Kind };\nexport const Last = () => null;",
      "Last",
    ],
  ])("picks the named component from %j", (source, expected) => {
    expect(renderFallbackStory("date-picker.tsx", source)).toContain(
      `import { ${expected} } from "./date-picker";`,
    );
  });

  it.each([
    ["export default function Calendar() {}", "Calendar"],
    ["export default class Calendar {}", "Calendar"],
    ["const Calendar = () => null;\nexport default Calendar;", "Calendar"],
    ["function Calendar() {}\nexport { Calendar as default };", "Calendar"],
    ["export default () => <button />;", "DatePicker"],
    ["export default function () {}", "DatePicker"],
    ["export default memo(Calendar);", "DatePicker"],
    ['export { default } from "./calendar";', "DatePicker"],
    // `Default` is the name of the story in the template.
    ["export default function Default() {}", "DatePicker"],
    ["export const sizes = [1];\nexport default () => null;", "DatePicker"],
  ])("imports the default export of %j", (source, expected) => {
    const story = renderFallbackStory("date-picker.tsx", source)!;
    expect(story).toContain(`import ${expected} from "./date-picker";`);
    expect(story).toContain(`title: "ui/${expected}"`);
    expect(story).toContain(`component: ${expected},`);
    expect(hasSyntaxErrors(story, "x.stories.tsx")).toBe(false);
  });

  it("gives a default import a valid name when the file name has none", () => {
    expect(
      renderFallbackStory("2fa.tsx", "export default () => null;"),
    ).toContain('import Component2fa from "./2fa";');
  });

  it.each([
    "",
    "function Hidden() {}",
    "export const lower = 1;",
    "export interface Props {}\nexport type Size = 1;",
    "export default interface Props {}",
    "interface Props {}\nexport default Props;",
    "export default { a: 1 };",
    "export const Sizes = ['a'] as const;",
    'export * from "./missing";',
    'export * from "some-package";',
  ])("returns null for %j, which exports no component", (source) => {
    expect(renderFallbackStory("date-picker.tsx", source)).toBeNull();
  });

  it("follows export * to a file beside the component", () => {
    const folder = mkdtempSync(join(tmpdir(), "design-kit-stars-"));
    try {
      writeFileSync(
        join(folder, "impl.tsx"),
        'export * from "./picker";\nexport function Picker() {}\n',
      );
      const source = 'export * from "./impl";\n';
      const file = join(folder, "picker.tsx");
      writeFileSync(file, source);
      expect(renderFallbackStory(file, source)).toContain(
        'import { Picker } from "./picker";',
      );
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe.each([
  ["named", "export function StatCard() {}"],
  ["default", "export default function StatCard() {}"],
])("isFallbackStory with a %s import", (_kind, source) => {
  const fallback = renderFallbackStory(
    "src/components/ui-draft/stat-card.tsx",
    source,
  )!;
  /** What Design-Kit 0.1.0 wrote. */
  const withoutComment = fallback.replace(/^\/\/.*\n/, "");

  it("finds the comment of the template", () => {
    expect(isFallbackStory(fallback)).toBe(true);
    expect(isFallbackStory(fallback.replaceAll("\n", "\r\n"))).toBe(true);
    // Real stories do not count until someone deletes the comment.
    expect(
      isFallbackStory(
        `${fallback}export const Wide = meta.story({ args: { wide: true } });\n`,
      ),
    ).toBe(true);
    expect(
      isFallbackStory(
        `/*\n * Replace this fallback story with real component states.\n */\n${withoutComment}`,
      ),
    ).toBe(true);
  });

  it("finds an unedited story from before the comment existed", async () => {
    expect(withoutComment).not.toContain("design-kit-fallback-story");
    expect(isFallbackStory(withoutComment)).toBe(true);
    for (const options of [
      { singleQuote: true, semi: false, trailingComma: "none" },
      { useTabs: true, printWidth: 40 },
      { bracketSpacing: false, endOfLine: "crlf" },
    ] as const) {
      const formatted = await format(withoutComment, {
        parser: "typescript",
        ...options,
      });
      expect(formatted).not.toBe(withoutComment);
      expect(isFallbackStory(formatted)).toBe(true);
    }
  });

  it.each<[string, (story: string) => string]>([
    [
      "arguments",
      (story) =>
        story.replace("meta.story()", 'meta.story({ args: { label: "A" } })'),
    ],
    [
      "a second story",
      (story) => `${story}export const Empty = meta.story({ args: {} });\n`,
    ],
    ["another title", (story) => story.replace("ui/StatCard", "ui/Stat card")],
    [
      "a space in the title",
      (story) => story.replace("ui/StatCard", "ui/Stat Card"),
    ],
    [
      "a semicolon in the title",
      (story) => story.replace("ui/StatCard", "ui/StatCard;"),
    ],
    [
      "a title in single quotes with a space",
      (story) => story.replace('"ui/StatCard"', "'ui/Stat Card'"),
    ],
    [
      "meta arguments",
      (story) => story.replace("  tags:", '  args: { label: "A" },\n  tags:'),
    ],
    [
      "a comment about its only state",
      (story) =>
        story.replace(
          "export const Default",
          "/** The card takes no props. */\nexport const Default",
        ),
    ],
    ["no title", (story) => story.replace(/ {2}title: .*\n/, "")],
  ])("accepts a short story with %s", (_, change) => {
    const story = change(withoutComment);
    expect(story).not.toBe(withoutComment);
    expect(isFallbackStory(story)).toBe(false);
  });

  it("accepts registry stories and the marker inside a string", () => {
    expect(isFallbackStory(REGISTRY_STORY)).toBe(false);
    expect(
      isFallbackStory(
        `${REGISTRY_STORY}export const A = meta.story({ args: { label: "@design-kit-fallback-story" } });\n`,
      ),
    ).toBe(false);
    expect(isFallbackStory("")).toBe(false);
  });
});

describe("moduleExports", () => {
  it("lists exported values and the targets of export *", () => {
    expect(
      moduleExports(
        `export const a = 1, b = 2;
const c = 3;
export { c as renamed };
export { d } from "./d";
export * as e from "./e";
export * from "./f";
export type * from "./types";
export type { G } from "./g";
export interface H {}
// export const commented = 1;
const local = 1;
`,
        "contrast.ts",
      ),
    ).toEqual({ names: ["a", "b", "renamed", "d", "e"], stars: ["./f"] });
  });

  it("lists the names that a destructured export binds", () => {
    expect(
      moduleExports(
        `export const { a, b: renamed, c: { d }, e = 1, ...rest } = source;
export const [f, , [g], ...others] = list;
const { h } = source;
export { h };
`,
        "contrast.ts",
      ).names,
    ).toEqual(["a", "renamed", "d", "e", "rest", "f", "g", "others", "h"]);
  });

  it("leaves out types that a type-only import brings in", () => {
    expect(
      moduleExports(
        `import type { A } from "./types";
import type B from "./types";
import type * as C from "./types";
import { type D, value, type E as F } from "./types";
export { A, B, C, D, F, value };
`,
        "contrast.ts",
      ).names,
    ).toEqual(["value"]);
  });
});

describe("source files", () => {
  it("finds every literal module specifier", () => {
    const source = `
      import a from "static";
      import type { B } from "type-only";
      import "side-effect";
      export * from "re-export";
      export { c } from 're-export-named';
      const d = import("dynamic");
      const e = import(computed);
      const f = import(\`./\${name}\`);
      type G = import("import-type").G;
      vi.mock("mocked", () => ({}));
      const text = 'from "not-an-import"';
      // import "comment";
    `;
    const found = moduleSpecifiers(source, "file.tsx");
    expect(found.map(({ text }) => text)).toEqual([
      "static",
      "type-only",
      "side-effect",
      "re-export",
      "re-export-named",
      "dynamic",
      "import-type",
      "mocked",
    ]);
    for (const { text, start, end } of found) {
      expect(source.slice(start, end)).toBe(text);
    }
  });

  it("reports syntax errors and ignores types and missing modules", () => {
    expect(
      syntaxErrors(
        'import { X } from "nope";\nconst a: X = <b>1</b>;',
        "a.tsx",
      ),
    ).toEqual([]);
    expect(hasSyntaxErrors("const a = <T,>(x: T) => x;", "a.ts")).toBe(false);
    expect(syntaxErrors("ok;\nconst = ;", "a.tsx")[0]).toMatch(/^line 2: /);
    expect(hasSyntaxErrors("<div>", "a.tsx")).toBe(true);
  });
});

describe("createProjectImports", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "design-kit-stories-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const write = (path: string, content: unknown) => {
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      typeof content === "string" ? content : JSON.stringify(content),
    );
  };
  const load = (aliases: Record<string, string>, withTsconfig = true) => {
    write("components.json", { tailwind: { css: "src/app.css" }, aliases });
    if (withTsconfig) {
      write("tsconfig.json", {
        compilerOptions: { paths: { "~/*": ["./src/*"] } },
      });
    }
    const result = readComponentsConfig(dir);
    if (!result.ok) throw new Error(result.message);
    return createProjectImports(
      resolveProjectPaths(dir, {
        paths: { ...DEFAULT_PATHS, ui: "src/ui", theme: "src/app.css" },
      }),
      result.config,
    );
  };

  it("resolves aliases and relative paths", () => {
    const imports = load({ ui: "~/ui", hooks: "~/hooks" });
    const draft = join(dir, "src", "components", "ui-draft");
    expect(imports.resolve("~/ui/button", draft)).toBe(
      join(dir, "src", "ui", "button"),
    );
    expect(imports.resolve("./card", draft)).toBe(join(draft, "card"));
    expect(imports.resolve("react", draft)).toBeNull();
    expect(imports.specifier("ui", "button", draft)).toBe("~/ui/button");
    expect(imports.specifier("hooks", "use-x", draft)).toBe("~/hooks/use-x");
  });

  it("uses components.json when tsconfig.json has no paths", () => {
    const imports = load({ ui: "@/ui", components: "@/components" }, false);
    expect(imports.resolve("@/ui/button", dir)).toBe(
      join(dir, "src", "ui", "button"),
    );
    expect(imports.resolve("@/components/ui-draft/card", dir)).toBe(
      join(dir, "src", "components", "ui-draft", "card"),
    );
  });

  it("writes a relative path when the alias is missing or points elsewhere", () => {
    const imports = load({ ui: "~/other/ui" });
    const draft = join(dir, "src", "components", "ui-draft");
    expect(imports.specifier("ui", "button", draft)).toBe("../../ui/button");
    expect(imports.specifier("hooks", "use-x", draft)).toBe(
      "../../hooks/use-x",
    );
  });

  it("finds a .tsx file behind a .js import", () => {
    write("src/ui/button.tsx", "");
    write("src/ui/index.ts", "");
    expect(findImportedFile(join(dir, "src", "ui", "button.js"))).toBe(
      join(dir, "src", "ui", "button.tsx"),
    );
    expect(findImportedFile(join(dir, "src", "ui"))).toBe(
      join(dir, "src", "ui", "index.ts"),
    );
    expect(findImportedFile(join(dir, "src", "ui", "card"))).toBeNull();
  });
});
