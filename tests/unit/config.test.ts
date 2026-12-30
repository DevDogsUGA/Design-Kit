import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv } from "ajv";
import { check } from "prettier";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import schema from "../../schema.json";
import {
  DEFAULT_PATHS,
  DEFAULT_STARTER_COMPONENTS,
  type DesignKitConfig,
  DesignKitConfigError,
  joinShortArrays,
  readDesignKitConfig,
  validateDesignKitConfig,
  writeDesignKitConfig,
} from "../../src/core/config";

const HASH = "a".repeat(64);

function createConfig(): DesignKitConfig {
  return {
    schemaVersion: 1,
    kitVersion: "0.1.0",
    framework: "vite",
    paths: { ...DEFAULT_PATHS, theme: "src/styles/app.css" },
  };
}

const withBreakpoints = (breakpoints: unknown) => ({
  ...createConfig(),
  review: { breakpoints },
});

const withPages = (pages: unknown) => ({
  ...createConfig(),
  review: { pages },
});

const withPath = (key: string, value: unknown) => ({
  ...createConfig(),
  paths: { ...createConfig().paths, [key]: value },
});

const withUpstream = (entry: Record<string, unknown>) => ({
  ...createConfig(),
  upstreamComponents: {
    button: { hash: HASH, shadcnVersion: "4.24.1", ...entry },
  },
});

/** One of each release, with every key that its own tests had. */
const old = {
  "0.1.0": {
    $schema: "./node_modules/@devdogsuga/design-kit/schema.json",
    ...{ schemaVersion: 1, kitVersion: "0.1.0", framework: "vinext" },
    paths: {
      ...{ draft: "src/components/ui-draft", ui: "src/components/ui" },
      ...{ components: "src/components", routes: "src/routes" },
      ...{ hooks: "src/hooks", foundations: "src/design" },
      theme: "src/styles/app.css",
    },
    storyCoverage: { exclude: ["src/ui/legacy.tsx"] },
    templateHashes: { ".storybook/main.ts": HASH },
    upstreamComponents: { button: { hash: HASH, shadcnVersion: "4.24.1" } },
  },
  get "0.2.0"() {
    const colorSchemes = ["light", "dark"];
    return { ...this["0.1.0"], kitVersion: "0.2.0", colorSchemes };
  },
  get "0.3.1"() {
    return { ...this["0.2.0"], kitVersion: "0.3.1" };
  },
  get "0.4.0"() {
    return { ...this["0.3.1"], kitVersion: "0.4.0", disableTelemetry: true };
  },
  get "0.4.1"() {
    return { ...this["0.4.0"], kitVersion: "0.4.1", packageManager: "yarn" };
  },
  get "0.5.0"() {
    const breakpoints = { phone: { width: 390, height: 844 } };
    const pages = { "/events/[id]": "/events/42?tab=map#where" };
    const review = { breakpoints, pages };
    return { ...this["0.4.1"], kitVersion: "0.5.0", review };
  },
};

const { framework: _, ...withoutFramework } = createConfig();

