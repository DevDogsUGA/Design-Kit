import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type Plugin, type PluginOption } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ContrastMatrix,
  createStorybookMain,
  createStorybookPreview,
  createStorybookViteConfig,
  filterCloudflarePlugins,
  registerTagBadges,
  ScaleSpecimens,
  tagBadgeConfig,
} from "../../src/storybook/index";
import { measureContrast } from "../../src/theme/contrast";
import { parseTheme, resolveToken } from "../../src/theme/parse";
import type { ContrastPair, ThemeScaleToken } from "../../src/theme/types";

const mocks = vi.hoisted(() => ({
  setConfig: vi.fn(),
  themeDecorator: vi.fn(),
  withThemeByClassName: vi.fn(),
}));

vi.mock("storybook/manager-api", () => ({
  addons: { setConfig: mocks.setConfig },
}));
// The real module reads `document` when it loads.
vi.mock("storybook-addon-tag-badges/manager-helpers", () => ({
  defaultConfig: [{ tags: "new", badge: { text: "New" } }],
}));
vi.mock("@storybook/addon-themes", () => ({
  default: () => ({ initialGlobals: { theme: "" } }),
  withThemeByClassName: mocks.withThemeByClassName,
}));
vi.mock("../../src/theme/contrast", () => ({
  measureContrast: vi.fn(),
  formatRatio: (ratio: number) => (Math.floor(ratio * 100) / 100).toFixed(2),
}));
vi.mock("../../src/theme/parse", () => ({
  parseTheme: vi.fn(),
  resolveToken: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.withThemeByClassName.mockReturnValue(mocks.themeDecorator);
});

describe("tagBadgeConfig", () => {
  it("lists open, proposed, and agreed in that order", () => {
    expect(tagBadgeConfig).toEqual([
      {
        tags: "open",
        badge: {
          text: "Open",
          style: "purple",
          tooltip: "No decision yet. Do not assume a default.",
        },
      },
      {
        tags: "proposed",
        badge: {
          text: "Proposed",
          style: "yellow",
          tooltip: "Waiting for review.",
        },
      },
      {
        tags: "agreed",
        badge: {
          text: "Agreed",
          style: "green",
          tooltip: "Approved. Change it only through a code owner review.",
        },
      },
    ]);
  });

  it("is registered in front of the addon's default badges", async () => {
    registerTagBadges();
    await vi.waitFor(() => expect(mocks.setConfig).toHaveBeenCalledOnce());
    expect(mocks.setConfig).toHaveBeenCalledWith({
      tagBadges: [...tagBadgeConfig, { tags: "new", badge: { text: "New" } }],
    });
  });
});

const plugin = (name: string): Plugin => ({ name });
const names = (plugins: Plugin[]) => plugins.map(({ name }) => name);

describe("filterCloudflarePlugins", () => {
  it("flattens nested arrays and promises and drops falsy entries", async () => {
    const plugins: PluginOption[] = [
      plugin("a"),
      false,
      null,
      undefined,
      [plugin("b"), [Promise.resolve([plugin("c"), false])]],
      Promise.resolve(plugin("d")),
      Promise.resolve(null),
    ];
    expect(names(await filterCloudflarePlugins(plugins))).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
    expect(await filterCloudflarePlugins(undefined)).toEqual([]);
  });

  it.each([
    "cloudflare",
    "cloudflare:config",
    "vite-plugin-cloudflare",
    "vite-plugin-cloudflare:dev",
    "vinext",
    "vinext:config",
    "rsc",
    "rsc:virtual:vite-rsc/assets-manifest",
    "vite-rsc",
    "vite-rsc:load",
  ])("removes %s", async (name) => {
    expect(
      await filterCloudflarePlugins([Promise.resolve([plugin(name)])]),
    ).toEqual([]);
  });

  it("returns the plugins of a plain Vite project unchanged", async () => {
    const plugins = [
      "vite:react",
      "@tailwindcss/vite:scan",
      "tanstack-router",
      "rscx",
      "my-cloudflare",
    ].map(plugin);
    const result = await filterCloudflarePlugins(plugins);
    expect(result).toHaveLength(plugins.length);
    result.forEach((entry, index) => expect(entry).toBe(plugins[index]));
  });

  it("matches a string in full and a RegExp anywhere", async () => {
    const plugins = ["codegen", "codegen:run", "platform:a", "platform:b"];
    expect(
      names(
        await filterCloudflarePlugins(plugins.map(plugin), {
          remove: ["codegen", /^platform:/g],
        }),
      ),
    ).toEqual(["codegen:run"]);
  });
});

describe("createStorybookViteConfig", () => {
  it("replaces the plugins and keeps every other key", async () => {
    const config = {
      base: "/docs/",
      plugins: [plugin("vinext"), plugin("vite:react")],
      resolve: { alias: { "~": "/src" } },
    };
    const result = await createStorybookViteConfig()(config);
    expect(result).toEqual({ ...config, plugins: [{ name: "vite:react" }] });
    expect(config.plugins).toHaveLength(2);
  });

  it("resolves options.alias next to the aliases of the project", async () => {
    const dir = mkdtempSync(join(tmpdir(), "design-kit-alias-"));
    try {
      const stub = join(dir, "stub.ts");
      const own = join(dir, "own.ts");
      writeFileSync(stub, "");
      writeFileSync(own, "");
      const viteFinal = createStorybookViteConfig({
        alias: { "cloudflare:workers": stub, next: stub, "next/link": "react" },
      });
      const config = await viteFinal({
        root: dir,
        configFile: false,
        logLevel: "silent",
        optimizeDeps: { noDiscovery: true },
        server: { middlewareMode: true, ws: false, watch: null },
        plugins: [
          plugin("cloudflare"),
          {
            name: "fake-react",
            resolveId: (id) => (id === "react" ? "\0react" : undefined),
          },
        ],
        resolve: { alias: { "~own": own, "next/link": "/never" } },
      });
      expect(config.resolve?.alias).toEqual({
        "~own": own,
        "next/link": "/never",
      });

      const server = await createServer(config);
      try {
        const resolveId = async (id: string) =>
          (await server.environments.client.pluginContainer.resolveId(id))?.id;
        expect(
          (await resolveId("cloudflare:workers"))?.replaceAll("\\", "/"),
        ).toBe(stub.replaceAll("\\", "/"));
        expect((await resolveId("~own"))?.replaceAll("\\", "/")).toBe(
          own.replaceAll("\\", "/"),
        );
        expect((await resolveId("next"))?.replaceAll("\\", "/")).toBe(
          stub.replaceAll("\\", "/"),
        );
        // The `next` file does not capture `next/link`, and a package
        // replacement goes through the other resolvers.
        expect(await resolveId("next/link")).toBe("\0react");
      } finally {
        await server.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("createStorybookMain", () => {
  let dir: string;
  let stderr: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", undefined);
    dir = mkdtempSync(join(tmpdir(), "design-kit-main-"));
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns the default config", () => {
    expect(createStorybookMain()).toEqual({
      framework: "@storybook/react-vite",
      stories: ["../src/**/*.mdx", "../src/**/*.stories.@(ts|tsx)"],
      addons: [
        "@storybook/addon-docs",
        "@storybook/addon-a11y",
        "@storybook/addon-themes",
        "@storybook/addon-vitest",
        "storybook-addon-tag-badges",
      ],
      staticDirs: [],
      viteFinal: expect.any(Function),
    });
    expect(stderr).not.toHaveBeenCalled();
  });

  it("omits the themes addon without a dark mode", () => {
    const { addons } = createStorybookMain({ hasDarkMode: false });
    expect(addons).not.toContain("@storybook/addon-themes");
    expect(addons).toHaveLength(4);
  });

  it("applies the options", async () => {
    const main = createStorybookMain({
      stories: ["../lib/*.stories.tsx"],
      addons: ["@storybook/addon-a11y", "extra-addon"],
      staticDirs: ["../assets"],
      remove: ["codegen"],
    });
    expect(main.stories).toEqual(["../lib/*.stories.tsx"]);
    expect(main.staticDirs).toEqual(["../assets"]);
    expect((main.addons as string[]).slice(-2)).toEqual([
      "storybook-addon-tag-badges",
      "extra-addon",
    ]);
    const viteFinal = main.viteFinal as ReturnType<
      typeof createStorybookViteConfig
    >;
    expect(await viteFinal({ plugins: [plugin("codegen")] })).toEqual({
      plugins: [],
    });
  });

  it("prints the drift notice to stderr", () => {
    writeFileSync(join(dir, "design-kit.json"), '{ "kitVersion": "0.0.1" }');
    createStorybookMain();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining("npx --no design-kit update"),
    );
  });
});

describe("createStorybookPreview", () => {
  it("passes caller-provided theme addons and decorators through without importing addon-themes itself", () => {
    const fakeAddon = { name: "themes" };
    const preview = createStorybookPreview({
      addons: [fakeAddon],
      decorators: [mocks.themeDecorator],
    });
    expect(mocks.withThemeByClassName).not.toHaveBeenCalled();
    expect(preview.decorators).toEqual([mocks.themeDecorator]);
    expect(preview.parameters).toEqual({ a11y: { test: "error" } });
    expect(preview.tags).toEqual(["autodocs"]);
  });

  it("omits decorators when none are passed", () => {
    const preview = createStorybookPreview();
    expect(mocks.withThemeByClassName).not.toHaveBeenCalled();
    expect(preview).not.toHaveProperty("decorators");
    expect(preview.composed.initialGlobals).not.toHaveProperty("theme");
  });

  // Storybook uses only these annotations for a story from `preview.meta()`.
  it("gives factory stories the decorators, the a11y check, and the docs renderer", () => {
    const preview = createStorybookPreview({
      decorators: [mocks.themeDecorator],
    });
    const story = preview.meta({ component: () => null }).story();
    expect(story.meta.preview.composed).toBe(preview.composed);
    expect(preview.composed.decorators).toContain(mocks.themeDecorator);
    expect(preview.composed.parameters).toMatchObject({
      a11y: { test: "error" },
      docs: { renderer: expect.any(Function) },
    });
    expect(preview.composed.afterEach).not.toHaveLength(0);
    expect(preview.composed.tags).toContain("autodocs");
  });
});

describe("ContrastMatrix", () => {
  const text: ContrastPair = {
    foreground: "foreground",
    background: "card",
    use: "Card text",
  };
  const faint: ContrastPair = { ...text, foreground: "muted", use: "Hints" };
  const row = {
    foreground: "#111111",
    background: "#fefefe",
    minimum: 4.5,
  };

  it("renders a table per scope with a word for each result", () => {
    vi.mocked(measureContrast).mockReturnValue({
      rows: [
        { ...row, scope: "base", pair: text, ratio: 18.2, pass: true },
        { ...row, scope: "base", pair: faint, ratio: 4.499, pass: false },
        { ...row, scope: "dark", pair: text, ratio: 12, pass: true },
      ],
      disallowed: [],
    });
    const props = {
      css: ":root {}",
      pairs: [text, faint],
      scopes: { base: [":root"] },
    };
    const html = renderToStaticMarkup(createElement(ContrastMatrix, props));

    expect(measureContrast).toHaveBeenCalledWith({
      ...props,
      disallowed: undefined,
    });
    expect(html.match(/<table/g)).toHaveLength(2);
    expect(html.match(/<thead>/g)).toHaveLength(2);
    expect(html.match(/<th scope="col"/g)).toHaveLength(14);
    expect(html).toContain("color:#111111;background-color:#fefefe");
    expect(html).toContain("<code>foreground</code>");
    expect(html).toContain("4.49:1");
    expect(html).toContain("4.5:1");
    expect(html.match(/>Pass</g)).toHaveLength(2);
    expect(html.match(/>Fail</g)).toHaveLength(1);
    expect(html).not.toContain("Do not use");
  });

  it("lists disallowed pairs with their reason", () => {
    const pair = {
      foreground: "border",
      background: "card",
      reason: "Too faint",
    };
    vi.mocked(measureContrast).mockReturnValue({
      rows: [],
      disallowed: [{ scope: "base", pair, ratio: 1.26 }],
    });
    const html = renderToStaticMarkup(
      createElement(ContrastMatrix, { css: "", pairs: [], disallowed: [pair] }),
    );
    expect(html).toMatch(/<caption[^>]*>Do not use<\/caption>/);
    expect(html).toContain("Too faint");
    expect(html).toContain("1.26:1");
  });
});

describe("ScaleSpecimens", () => {
  const token = (
    scale: ThemeScaleToken["scale"],
    name: string,
    value: string,
    companions: Record<string, string> = {},
  ): ThemeScaleToken => ({
    scale,
    name,
    token: name ? `${scale}-${name}` : scale,
    value,
    companions,
  });
  const render = (props: Partial<Parameters<typeof ScaleSpecimens>[0]> = {}) =>
    renderToStaticMarkup(createElement(ScaleSpecimens, { css: "", ...props }));

  beforeEach(() => {
    vi.mocked(parseTheme).mockReturnValue({
      scopes: { base: {} },
      scales: [
        token("radius", "lg", "var(--radius)"),
        token("text", "section", "2rem", { "line-height": "1.15" }),
        token("spacing", "", "0.25rem"),
        token("font-weight", "heavy", "850"),
        token("breakpoint", "wide", "90rem"),
      ],
    });
    vi.mocked(resolveToken).mockReturnValue("0.5rem");
  });

  it("renders every declared scale", () => {
    const html = render({ sampleText: "Hello" });
    expect(html.match(/<table/g)).toHaveLength(5);
    expect(html).toContain('style="font-size:2rem;line-height:1.15">Hello<');
    expect(html).toContain('style="font-weight:850">Hello<');
    expect(html).toContain("width:0.25rem");
    expect(html).toContain("<code>text-section</code>");
  });

  it("shows the value as written and draws the resolved value", () => {
    const html = render({ scales: ["radius"] });
    expect(resolveToken).toHaveBeenCalledWith(
      expect.anything(),
      "base",
      "radius-lg",
    );
    expect(html).toContain("<code>var(--radius)</code>");
    expect(html).toContain("border-radius:0.5rem");
  });

  it("leaves a reference it cannot resolve to the browser", () => {
    vi.mocked(resolveToken).mockImplementation(() => {
      throw new Error("--radius is missing");
    });
    expect(render({ scales: ["radius"] })).toContain(
      "border-radius:var(--radius)",
    );
  });

  it("shows no sample for breakpoints", () => {
    const html = render({ scales: ["breakpoint"] });
    expect(html).toContain("90rem");
    expect(html).not.toContain("Sample");
  });

  it("skips a scale that the CSS does not declare", () => {
    vi.mocked(parseTheme).mockReturnValue({
      scopes: { base: {} },
      scales: [token("text", "section", "2rem")],
    });
    expect(
      render({ scales: ["text", "radius"] }).match(/<table/g),
    ).toHaveLength(1);
    expect(render({ scales: ["radius"] })).not.toContain("<table");
  });
});

describe("single-theme type safety", () => {
  it("does not import @storybook/addon-themes in src/storybook/config.ts", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const source = readFileSync(
      resolve(import.meta.dirname, "../../src/storybook/config.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/from\s+["']@storybook\/addon-themes["']/);
  });
});
