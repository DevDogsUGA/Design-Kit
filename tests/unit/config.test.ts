import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv } from "ajv";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import schema from "../../schema.json";
import {
  DEFAULT_PATHS,
  DEFAULT_STARTER_COMPONENTS,
  type DesignKitConfig,
  DesignKitConfigError,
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

const withPath = (key: string, value: unknown) => ({
  ...createConfig(),
  paths: { ...createConfig().paths, [key]: value },
});

const valid: [name: string, config: unknown][] = [
  ["the required keys only", createConfig()],
  [
    "every key",
    {
      $schema: "./node_modules/@devdogsuga/design-kit/schema.json",
      ...createConfig(),
      framework: "vinext",
      colorSchemes: ["light", "dark"],
      storyCoverage: { exclude: ["src/ui/legacy.tsx"] },
      templateHashes: { ".storybook/main.ts": HASH },
      upstreamComponents: { button: { hash: HASH, shadcnVersion: "4.24.1" } },
    },
  ],
  ["a prerelease kitVersion", { ...createConfig(), kitVersion: "0.1.0-dev.2" }],
  ["a light color scheme", { ...createConfig(), colorSchemes: ["light"] }],
  ["a dark color scheme", { ...createConfig(), colorSchemes: ["dark"] }],
  [
    "both color schemes in either order",
    { ...createConfig(), colorSchemes: ["dark", "light"] },
  ],
  ["an empty storyCoverage", { ...createConfig(), storyCoverage: {} }],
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
    { ...createConfig(), framework: undefined },
    "framework must be",
  ],
  ["an unknown key", { ...createConfig(), draft: "src" }, "draft is not a"],
  ["a newer schema", { ...createConfig(), schemaVersion: 2 }, "schemaVersion"],
  [
    "a version range",
    { ...createConfig(), kitVersion: "^0.1.0" },
    "kitVersion",
  ],
  ["another framework", { ...createConfig(), framework: "next" }, "framework"],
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
    "a short template hash",
    { ...createConfig(), templateHashes: { "a.ts": "abc" } },
    'templateHashes["a.ts"]',
  ],
  [
    "an upstream component without a version",
    { ...createConfig(), upstreamComponents: { button: { hash: HASH } } },
    'upstreamComponents["button"].shadcnVersion is missing',
  ],
];

describe("validateDesignKitConfig", () => {
  // schema.json gives editors the same rules. These checks stop the two from
  // drifting apart.
  const matchesSchema = new Ajv().compile(schema);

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
    const result = validateDesignKitConfig({ schemaVersion: 3, paths: {} });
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

  it("names the init command when the file is missing", () => {
    expect(() => readDesignKitConfig(dir)).toThrow(DesignKitConfigError);
    expect(() => readDesignKitConfig(dir)).toThrow("npx --no design-kit init");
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