const valid: [name: string, config: unknown][] = [
  ...Object.entries(old).map(([version, config]): [string, unknown] => [
    `a config of ${version}`,
    config,
  ]),
  ["no framework", withoutFramework],
  [
    "a framework without a plugin",
    { ...createConfig(), framework: "Ruby on Rails" },
  ],
  ["the required keys only", createConfig()],
  [
    "every key",
    {
      $schema: "./node_modules/@devdogsuga/design-kit/schema.json",
      ...createConfig(),
      framework: "vinext",
      colorSchemes: ["light", "dark"],
      storyCoverage: { exclude: ["src/ui/legacy.tsx"] },
      review: {
        breakpoints: {
          desktop: { width: 1440, height: 900 },
          tablet: { width: 820, height: 1180 },
          phone: { width: 390, height: 844 },
        },
        pages: { "/events/[id]": "/events/42?tab=map#where" },
        authorCanApprove: true,
        remoteBindings: true,
        packageSources: {
          "@acme/sdk": {
            "dist/*.js": "src/*",
            "palette.css": ["scripts/codegen.ts", "artwork"],
          },
          web: { "src/routes.gen.ts": "src/routes" },
        },
      },
      templateHashes: { ".storybook/main.ts": HASH },
      upstreamComponents: { button: { hash: HASH, shadcnVersion: "4.24.1" } },
      disableTelemetry: true,
      packageManager: "yarn",
    },
  ],
  ["telemetry turned on", { ...createConfig(), disableTelemetry: false }],
  ...[
    { source: "@acme/button" },
    { source: "@acme/kit/button" },
    { source: "https://acme.test/r/@scope/button.json" },
    { source: "http://localhost:4000/button.json" },
    { source: null },
    { source: "@acme/button", version: "1.2.0", commit: "a".repeat(40) },
  ].map((entry): [string, unknown] => [
    `an upstream component with ${JSON.stringify(entry)}`,
    withUpstream(entry),
  ]),
  ...(["npm", "pnpm", "yarn", "bun"] as const).map(
    (packageManager): [string, unknown] => [
      `packageManager ${packageManager}`,
      { ...createConfig(), packageManager },
    ],
  ),
  ["a prerelease kitVersion", { ...createConfig(), kitVersion: "0.1.0-dev.2" }],
  ["a light color scheme", { ...createConfig(), colorSchemes: ["light"] }],
  ["a dark color scheme", { ...createConfig(), colorSchemes: ["dark"] }],
  [
    "both color schemes in either order",
    { ...createConfig(), colorSchemes: ["dark", "light"] },
  ],
  ["an empty storyCoverage", { ...createConfig(), storyCoverage: {} }],
  ["an empty review", { ...createConfig(), review: {} }],
  [
    "authors whose approval does not count",
    { ...createConfig(), review: { authorCanApprove: false } },
  ],
  [
    "remote bindings turned off",
    { ...createConfig(), review: { remoteBindings: false } },
  ],
  ["no breakpoints", withBreakpoints({})],
  [
    "the smallest and the largest breakpoint",
    withBreakpoints({
      phone: { width: 240, height: 240 },
      desktop: { width: 3840, height: 4000 },
    }),
  ],
  ["no pages", withPages({})],
  [
    "the start page and a catch-all route",
    withPages({ "/": "/", "/docs/$": "/docs/guides/start" }),
  ],
  [
    "a theme outside the app",
    withPath("theme", "../../packages/ui/src/theme.css"),
  ],
  ["a folder name that starts with two dots", withPath("ui", "src/..ui")],
];

