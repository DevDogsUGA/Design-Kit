import { fileURLToPath } from "node:url";
import { build } from "vite";
import { describe, expect, it } from "vitest";
import {
  BUNDLE_LIMITS,
  type BundleItem,
  cleanName,
  cleanText,
  designRefusalOf,
  isRepositoryPath,
  readBundle,
  refusalOf,
  type ReviewBundle,
} from "../../src/bundle/bundle-file";
import { listFields } from "../../src/review/props";

const HASH = "a".repeat(64);

const button: BundleItem = {
  story: "apps/web/src/components/ui/button.stories.tsx",
  id: "ui-button",
  name: "Button",
  group: "UI components",
  kind: "component",
  status: "proposed",
  stories: [{ id: "ui-button--outline", slug: "outline", name: "Outline" }],
  uses: [],
  files: { "apps/web/src/components/ui/button.tsx": HASH },
  props: {
    size: {
      description: "The height.\nIn steps.",
      type: { name: "enum", value: ["sm", "lg", 2, true] },
      table: { defaultValue: { summary: '"sm"' } },
    },
    label: { type: { name: "string" } },
  },
};
const page: BundleItem = {
  story: "apps/web/src/intro.mdx",
  id: "intro--docs",
  name: "Intro",
  group: "Other",
  kind: "docs",
  status: null,
  stories: [{ id: "intro--docs", slug: "docs", name: "Docs" }],
  uses: [button.story],
  files: {},
};

const bundle = (): ReviewBundle => ({
  designKitBundle: 1,
  kitVersion: "0.6.0",
  head: "b".repeat(40),
  base: null,
  app: { name: "web", path: "apps/web" },
  colorSchemes: ["light", "dark"],
  devices: {
    desktop: { width: 1280, height: 800 },
    tablet: { width: 768, height: 1024 },
    phone: { width: 390, height: 844 },
  },
  design: {
    schemaVersion: 1,
    designs: [{ id: "field-notes", name: "Field notes" }],
    items: [],
    decisions: [],
  },
  items: [button, page],
  storyTests: [
    {
      story: "ui-button--outline",
      result: "failed",
      errors: ["Expected 1\nReceived 2"],
    },
  ],
  problems: ["Storybook has no prop types for Intro."],
  storybook: { files: 94, bytes: 10_000_000 },
  digests: {
    file: "d".repeat(64),
    storybook: "e".repeat(64),
    images: "f".repeat(64),
  },
});

const read = (value: unknown) => readBundle(JSON.stringify(value));
const errorOf = (value: unknown) => {
  const reading = read(value);
  return reading.kind === "invalid" ? reading.error : reading.kind;
};
const withItem = (change: object) => ({
  ...bundle(),
  items: [{ ...button, ...change }],
  storyTests: null,
});
const withProp = (prop: unknown) => withItem({ props: { size: prop } });

