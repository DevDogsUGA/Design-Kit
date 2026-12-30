import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import picomatch from "picomatch";
import { create, themes } from "storybook/theming/create";
import { build, type InlineConfig, type Rolldown } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createStorybookMain,
  createStorybookPreview,
} from "../../src/storybook/base";
import * as react from "../../src/storybook/index";

const PRESET = "@devdogsuga/design-kit/storybook/preset";
const VITEST = "@storybook/addon-vitest";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "design-kit-base-"));
  vi.spyOn(process, "cwd").mockReturnValue(dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** Writes the package.json of an installed framework. */
function install(name: string, dependencies: Record<string, string>) {
  const file = join(dir, "node_modules", name, "package.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ name, dependencies }));
}

const optionsOf = (value: unknown) => {
  if (typeof value !== "function") throw new Error("No viteFinal");
  return async (config: InlineConfig): Promise<InlineConfig> => value(config);
};

describe("createStorybookMain of /storybook/base", () => {
  it("returns the config of /storybook with another framework", () => {
    const {
      viteFinal: _,
      stories: _baseStories,
      ...own
    } = createStorybookMain({
      framework: "@storybook/vue3-vite",
    });
    const {
      viteFinal: __,
      stories: _reactStories,
      ...other
    } = react.createStorybookMain();
    expect(own).toEqual({ ...other, framework: "@storybook/vue3-vite" });
  });

  it("defaults to the script stories that the gate counts", () => {
    const base = createStorybookMain({ framework: "@storybook/html-vite" });
    const legacy = react.createStorybookMain();
    const paths = [
      "../src/demo.stories.js",
      "../src/demo.stories.jsx",
      "../src/demo.stories.ts",
      "../src/demo.stories.tsx",
      "../more/demo.stories.mts",
      "../demo.stories.cjs",
    ];
    const match = (globs: unknown) => {
      if (!Array.isArray(globs)) throw new Error("Expected story globs");
      const matches = picomatch(globs);
      return (path: string) => matches(path);
    };
    expect(paths.filter(match(base.stories))).toEqual(paths);
    expect(paths.filter(match(legacy.stories))).toEqual(paths.slice(2, 4));
    expect(match(base.stories)("../src/design/Foundations.mdx")).toBe(true);
  });

  it("keeps the review addon last even when the caller lists it", () => {
    const { addons } = createStorybookMain({
      framework: "@storybook/html-vite",
      addons: [PRESET, "extra", PRESET],
    });
    expect(addons).toEqual([
      "@storybook/addon-docs",
      "@storybook/addon-a11y",
      "@storybook/addon-themes",
      VITEST,
      "storybook-addon-tag-badges",
      "extra",
      PRESET,
    ]);
  });

  it("passes the object of a framework on", () => {
    const framework = {
      name: "@storybook/html-vite",
      options: { builder: { viteConfigPath: "vite.config.ts" } },
    };
    const main = createStorybookMain({ framework, addons: ["extra"] });
    expect(main.framework).toBe(framework);
    expect(main.addons).toEqual([
      "@storybook/addon-docs",
      "@storybook/addon-a11y",
      "@storybook/addon-themes",
      VITEST,
      "storybook-addon-tag-badges",
      "extra",
      PRESET,
    ]);
  });

  it.each([
    ["@storybook/html-vite", true],
    ["@storybook/sveltekit", true],
    ["@storybook/angular", false],
    ["@storybook/react-webpack5", false],
  ])("reads from the name of %s whether it has Vite", (framework, expected) => {
    for (const value of [framework, { name: framework }]) {
      const { addons } = createStorybookMain({ framework: value });
      expect(addons).toEqual(
        expected
          ? expect.arrayContaining([VITEST])
          : expect.not.arrayContaining([VITEST]),
      );
    }
  });

  it("lets the package of an installed framework decide", () => {
    install("own-framework", { "@storybook/builder-vite": "11.0.7" });
    install("other-vite", { webpack: "5.0.0" });
    const addonsOf = (framework: string) =>
      createStorybookMain({ framework }).addons;
    expect(addonsOf("own-framework")).toContain(VITEST);
    expect(addonsOf("other-vite")).not.toContain(VITEST);
  });

  it("prepares no entry for React in the Storybook of the studio", async () => {
    vi.stubEnv("DESIGN_KIT_REVIEW_ORIGIN", "http://127.0.0.1:4173");
    vi.stubEnv("VITEST", "");
    const entriesOf = async (main: Record<string, unknown>) =>
      (await optionsOf(main.viteFinal)({ plugins: [] })).optimizeDeps?.include;
    expect(
      await entriesOf(
        createStorybookMain({ framework: "@storybook/html-vite" }),
      ),
    ).toEqual(["@devdogsuga/design-kit/storybook/base"]);
    expect(await entriesOf(react.createStorybookMain())).toEqual([
      "@devdogsuga/design-kit/storybook",
      "@devdogsuga/design-kit/storybook/next-link",
      "@devdogsuga/design-kit/storybook/next-navigation",
    ]);
  });
});

describe("createStorybookPreview of /storybook/base", () => {
  it("returns settings that Storybook joins with those of the addons", () => {
    expect(createStorybookPreview()).toEqual({
      parameters: { a11y: { test: "error" } },
      tags: ["autodocs"],
    });
    const decorator = () => null;
    expect(
      createStorybookPreview({
        decorators: [decorator],
        parameters: { layout: "centered" },
        tags: [],
      }),
    ).toEqual({
      decorators: [decorator],
      parameters: { a11y: { test: "error" }, layout: "centered" },
      tags: [],
    });
  });

  it("gives the docs pages the same theme as /storybook", () => {
    expect(
      createStorybookPreview({
        colorSchemes: ["dark"],
        parameters: { docs: { toc: true } },
      }).parameters,
    ).toEqual({
      a11y: { test: "error" },
      docs: { theme: themes.dark, toc: true },
    });
    expect(
      createStorybookPreview({ docsBackground: " #fafafa " }).parameters,
    ).toEqual({
      a11y: { test: "error" },
      docs: { theme: create({ base: "light", appContentBg: "#fafafa" }) },
    });
  });
});

it("imports no React and no framework of Storybook", async () => {
  const source = join(import.meta.dirname, "../../src/storybook/base.ts");
  const entry = join(dir, "entry.js");
  writeFileSync(entry, `export * from ${JSON.stringify(source)};`);
  const result = await build({
    root: dir,
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      lib: { entry, formats: ["es"] },
      rolldownOptions: {
        external: (id) => !id.startsWith(".") && !isAbsolute(id),
      },
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]).filter(
    (one): one is Rolldown.RolldownOutput => "output" in one,
  );
  const imports = outputs
    .flatMap(({ output }) => output)
    .flatMap((file) =>
      file.type === "chunk" ? [...file.imports, ...file.dynamicImports] : [],
    );
  expect(imports.sort()).toEqual([
    "jsonc-parser",
    "postcss",
    "semver",
    "storybook/manager-api",
    "storybook/theming/create",
  ]);
});