const invalid: [name: string, config: unknown, error: string][] = [
  ["an array", [], "JSON object"],
  ["null", null, "JSON object"],
  [
    "a missing key",
    { ...createConfig(), kitVersion: undefined },
    "kitVersion must be",
  ],
  ["an unknown key", { ...createConfig(), draft: "src" }, "draft is not a"],
  ["a newer schema", { ...createConfig(), schemaVersion: 2 }, "schemaVersion"],
  [
    "a version range",
    { ...createConfig(), kitVersion: "^0.1.0" },
    "kitVersion",
  ],
  ["an empty framework", { ...createConfig(), framework: "" }, "framework"],
  ["a framework list", { ...createConfig(), framework: ["vite"] }, "framework"],
  [
    "no color scheme",
    { ...createConfig(), colorSchemes: [] },
    "colorSchemes must be an array",
  ],
  [
    "a repeated color scheme",
    { ...createConfig(), colorSchemes: ["dark", "dark"] },
    "colorSchemes must not list a scheme twice",
  ],
  [
    "a third color scheme entry",
    { ...createConfig(), colorSchemes: ["light", "dark", "light"] },
    "colorSchemes must not list a scheme twice",
  ],
  [
    "an unknown color scheme",
    { ...createConfig(), colorSchemes: ["sepia"] },
    "colorSchemes must be an array",
  ],
  [
    "a color scheme that is not a string",
    { ...createConfig(), colorSchemes: [null] },
    "colorSchemes must be an array",
  ],
  [
    "color schemes that are a string",
    { ...createConfig(), colorSchemes: "dark" },
    "colorSchemes must be an array",
  ],
  ["paths that are a string", { ...createConfig(), paths: "src" }, "paths"],
  [
    "a missing path",
    { ...createConfig(), paths: {} },
    "paths.draft is missing",
  ],
  ["an unknown path", withPath("pages", "src/pages"), "paths.pages is not a"],
  ["an empty path", withPath("ui", ""), "paths.ui"],
  ["an absolute path", withPath("ui", "/src/ui"), "paths.ui"],
  ["a Windows drive path", withPath("ui", "C:/src/ui"), "paths.ui"],
  ["a path with backslashes", withPath("ui", "src\\ui"), "paths.ui"],
  ["a ui folder outside the app", withPath("ui", "../ui"), "paths.ui"],
  ["a path that climbs out later", withPath("ui", "src/../../ui"), "paths.ui"],
  ["an absolute theme", withPath("theme", "/theme.css"), "paths.theme"],
  [
    "an unknown storyCoverage key",
    { ...createConfig(), storyCoverage: { ignore: [] } },
    "storyCoverage.ignore",
  ],
  [
    "an exclude entry that is not a string",
    { ...createConfig(), storyCoverage: { exclude: [1] } },
    "storyCoverage.exclude",
  ],
  [
    "a repeated exclude entry",
    { ...createConfig(), storyCoverage: { exclude: ["a.tsx", "a.tsx"] } },
    "twice",
  ],
  [
    "a review that is a list",
    { ...createConfig(), review: [] },
    "review must be an object",
  ],
  [
    "an unknown review key",
    { ...createConfig(), review: { devices: {} } },
    "review.devices is not a known key",
  ],
  ...["true", 1, null].map((authorCanApprove): [string, unknown, string] => [
    `an authorCanApprove of ${JSON.stringify(authorCanApprove)}`,
    { ...createConfig(), review: { authorCanApprove } },
    "review.authorCanApprove must be true or false",
  ]),
  ...["true", 1, null].map((remoteBindings): [string, unknown, string] => [
    `a remoteBindings of ${JSON.stringify(remoteBindings)}`,
    { ...createConfig(), review: { remoteBindings } },
    "review.remoteBindings must be true or false",
  ]),
  ...(
    [
      ["a list", [], "review.packageSources must be an object"],
      ["a wrong name", { "@acme/a/b": {} }, "is no name of a package"],
      ["a text for a package", { sdk: "src" }, "must be an object from built"],
      ["a path up", { sdk: { "dist/*.js": "../*" } }, "relative"],
      ["a path up on the left", { sdk: { "../a.js": "src/a" } }, "relative"],
      ["two stars", { sdk: { "dist/*/*.js": "src/*" } }, 'at most one "*"'],
      ["an empty path", { sdk: { "a.js": "" } }, "from a path to a path"],
      ["an empty list", { sdk: { "a.js": [] } }, "a list of paths"],
      ["a number", { sdk: { "a.js": [1] } }, "a list of paths"],
    ] as const
  ).map(([name, packageSources, text]): [string, unknown, string] => [
    `package sources with ${name}`,
    { ...createConfig(), review: { packageSources } },
    text,
  ]),
  ["breakpoints that are a list", withBreakpoints([]), "review.breakpoints"],
  [
    "an unknown device",
    withBreakpoints({ watch: { width: 240, height: 240 } }),
    "review.breakpoints.watch is not a known key",
  ],
  [
    "a breakpoint that is a number",
    withBreakpoints({ phone: 375 }),
    "review.breakpoints.phone must be an object",
  ],
  [
    "a breakpoint without a height",
    withBreakpoints({ phone: { width: 375 } }),
    "review.breakpoints.phone.height is missing",
  ],
  [
    "a breakpoint with another key",
    withBreakpoints({ phone: { width: 375, height: 812, name: "Phone" } }),
    "review.breakpoints.phone.name is not a known key",
  ],
  ...[239, 3841, 375.5, "375", null].map((width): [string, unknown, string] => [
    `the breakpoint width ${JSON.stringify(width)}`,
    withBreakpoints({ tablet: { width, height: 812 } }),
    "review.breakpoints.tablet.width must be a whole number from 240 to 3840",
  ]),
  ...[239, 4001].map((height): [string, unknown, string] => [
    `the breakpoint height ${height}`,
    withBreakpoints({ desktop: { width: 1280, height } }),
    "review.breakpoints.desktop.height must be a whole number from 240 to 4000",
  ]),
  ["pages that are a list", withPages([]), "review.pages must be an object"],
  [
    "a route without a slash",
    withPages({ "events/$id": "/events/42" }),
    'review.pages["events/$id"] must start with one slash',
  ],
  ...[
    ["a number", 42],
    ["a relative path", "events/42"],
    ["another site", "https://example.com/events/42"],
    ["another host", "//example.com"],
    ["a backslash", "/\\example.com"],
    ["a space", "/events/4 2"],
    ["nothing", ""],
  ].map(([name, path]): [string, unknown, string] => [
    `an example path that is ${name}`,
    withPages({ "/events/$id": path }),
    'review.pages["/events/$id"] must be a path of the site, such as "/events/42"',
  ]),
  [
    "a short template hash",
    { ...createConfig(), templateHashes: { "a.ts": "abc" } },
    'templateHashes["a.ts"]',
  ],
  [
    "an upstream component without a version",
    { ...createConfig(), upstreamComponents: { button: { hash: HASH } } },
    'upstreamComponents["button"].shadcnVersion is missing',
  ],
  ...[
    ...["https://acme.test/button.json?token=1", "https://acme.test/a.json#t"],
    ...["https://me:secret@acme.test/a.json", "https://acme.test?token=1"],
    ...["./button.json", "button", "", 1, "file:///button.json"],
  ].map((source): [string, unknown, string] => [
    `an upstream component with the source ${JSON.stringify(source)}`,
    withUpstream({ source }),
    'upstreamComponents["button"].source must be null',
  ]),
  [
    "an upstream component with an empty version",
    withUpstream({ version: "" }),
    'upstreamComponents["button"].version must be a version',
  ],
  [
    "an upstream component with a short commit",
    withUpstream({ commit: "6f021b6" }),
    'upstreamComponents["button"].commit must be the full id',
  ],
  [
    "a disableTelemetry string",
    { ...createConfig(), disableTelemetry: "true" },
    "disableTelemetry must be true or false",
  ],
  [
    "a disableTelemetry number",
    { ...createConfig(), disableTelemetry: 1 },
    "disableTelemetry must be true or false",
  ],
  [
    "a disableTelemetry null",
    { ...createConfig(), disableTelemetry: null },
    "disableTelemetry must be true or false",
  ],
  [
    "an unknown packageManager",
    { ...createConfig(), packageManager: "pip" },
    "packageManager must be",
  ],
  [
    "a packageManager with a version",
    { ...createConfig(), packageManager: "yarn@4.18.0" },
    "packageManager must be",
  ],
  [
    "a packageManager null",
    { ...createConfig(), packageManager: null },
    "packageManager must be",
  ],
];