describe("readBundle", () => {
  it("reads every field of a complete file", () => {
    expect(read(bundle())).toEqual({ kind: "read", bundle: bundle() });
  });

  it("reads a file with nothing in its optional fields", () => {
    const empty = {
      ...bundle(),
      ...{ head: null, design: null, items: [], storyTests: null },
      ...{ problems: [], app: { name: "web", path: "" } },
    };
    expect(read(empty)).toEqual({ kind: "read", bundle: empty });
    expect(read(withItem({ props: null })).kind).toBe("read");
  });

  it("keeps the props in the form that the studio's fields read", () => {
    const reading = read(bundle());
    const [item] = reading.kind === "read" ? reading.bundle.items : [];
    expect(
      listFields({
        docgen: item?.kind === "component" ? item.props : null,
        storyArgTypes: {},
        initialArgs: {},
      }),
    ).toEqual([
      {
        name: "size",
        description: "The height.\nIn steps.",
        kind: "select",
        options: ["sm", "lg", 2, true],
        initial: "sm",
      },
      { name: "label", description: "", kind: "text", initial: undefined },
    ]);
  });

  it("says that a newer version needs a newer Design-Kit, whatever it holds", () => {
    expect(read({ designKitBundle: 2, items: "other" })).toEqual({
      kind: "newer",
      version: 2,
      error: expect.stringContaining("Update Design-Kit"),
    });
  });

  it.each([
    ["no JSON", "{", "not valid JSON"],
    ["a list", "[]", "did not write it"],
    ["null", "null", "did not write it"],
    ["another file", '{"schemaVersion":1}', "did not write it"],
    ["version 0", '{"designKitBundle":0}', "not a known version"],
    ["version 1.5", '{"designKitBundle":1.5}', "not a known version"],
    ["a version as text", '{"designKitBundle":"2"}', "not a known version"],
    ["an endless version", '{"designKitBundle":1e999}', "not a known version"],
    [
      "too much text",
      " ".repeat(BUNDLE_LIMITS.characters + 1),
      "more than 20,000,000 characters",
    ],
  ])("refuses %s", (_, text, reason) => {
    const reading = readBundle(text);
    expect(reading.kind).toBe("invalid");
    expect(reading).toHaveProperty("error", expect.stringContaining(reason));
  });

  it("refuses a file that lacks any field", () => {
    const whole: Record<string, unknown> = { ...bundle() };
    for (const key of Object.keys(whole).slice(1)) {
      const { [key]: _, ...rest } = whole;
      expect(errorOf(rest)).toContain(`has no "${key}"`);
    }
  });

  it("refuses a key that it does not know, on every level", () => {
    const extra = { approved: true };
    const { app, devices, storybook } = bundle();
    for (const value of [
      { ...bundle(), ...extra },
      { ...bundle(), app: { ...app, ...extra } },
      { ...bundle(), devices: { ...devices, ...extra } },
      {
        ...bundle(),
        devices: { ...devices, phone: { ...devices.phone, ...extra } },
      },
      { ...bundle(), storybook: { ...storybook, ...extra } },
      { ...bundle(), storyTests: [{ ...bundle().storyTests?.[0], ...extra }] },
      withItem(extra),
      withItem({ stories: [{ ...button.stories[0], ...extra }] }),
      withProp(extra),
      withProp({ type: { name: "string", ...extra } }),
      withProp({ table: { ...extra, defaultValue: { summary: "" } } }),
      { ...bundle(), items: [{ ...page, uses: [], props: null }] },
    ])
      expect(errorOf(value)).toMatch(/has the unknown key "(approved|props)"/);
    expect(
      errorOf({ ...bundle(), design: { ...bundle().design, ...extra } }),
    ).toContain("approved is not a known key");
  });

  it("refuses a key that would change an object's prototype", () => {
    const text = JSON.stringify(bundle());
    expect(
      readBundle(text.replace("{", '{"__proto__":{"head":"x"},')),
    ).toHaveProperty("error", expect.stringContaining("__proto__"));
    const reading = readBundle(
      text.replace('"props":{', '"props":{"__proto__":{"description":"x"},'),
    );
    const [item] = reading.kind === "read" ? reading.bundle.items : [];
    const props = item?.kind === "component" ? item.props : null;
    expect(Object.getPrototypeOf(props)).toBe(Object.prototype);
  });

  it.each([
    "/etc/passwd",
    "../secret.ts",
    "src/../../secret.ts",
    "./src/button.tsx",
    "src//button.tsx",
    "src/button.tsx/",
    "src\\button.tsx",
    "C:/button.tsx",
    "",
    "src/\u0000button.tsx",
    "src/\u202exst.nottub",
    `src/${"a".repeat(1000)}.tsx`,
  ])("refuses the path %j in every place", (path) => {
    expect(isRepositoryPath(path)).toBe(false);
    expect(errorOf(withItem({ story: path }))).toContain("not a path");
    expect(errorOf(withItem({ files: { [path]: HASH } }))).toContain(
      "not a path",
    );
    expect(errorOf(withItem({ uses: [path] }))).toContain("not a path");
    if (path !== "")
      expect(errorOf({ ...bundle(), app: { name: "web", path } })).toContain(
        "not a path",
      );
  });

  it.each([
    "src/button.tsx",
    "src/routes/[id]/(group)/page.stories.tsx",
    "src/a b/@x/..hidden/é.tsx",
  ])("takes the path %j", (path) => {
    expect(isRepositoryPath(path)).toBe(true);
    expect(read(withItem({ story: path })).kind).toBe("read");
  });

  it.each<[string, object, string]>([
    ["a short commit", { head: "abc1234" }, "head"],
    ["a branch as the base", { base: "main" }, "base"],
    ["a version with a tag", { kitVersion: "0.6.0<b>" }, "kitVersion"],
    ["no color scheme", { colorSchemes: [] }, "colorSchemes"],
    ["a color scheme twice", { colorSchemes: ["dark", "dark"] }, "once"],
    ["another color scheme", { colorSchemes: ["sepia"] }, "colorSchemes[0]"],
    ["an item list as an object", { items: {} }, "items must be a list"],
    ["the same item twice", { items: [page, page] }, "story file twice"],
    [
      "a story in two items",
      { items: [button, { ...button, story: "b.tsx" }] },
      "a story twice",
    ],
    ["an unknown item in uses", { items: [page] }, "not in the bundle"],
    [
      "a test of an unknown story",
      { storyTests: [{ story: "x--y", result: "passed", errors: [] }] },
      "not in the bundle",
    ],
    [
      "two results of a story",
      { storyTests: [0, 0].map(() => bundle().storyTests?.[0]) },
      "a story twice",
    ],
    [
      "an unknown test result",
      { storyTests: [{ story: "intro--docs", result: "ok", errors: [] }] },
      "storyTests[0].result",
    ],
    ["a size below zero", { storybook: { files: -1, bytes: 0 } }, "files"],
    [
      "a digest that is none",
      { digests: { ...bundle().digests, storybook: "" } },
      "digests.storybook",
    ],
    ["a problem as an object", { problems: [{}] }, "problems[0]"],
    ["a design file with errors", { design: { designs: [] } }, "design"],
    [
      "a huge preview",
      {
        devices: { ...bundle().devices, phone: { width: 1e9, height: 1 } },
      },
      "too large",
    ],
  ])("refuses %s", (_, change, reason) => {
    expect(errorOf({ ...bundle(), ...change })).toContain(reason);
  });

  it.each<[string, object, string]>([
    ["an unknown kind", { kind: "page" }, "kind"],
    ["an unknown group", { group: "Approved" }, "group"],
    ["an unknown status", { status: "approved" }, "status"],
    ["an item without stories", { stories: [] }, "is empty"],
    ["an empty name", { name: " " }, "name"],
    ["a name with a line end", { name: "a\nb" }, "name"],
    ["a name that turns the text around", { name: "a\u202eb" }, "name"],
    ["a long name", { name: "a".repeat(301) }, "name"],
    ["an id with a space", { id: "ui button" }, "id"],
    [
      "a slug of another story",
      { stories: [{ id: "ui-button--a", slug: "b", name: "A" }] },
      "slug",
    ],
    ["a short hash", { files: { "a.tsx": "abc" } }, "wrong value"],
    ["a prop as a text", { props: { size: "sm" } }, "must be an object"],
    [
      "an object as an option",
      { props: { size: { type: { name: "enum", value: [{}] } } } },
      "value[0]",
    ],
  ])("refuses %s", (_, change, reason) => {
    expect(errorOf(withItem(change))).toContain(reason);
  });

  it("refuses more entries than its limits", () => {
    const many = <T>(count: number, entry: (index: number) => T) =>
      Array.from({ length: count + 1 }, (_, index) => entry(index));
    const { items, stories, files, props, problems, designEntries } =
      BUNDLE_LIMITS;
    for (const value of [
      { ...bundle(), items: many(items, () => page) },
      { ...bundle(), problems: many(problems, () => "x") },
      withItem({ stories: many(stories, () => button.stories[0]) }),
      withItem({
        files: Object.fromEntries(many(files, (index) => [`${index}`, HASH])),
      }),
      withItem({
        props: Object.fromEntries(many(props, (index) => [`p${index}`, {}])),
      }),
    ])
      expect(errorOf(value)).toMatch(/has more than \d+ entries/);
    const designs = many(designEntries, (index) => ({
      id: `d${index}`,
      name: "D",
    }));
    expect(
      errorOf({ ...bundle(), design: { ...bundle().design, designs } }),
    ).toContain("too many entries");
  });

  it("answers for a value that nests too deep", () => {
    const deep = `${"[".repeat(500_000)}${"]".repeat(500_000)}`;
    const reading = readBundle(`{"designKitBundle":1,"kitVersion":${deep}}`);
    expect(reading.kind).toBe("invalid");
  });

  it("keeps its error short and free of hidden characters", () => {
    const error = errorOf({ ...bundle(), [`\u202e${"x".repeat(9000)}`]: 1 });
    expect(error.length).toBeLessThan(1100);
    expect(error).not.toContain("\u202e");
  });
});