describe("validateDesignKitConfig", () => {
  // schema.json gives editors the same rules. These checks stop the two from
  // drifting apart.
  const matchesSchema = new Ajv().compile(schema);

  it.each(["authorCanApprove", "packageSources"] satisfies Array<
    "authorCanApprove" | "packageSources"
  >)("says in the schema that %s does nothing yet", (key) => {
    const { description } = schema.properties.review.properties[key];
    expect(description).toBe(
      "For the review of pull requests, which 0.6.0 does not have yet. It changes nothing in the studio.",
    );
  });

  it.each(valid)("accepts %s", (_name, config) => {
    expect(validateDesignKitConfig(config)).toEqual({ ok: true, config });
    expect(matchesSchema(config)).toBe(true);
  });

  it.each(invalid)("rejects %s", (_name, config, error) => {
    const result = validateDesignKitConfig(config);
    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.errors).toEqual(
      expect.arrayContaining([expect.stringContaining(error)]),
    );
    expect(matchesSchema(config)).toBe(false);
  });

  it("rejects a draft folder that is the ui folder", () => {
    const result = validateDesignKitConfig(
      withPath("draft", "./src/components/ui/"),
    );
    expect(result).toEqual({
      ok: false,
      errors: ["paths.draft and paths.ui must be different folders."],
    });
  });

  it("reports every problem at once", () => {
    const result = validateDesignKitConfig({
      ...{ schemaVersion: 3, framework: "", paths: {} },
    });
    expect(result.ok ? 0 : result.errors.length).toBe(10);
  });
});