describe("the functions for the writer", () => {
  it("say why the parser would refuse an item or a design file", () => {
    expect(refusalOf(button)).toBeNull();
    expect(refusalOf({ ...button, story: "../button.tsx" })).toContain("path");
    const { design } = bundle();
    if (!design) throw new Error("The test needs a design file.");
    expect(designRefusalOf(design)).toBeNull();
    const [first] = design.designs;
    expect(
      designRefusalOf({
        ...design,
        designs: [{ id: "a", ...first, name: "a".repeat(6000) }],
      }),
    ).toContain("at most");
  });

  it("make a text that the parser takes", () => {
    const hostile = "a\r\nb\u0000\u202e\ud800\tc";
    expect(cleanText(hostile, 100)).toBe("a\nb   \tc");
    expect(cleanName(` ${hostile} `)).toBe("a b    c");
    const long = cleanName("😀".repeat(400));
    expect(long.length).toBeLessThanOrEqual(BUNDLE_LIMITS.name);
    expect(read(withItem({ name: long })).kind).toBe("read");
  });
});

it("loads in a browser", async () => {
  const entry = fileURLToPath(
    new URL("../../src/bundle/bundle-file.ts", import.meta.url),
  );
  const result = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      minify: false,
      lib: { entry, formats: ["es"], fileName: "bundle-file" },
      rolldownOptions: { external: /^node:/ },
    },
  });
  const [output] = Array.isArray(result) ? result : [result];
  if (!output || !("output" in output)) throw new Error("Nothing was built.");
  const [chunk] = output.output;
  expect(chunk.imports).toEqual([]);
  expect(chunk.code).not.toMatch(/\bprocess\.|\brequire\(/);
});