describe("design-kit.json on disk", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "design-kit-config-"));
    file = join(dir, "design-kit.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("reads back what it wrote", () => {
    writeDesignKitConfig(dir, createConfig());
    expect(readDesignKitConfig(dir)).toEqual(createConfig());
    expect(readFileSync(file, "utf8")).toBe(
      `${JSON.stringify(createConfig(), null, 2)}\n`,
    );
  });

  it("keeps comments and untouched lines when one value changes", () => {
    const before = `{
  // Written by init.
  "schemaVersion": 1,
  "kitVersion": "0.1.0",
  "framework": "vite",
  "paths": {
    "draft": "src/components/ui-draft",
    "ui": "src/components/ui", // reviewed
    "components": "src/components",
    "routes": "src/routes",
    "hooks": "src/hooks",
    "theme": "src/styles/app.css",
    "foundations": "src/design"
  },
  "storyCoverage": { "exclude": ["src/components/ui/old.tsx"] }
}
`;
    writeFileSync(file, before);
    const config = readDesignKitConfig(dir);
    writeDesignKitConfig(dir, { ...config, kitVersion: "0.2.0" });
    expect(readFileSync(file, "utf8")).toBe(
      before.replace(`"kitVersion": "0.1.0"`, `"kitVersion": "0.2.0"`),
    );
  });

  it("adds and removes keys in an existing file", () => {
    writeDesignKitConfig(dir, {
      ...createConfig(),
      templateHashes: { "a.ts": HASH, "b.ts": HASH },
    });
    const next: DesignKitConfig = {
      ...createConfig(),
      templateHashes: { "b.ts": HASH },
      upstreamComponents: { button: { hash: HASH, shadcnVersion: "4.24.1" } },
    };
    writeDesignKitConfig(dir, next);
    expect(readDesignKitConfig(dir)).toEqual(next);
  });

  it("writes disableTelemetry only when it has a value", () => {
    writeDesignKitConfig(dir, {
      ...createConfig(),
      disableTelemetry: undefined,
    });
    expect(readFileSync(file, "utf8")).not.toContain("disableTelemetry");
    expect(readDesignKitConfig(dir)).toEqual(createConfig());

    writeDesignKitConfig(dir, { ...createConfig(), disableTelemetry: true });
    expect(readDesignKitConfig(dir).disableTelemetry).toBe(true);

    // Another change keeps the key.
    const config = readDesignKitConfig(dir);
    writeDesignKitConfig(dir, { ...config, kitVersion: "0.2.0" });
    expect(readDesignKitConfig(dir)).toMatchObject({
      kitVersion: "0.2.0",
      disableTelemetry: true,
    });

    writeDesignKitConfig(dir, { ...config, disableTelemetry: undefined });
    expect(readFileSync(file, "utf8")).not.toContain("disableTelemetry");
  });

  it("writes packageManager only when it has a value", () => {
    writeDesignKitConfig(dir, { ...createConfig(), packageManager: undefined });
    expect(readFileSync(file, "utf8")).not.toContain("packageManager");

    writeDesignKitConfig(dir, { ...createConfig(), packageManager: "yarn" });
    expect(readDesignKitConfig(dir).packageManager).toBe("yarn");

    writeDesignKitConfig(dir, { ...createConfig(), packageManager: undefined });
    expect(readFileSync(file, "utf8")).not.toContain("packageManager");
    expect(readDesignKitConfig(dir)).toEqual(createConfig());
  });

  it("writes the format of Prettier for a new file and a changed value", async () => {
    const isFormatted = () =>
      check(readFileSync(file, "utf8"), { filepath: "design-kit.json" });
    const exclude = ["a", "b", "c"].map(
      (name) => `src/components/ui/${name}.tsx`,
    );
    writeDesignKitConfig(dir, { ...createConfig(), colorSchemes: ["dark"] });
    expect(await isFormatted()).toBe(true);
    for (const count of [1, 2, 3]) {
      writeDesignKitConfig(dir, {
        ...createConfig(),
        colorSchemes: ["light", "dark"],
        storyCoverage: { exclude: exclude.slice(0, count) },
      });
      expect(await isFormatted()).toBe(true);
    }
    expect(readFileSync(file, "utf8")).toContain(
      '  "colorSchemes": ["light", "dark"]',
    );
  });

  it("changes no byte of a file whose values stay the same", () => {
    const text = JSON.stringify(
      { ...createConfig(), colorSchemes: ["dark"] },
      null,
      2,
    );
    writeFileSync(file, text);
    writeDesignKitConfig(dir, readDesignKitConfig(dir));
    expect(readFileSync(file, "utf8")).toBe(text);
  });

  it("names the init command when the file is missing", () => {
    expect(() => readDesignKitConfig(dir)).toThrow(DesignKitConfigError);
    expect(() => readDesignKitConfig(dir)).toThrow(
      "npx --no -- design-kit init",
    );
  });

  it("reports broken JSON", () => {
    writeFileSync(file, '{ "schemaVersion": 1');
    expect(() => readDesignKitConfig(dir)).toThrow("not valid JSON");
  });

  it("does not write an invalid config", () => {
    writeDesignKitConfig(dir, createConfig());
    const before = readFileSync(file, "utf8");
    expect(() =>
      writeDesignKitConfig(dir, { ...createConfig(), kitVersion: "latest" }),
    ).toThrow(DesignKitConfigError);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});

describe("joinShortArrays", () => {
  const list = (length: number) =>
    `{\n  "a": [\n    "${"x".repeat(length - 12)}"\n  ],\n  "b": 1\n}\n`;

  it("joins an array up to 80 columns, with its comma", async () => {
    const joined = joinShortArrays(list(80));
    expect(joined.split("\n")[1]).toHaveLength(80);
    expect(joinShortArrays(list(81))).toBe(list(81));
    for (const text of [joined, list(81)]) {
      expect(await check(text, { filepath: "design-kit.json" })).toBe(true);
    }
  });

  it.each([
    ["a line comment", '{ "a": [\n  "x" // Note.\n] }'],
    ["a block comment on its own line", '{ "a": [\n  /* Note. */\n  "x"\n] }'],
    ["a comment of two lines", '{ "a": [\n  "x" /* A\n  note. */\n] }'],
    ["an object", '{ "a": [\n  { "b": 1 }\n] }'],
    ["broken JSON", "{"],
    ["nothing", ""],
  ])("leaves %s alone", (_, text) => {
    expect(joinShortArrays(text)).toBe(text);
  });

  /** Prettier joins the array exactly when `joinShortArrays` does. */
  const expectPrettier = async (text: string, isJoined: boolean) => {
    const result = joinShortArrays(text);
    expect(result !== text).toBe(isJoined);
    expect(await check(result, { filepath: "design-kit.json" })).toBe(true);
  };

  it.each([
    [1, "漢"],
    [1, "한"],
    [1, "。"],
    [1, "Ａ"],
    [1, "😀"],
    // One emoji from several code points.
    [1, "👩‍👩‍👧"],
    [1, "❤️"],
    [1, "🇺🇸"],
    [0, "é"],
    [0, "ｱ"],
    [0, "→"],
    // A combining accent takes no column.
    [0, "e\u0301"],
  ])("counts %i extra column for %s", async (extra, character) => {
    const list = (width: number) =>
      `{\n  "a": [\n    "${character}${"x".repeat(width - 13 - extra)}"\n  ],\n  "b": 1\n}\n`;
    await expectPrettier(list(80), true);
    await expectPrettier(list(81), false);
  });

  it.each([
    ["a comment before the comma", " /* Note. */,"],
    ["two comments", " /* A. */ /* B. */,"],
    ["wide characters in the comment", " /* 漢字 */,"],
  ])("counts %s after the array", async (_, after) => {
    const wide = after.replace(/[^漢字]/g, "").length;
    const list = (width: number) =>
      `{\n  "a": [\n    "${"x".repeat(width - 11 - after.length - wide)}"\n  ]${after}\n  "b": 1\n}\n`;
    await expectPrettier(list(80), true);
    await expectPrettier(list(81), false);
  });

  it("does not count a line comment or a later line", async () => {
    const value = "x".repeat(60);
    const note = "y".repeat(40);
    for (const after of [`, // ${note}`, ` /* y\n   ${note} */,`]) {
      await expectPrettier(
        `{\n  "a": [\n    "${value}"\n  ]${after}\n  "b": 1\n}\n`,
        true,
      );
    }
  });

  it("keeps a block comment beside its value", async () => {
    for (const [items, expected] of [
      ['"x" /* Note. */,\n    "y"', '["x" /* Note. */, "y"]'],
      ['/* Note. */ "x",\n    "y"', '[/* Note. */ "x", "y"]'],
      ['"x",\n    "y" /* Note. */', '["x", "y" /* Note. */]'],
    ] as const) {
      const text = `{\n  "a": [\n    ${items}\n  ]\n}\n`;
      expect(joinShortArrays(text)).toBe(`{\n  "a": ${expected}\n}\n`);
      await expectPrettier(text, true);
    }
  });

  it("keeps CRLF, a string with //, and arrays outside the path", () => {
    expect(
      joinShortArrays(
        '{\r\n  "a": [\r\n    "//x"\r\n  ],\r\n  "b": [\r\n    1\r\n  ]\r\n}',
        ["a"],
      ),
    ).toBe('{\r\n  "a": ["//x"],\r\n  "b": [\r\n    1\r\n  ]\r\n}');
  });
});

it("starts with the 12 components in the specification", () => {
  expect(DEFAULT_STARTER_COMPONENTS).toHaveLength(12);
});

describe("path normalization and drift notice edge cases", () => {
  it("rejects draft and ui paths that normalize or fold to the same folder", () => {
    for (const draft of [
      "src/./components/ui",
      "src//components/ui",
      "src/components/UI",
    ]) {
      const result = validateDesignKitConfig({
        ...createConfig(),
        paths: { ...createConfig().paths, draft },
      });
      expect(result.ok).toBe(false);
    }
  });
});
