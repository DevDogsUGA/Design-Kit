import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { Decorator } from "@storybook/react-vite";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { create, themes } from "storybook/theming/create";
import {
  build,
  createServer,
  type Plugin,
  type PluginOption,
  type Rolldown,
  type UserConfig,
} from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type AgentationDecoratorOptions,
  ContrastMatrix,
  createAgentationDecorator,
  createNextStorybookAliases,
  createStorybookMain,
  createStorybookPreview,
  createStorybookViteConfig,
  filterCloudflarePlugins,
  registerTagBadges,
  ScaleSpecimens,
  tagBadgeConfig,
} from "../../src/storybook/index";
import pkg from "../../package.json";
import Link, { type LinkProps } from "../../src/storybook/next-link";
import * as navigation from "../../src/storybook/next-navigation";
import {
  bundleFramePlugin,
  reviewFramePlugin,
} from "../../src/storybook/review-plugin";
import { isPageOrigin } from "../../src/storybook/review-settings";
import { toViteAlias } from "../../src/storybook/vite";
import { measureContrast } from "../../src/theme/contrast";
import { parseTheme, resolveToken } from "../../src/theme/parse";
import type { ContrastPair, ThemeScaleToken } from "../../src/theme/types";
import { fakeHooks, MemoryStorage } from "./fake-hooks";

const mocks = vi.hoisted(() => ({
  setConfig: vi.fn(),
  themeDecorator: vi.fn(),
  withThemeByClassName: vi.fn(),
}));

vi.mock("react", async (importOriginal) =>
  (await import("./fake-hooks")).mockReact(await importOriginal()),
);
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
  it("adds the review script only when the review command starts Storybook", async () => {
    const names = async () => {
      const config = await createStorybookViteConfig()({ plugins: [] });
      return JSON.stringify(config.plugins);
    };
    expect(await names()).not.toContain("design-kit:review-frame");
    vi.stubEnv("DESIGN_KIT_REVIEW_ORIGIN", "http://127.0.0.1:4400");
    try {
      expect(await names()).not.toContain("design-kit:review-frame");
      // Vitest sets this for story tests, and also for this test.
      vi.stubEnv("VITEST", "");
      expect(await names()).toContain("design-kit:review-frame");
      vi.stubEnv("DESIGN_KIT_REVIEW_ORIGIN", "https://example.com");
      await expect(names()).rejects.toThrow("loopback");
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("adds the script of a bundle only when the bundle command builds", async () => {
    const plugins = async () =>
      (await createStorybookViteConfig()({ plugins: [] })).plugins;
    expect(await plugins()).toEqual([]);
    vi.stubEnv("DESIGN_KIT_BUNDLE_ORIGIN", "own");
    try {
      // Vitest sets this for story tests, and also for this test.
      expect(await plugins()).toEqual([]);
      vi.stubEnv("VITEST", "");
      expect(await plugins()).toMatchObject([
        { name: "design-kit:bundle-frame", apply: "build" },
        { name: "design-kit:bundle-scripts", apply: "build" },
      ]);
      vi.stubEnv("DESIGN_KIT_BUNDLE_ORIGIN", "*");
      await expect(plugins()).rejects.toThrow("must be");
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each([
    ["*", false],
    ["null", false],
    ["https://example.com/", false],
    ["https://example.com/pr/12", false],
    ["https://user@example.com", false],
    ["HTTPS://example.com", false],
    ["https://*.example.com", false],
    ["file:///x", false],
    ["javascript:alert(1)", false],
    ["https://a.com,https://b.com", false],
    ["https://example.com", true],
    ["http://127.0.0.1:4500", true],
  ])("takes %s as the origin of a page: %s", (origin, expected) => {
    expect(isPageOrigin(origin)).toBe(expected);
    if (!expected) expect(() => bundleFramePlugin(origin)).toThrow("must be");
  });
  it.each([
    ["own", "startReviewFrame(location.origin)"],
    [
      "https://example.com",
      /startReviewFrame\([`"']https:\/\/example\.com[`"']\)/,
    ],
  ])(
    "puts the script into the page of a build for %s",
    async (origin, call) => {
      const root = mkdtempSync(join(tmpdir(), "design-kit-bundle-"));
      try {
        writeFileSync(
          join(root, "index.html"),
          "<html><head><script>before()</script></head><body></body></html>",
        );
        writeFileSync(
          join(root, "frame.js"),
          "export const startReviewFrame = (...all) => console.log(all);",
        );
        const result = await build({
          root,
          configFile: false,
          logLevel: "silent",
          build: { write: false, minify: false, modulePreload: false },
          resolve: {
            alias: {
              "@devdogsuga/design-kit/storybook/review-frame": join(
                root,
                "frame.js",
              ),
            },
          },
          plugins: [bundleFramePlugin(origin)],
        });
        const [output] = Array.isArray(result) ? result : [result];
        if (!output || !("output" in output)) throw new Error("No output.");
        const texts = output.output.map((file) =>
          file.type === "chunk" ? file.code : String(file.source),
        );
        const page = texts.find((text) => text.includes("<html>")) ?? "";
        expect(page).toContain(
          `<meta name="design-kit-bundle" content="${origin}">`,
        );
        // React Grab fails on a hook without a value, so this comes before it.
        // A script of the app can read the storage.
        const order = [
          '["localStorage", "sessionStorage"]',
          "before()",
          "delete window.__REACT_DEVTOOLS_GLOBAL_HOOK__",
          '<script type="module"',
        ].map((part) => page.indexOf(part));
        expect(order).not.toContain(-1);
        expect(order).toEqual(order.toSorted((a, b) => a - b));
        expect(texts.join("\n")).toMatch(call);
      } finally {
        rmSync(root, { recursive: true });
      }
    },
  );
  it("does not watch the files that the studio writes", async () => {
    const root = mkdtempSync(join(tmpdir(), "design-kit-watch-"));
    const server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false },
      plugins: [
        {
          ...reviewFramePlugin("http://127.0.0.1:4400"),
          // The entries of the kit do not exist in this folder.
          configureServer: undefined,
        },
      ],
    });
    try {
      const seen = new Set<string>();
      server.watcher.on("all", (_, file) => seen.add(relative(root, file)));
      mkdirSync(join(root, ".design-kit"));
      mkdirSync(join(root, "design-approvals"));
      // The watcher may start late, so this writes until it sees a file.
      await vi.waitFor(() => {
        const text = String(performance.now());
        writeFileSync(join(root, ".design-kit/review.json"), text);
        writeFileSync(join(root, "design-approvals/ui-button.json"), text);
        writeFileSync(join(root, "design-review.json"), text);
        writeFileSync(join(root, "last.css"), text);
        expect(seen).toContain("last.css");
      }, 20_000);
      expect([...seen]).toEqual(["last.css"]);
    } finally {
      await server.close();
      rmSync(root, { recursive: true });
    }
  });
  describe("a new file that takes over an import", () => {
    /** Vite with a watcher that sees nothing, and pages like the previews. */
    async function start() {
      const root = mkdtempSync(join(tmpdir(), "design-kit-pages-"));
      const write = (name: string, text: string) => {
        mkdirSync(dirname(join(root, name)), { recursive: true });
        writeFileSync(join(root, name), text);
      };
      write("src/foo.js", 'import { color } from "./palette"; color;');
      write("src/palette/index.js", 'export const color = "red";');
      write("src/other.js", "export {};");
      // A file from just before the first page looks new to the second one.
      const before = new Date(Date.now() - 60_000);
      for (const name of readdirSync(root, {
        recursive: true,
        encoding: "utf8",
      }))
        utimesSync(join(root, name), before, before);
      const { config: _, ...frame } = reviewFramePlugin(
        "http://127.0.0.1:4400",
      );
      const server = await createServer({
        root,
        configFile: false,
        logLevel: "silent",
        optimizeDeps: { noDiscovery: true },
        server: {
          middlewareMode: true,
          ws: false,
          // Without a watcher, Vite's resolver has no cache.
          watch: { usePolling: true, interval: 100_000 },
        },
        plugins: [
          frame,
          {
            name: "another-folder-first",
            enforce: "pre",
            resolveId(id) {
              const file = join(root, "first/palette.js");
              return id === "./palette" && existsSync(file) ? file : undefined;
            },
          },
        ],
      });
      const sent = vi.spyOn(server.ws, "send");
      return {
        ...{ root, write },
        /** The number of the page, and the file that its import leads to. */
        async open() {
          const html = await server.transformIndexHtml("/", "<head></head>");
          const result = await server.transformRequest("/src/foo.js");
          await server.transformRequest("/src/other.js");
          return [
            Number(html.match(/design-kit-page="(\d+)"/)?.[1]),
            result?.code.match(/"\/([^"?]*palette[^"?]*)/)?.[1],
          ];
        },
        /** What the pages hear when Vite sees the file. */
        async see(event: "add" | "unlink", name: string): Promise<unknown> {
          sent.mockClear();
          server.watcher.emit("all", event, join(root, name));
          // Vite resolves the imports again first. Nothing may also be right.
          for (let ms = 0; ms < 300 && !sent.mock.lastCall; ms += 10)
            await new Promise((done) => setTimeout(done, 10));
          return sent.mock.lastCall?.[1];
        },
        async stop() {
          await server.close();
          rmSync(root, { recursive: true });
        },
      };
    }
    it("shows in every new page, also before Vite sees the file", async () => {
      const app = await start();
      try {
        expect(await app.open()).toEqual([1, "src/palette/index.js"]);
        app.write("src/palette.js", 'export const color = "blue";');
        // The plugin allows 100 ms between the clocks of files and pages.
        await new Promise((done) => setTimeout(done, 150));
        expect(await app.open()).toEqual([2, "src/palette.js"]);
        // Only the page from before it is old, also when a third one opened.
        await app.open();
        const urls = expect.arrayContaining(["/src/palette/index.js"]);
        expect(await app.see("add", "src/palette.js")).toEqual({
          urls,
          page: 2,
        });
        rmSync(join(app.root, "src/palette.js"));
        expect(await app.open()).toEqual([4, "src/palette/index.js"]);
        expect(await app.see("unlink", "src/palette.js")).toEqual({
          urls: ["/src/palette.js"],
          page: 4,
        });
      } finally {
        await app.stop();
      }
    });
    it("opens the pages again that have the other file", async () => {
      const app = await start();
      try {
        await app.open();
        app.write("src/palette.ts", 'export const color = "blue";');
        expect(await app.see("add", "src/palette.ts")).toEqual({
          urls: ["/src/palette/index.js"],
          page: 2,
        });
        // No import can lead to it instead of a file that is loaded.
        app.write("src/unrelated.js", "");
        expect(await app.see("add", "src/unrelated.js")).toBeUndefined();
        // Such as the file of an editor that saves with a new name.
        app.write("src/.other.js.tmp", "");
        expect(await app.see("add", "src/.other.js.tmp")).toBeUndefined();
      } finally {
        await app.stop();
      }
    });
    it("is not the same as a saved file that Vite sees as added", async () => {
      const app = await start();
      try {
        await app.open();
        await app.open();
        const name = "src/palette/index.js";
        app.write(name, 'export const color = "pink";');
        const urls = ["/src/palette/index.js"];
        expect(await app.see("add", name)).toEqual({ urls, page: 3 });
        await app.open();
        expect(await app.see("add", name)).toEqual({ urls, page: 3 });
      } finally {
        await app.stop();
      }
    });
    it("tells no page about a file that only has the same name", async () => {
      const app = await start();
      try {
        await app.open();
        for (const name of [
          "src/unrelated/palette.test.js",
          "src/palette.d.ts",
        ]) {
          app.write(name, "export {};");
          expect(await app.see("add", name)).toBeUndefined();
        }
        // The one that wins the import still counts after them.
        app.write("src/palette.js", 'export const color = "blue";');
        expect(await app.see("add", "src/palette.js")).toEqual({
          urls: ["/src/palette/index.js"],
          page: 2,
        });
      } finally {
        await app.stop();
      }
    });
    it("counts too when it is in a folder that no page has used", async () => {
      const app = await start();
      try {
        expect(await app.open()).toEqual([1, "src/palette/index.js"]);
        app.write("first/palette.js", 'export const color = "blue";');
        expect(await app.see("add", "first/palette.js")).toEqual({
          urls: ["/src/palette/index.js"],
          page: 2,
        });
        expect(await app.open()).toEqual([2, "first/palette.js"]);
      } finally {
        await app.stop();
      }
    });
  });
  it("replaces the plugins and keeps every other key", async () => {
    const config = {
      base: "/docs/",
      plugins: [plugin("vinext"), plugin("vite:react")],
      resolve: { alias: { "~": "/src" } },
    };
    const result = await createStorybookViteConfig()(config);
    expect(result).toEqual({
      ...config,
      plugins: [{ name: "vite:react" }],
      resolve: { alias: { "~": "/src" }, tsconfigPaths: true },
    });
    expect(config.plugins).toHaveLength(2);
  });

  it("resolves the tsconfig paths itself only in place of vinext", async () => {
    const resolveOf = async (name: string, resolve?: UserConfig["resolve"]) =>
      (
        await createStorybookViteConfig()({
          plugins: [Promise.resolve([plugin(name)])],
          resolve,
        })
      ).resolve;
    expect(await resolveOf("vinext:config")).toEqual({ tsconfigPaths: true });
    expect(await resolveOf("vinext", { tsconfigPaths: false })).toEqual({
      tsconfigPaths: false,
    });
    expect(await resolveOf("vite:react")).toBeUndefined();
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

describe("createNextStorybookAliases", () => {
  const aliases = createNextStorybookAliases();

  it("replaces each module with a package entry that exists", () => {
    expect(aliases).toEqual({
      "next/link": "@devdogsuga/design-kit/storybook/next-link",
      "next/navigation": "@devdogsuga/design-kit/storybook/next-navigation",
    });
    for (const target of Object.values(aliases)) {
      expect(pkg.exports).toHaveProperty([
        target.replace("@devdogsuga/design-kit", "."),
      ]);
    }
  });

  // `createStorybookTestProject` passes the same entries through `toViteAlias`.
  it.each([
    ["viteFinal", { alias: aliases }, undefined],
    ["resolve.alias", {}, { alias: Object.entries(aliases).map(toViteAlias) }],
  ])("resolves through %s", async (_name, options, resolve) => {
    const config = await createStorybookViteConfig(options)({
      configFile: false,
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, ws: false, watch: null },
      resolve,
      plugins: [
        {
          name: "echo",
          enforce: "pre",
          resolveId: (id) => `\0${id}`,
        },
      ],
    });
    const server = await createServer(config);
    try {
      const { pluginContainer } = server.environments.client;
      const resolveId = async (id: string) =>
        (await pluginContainer.resolveId(id))?.id;
      for (const [find, target] of Object.entries(aliases)) {
        expect(await resolveId(find)).toBe(`\0${target}`);
      }
      for (const id of ["next", "next/image", "next/link.js", "next/links"]) {
        expect(await resolveId(id)).toBe(`\0${id}`);
      }
    } finally {
      await server.close();
    }
  });
});

describe("next/link stub", () => {
  const render = (props: LinkProps) =>
    renderToStaticMarkup(createElement(Link, props, "Home"));

  it("passes anchor props through", () => {
    expect(
      render({ href: "/events?tab=1#top", className: "nav", target: "_blank" }),
    ).toBe('<a href="/events?tab=1#top" class="nav" target="_blank">Home</a>');
  });

  it("passes the ref on", () => {
    const ref = createRef<HTMLAnchorElement>();
    expect(Link({ href: "/", ref }).props).toMatchObject({ ref });
  });

  it.each<[LinkProps["href"], string]>([
    [{ pathname: "/events" }, "/events"],
    [{ pathname: "/events", hash: "top" }, "/events#top"],
    [
      { pathname: "/events", query: "?tab=1", hash: "#top" },
      "/events?tab=1#top",
    ],
    [
      { pathname: "/events", query: { tag: ["a", "b c"], page: 2, on: true } },
      "/events?tag=a&amp;tag=b+c&amp;page=2&amp;on=true",
    ],
    [{ query: { q: null } }, "?q="],
    [{ pathname: null, query: {}, hash: null }, ""],
    [{}, ""],
    [{ pathname: "/a#b", query: { q: "x" } }, "/a%23b?q=x"],
    [{ pathname: "/a?b#c?d" }, "/a%3Fb%23c%3Fd"],
    [{ pathname: "/a", search: "?q=z" }, "/a?q=z"],
    [{ pathname: "/a", search: "q=z", hash: "top" }, "/a?q=z#top"],
    [{ pathname: "/a", search: "?q=a#b" }, "/a?q=a%23b"],
    [{ pathname: "/a", search: "?q=z", query: { q: "x" } }, "/a?q=z"],
    [
      { protocol: "https:", host: "example.org", pathname: "/docs" },
      "https://example.org/docs",
    ],
    [
      { protocol: "https", hostname: "example.org", port: 8080, pathname: "a" },
      "https://example.org:8080/a",
    ],
    [
      { protocol: "http:", host: "example.org:81", hostname: "no", port: 1 },
      "http://example.org:81",
    ],
    [{ protocol: "http:", hostname: "::1", port: "3000" }, "http://[::1]:3000"],
    [
      { protocol: "https:", auth: "me:p@ss", host: "example.org" },
      "https://me:p%40ss@example.org",
    ],
    [{ host: "example.org", pathname: "/docs" }, "//example.org/docs"],
    [{ protocol: "", host: "", search: "", pathname: "/docs" }, "/docs"],
    [
      { protocol: "app:", slashes: true, host: "example.org", pathname: "a" },
      "app://example.org/a",
    ],
    [
      { protocol: "mailto:", pathname: "a@example.org" },
      "mailto:a@example.org",
    ],
    [
      new URL("https://example.org/docs?q=z#top"),
      "https://example.org/docs?q=z#top",
    ],
  ])("formats %j", (href, expected) => {
    expect(render({ href })).toBe(`<a href="${expected}">Home</a>`);
  });

  it("leaves a string href as written", () => {
    expect(render({ href: "/a#b?q=x" })).toBe('<a href="/a#b?q=x">Home</a>');
  });

  it.each<[LinkProps["as"], string]>([
    ["/users/7", "/users/7"],
    [{ pathname: "/users/7", query: { tab: "x" } }, "/users/7?tab=x"],
    [undefined, "/users/[id]?q=x"],
    ["", "/users/[id]?q=x"],
  ])("renders as=%j in place of href", (as, expected) => {
    const href = { pathname: "/users/[id]", query: { q: "x" } };
    expect(render({ href, as })).toBe(`<a href="${expected}">Home</a>`);
  });

  it("drops the Next.js props without a React warning", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        render({
          href: "/",
          prefetch: false,
          replace: true,
          scroll: false,
          shallow: true,
          passHref: true,
          legacyBehavior: false,
          locale: "en",
          onNavigate: () => {},
          as: "/home",
          unstable_dynamicOnHover: true,
          transitionTypes: ["slide"],
        }),
      ).toBe('<a href="/home">Home</a>');
      expect(
        render({
          href: "/",
          unstable_dynamicOnHover: false,
          transitionTypes: "slide",
        }),
      ).toBe('<a href="/">Home</a>');
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});

describe("next/navigation stub", () => {
  it("returns a value that a component can read from every hook", () => {
    expect(navigation.usePathname()).toBe("/");
    expect(navigation.useSearchParams()).toBeInstanceOf(URLSearchParams);
    expect(navigation.useSearchParams().get("tab")).toBeNull();
    expect(navigation.useParams()).toEqual({});
    expect(navigation.useSelectedLayoutSegment()).toBeNull();
    expect(navigation.useSelectedLayoutSegments()).toEqual([]);
  });

  it("returns a router whose methods do nothing", () => {
    const router = navigation.useRouter();
    expect(Object.keys(router)).toEqual([
      "push",
      "replace",
      "refresh",
      "back",
      "forward",
      "prefetch",
    ]);
    expect(router.push("/events")).toBeUndefined();
    expect(router.refresh()).toBeUndefined();
  });

  // A new object on each render would run an effect that depends on it forever.
  it("returns the same object on every call", () => {
    expect(navigation.useRouter()).toBe(navigation.useRouter());
    expect(navigation.useSearchParams()).toBe(navigation.useSearchParams());
    expect(navigation.useParams()).toBe(navigation.useParams());
    expect(navigation.useSelectedLayoutSegments()).toBe(
      navigation.useSelectedLayoutSegments(),
    );
  });

  // Every story shares these objects, so one story must not change them.
  it("refuses to change the objects that stories share", () => {
    const router = navigation.useRouter();
    const { push } = router;
    expect(() => {
      router.push = () => {};
    }).toThrow(TypeError);
    expect(navigation.useRouter().push).toBe(push);

    const params = navigation.useParams();
    expect(() => {
      params.id = "7";
    }).toThrow(TypeError);
    expect(navigation.useParams()).toEqual({});

    const segments = navigation.useSelectedLayoutSegments();
    expect(() => segments.push("events")).toThrow(TypeError);
    expect(navigation.useSelectedLayoutSegments()).toEqual([]);

    const searchParams = navigation.useSearchParams();
    expect(() => {
      searchParams.get = () => "7";
    }).toThrow(TypeError);
    expect(navigation.useSearchParams().get("id")).toBeNull();
  });

  it("copies search params and refuses to change them", () => {
    const params = new navigation.ReadonlyURLSearchParams("tab=1&tab=2");
    expect(params.getAll("tab")).toEqual(["1", "2"]);
    expect(new URLSearchParams(params).toString()).toBe("tab=1&tab=2");
    for (const method of ["append", "delete", "set", "sort"] as const) {
      expect(() => params[method]()).toThrow("read-only");
    }
  });

  it("throws an error that names the call", () => {
    expect(() => navigation.redirect("/login")).toThrow('redirect("/login")');
    expect(() => navigation.permanentRedirect("/new")).toThrow(
      'permanentRedirect("/new")',
    );
    expect(() => navigation.notFound()).toThrow("notFound()");
  });
});

describe("browser bundles", () => {
  const source = (file: string) =>
    join(import.meta.dirname, "../../src/storybook", file).replaceAll(
      "\\",
      "/",
    );

  /** Bundles `code` without its packages, as Storybook does for a page. */
  async function bundle(code: string) {
    const dir = mkdtempSync(join(tmpdir(), "design-kit-bundle-"));
    try {
      const entry = join(dir, "entry.js");
      writeFileSync(entry, code);
      const result = (await build({
        root: dir,
        configFile: false,
        logLevel: "silent",
        build: {
          write: false,
          // Drops the comments, which the checks below would match.
          minify: true,
          lib: { entry, formats: ["es"] },
          rolldownOptions: {
            external: (id) => !id.startsWith(".") && !isAbsolute(id),
          },
        },
      })) as Rolldown.RolldownOutput[];
      const chunks = result
        .flatMap(({ output }) => output)
        .filter((file) => file.type === "chunk");
      return {
        code: chunks.map((chunk) => chunk.code).join("\n"),
        imports: chunks.flatMap((chunk) => chunk.imports),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("keeps only the badges in a tagBadgeConfig import", async () => {
    const { code, imports } = await bundle(
      `export { tagBadgeConfig } from "${source("index.ts")}";`,
    );
    expect(imports).toEqual([]);
    expect(code).toContain("No decision yet");
    expect(code).not.toMatch(
      /react|postcss|next\/|URLSearchParams|process|theming|agentation/i,
    );
  });

  // Vite resolves only a literal, and replaces it if the peer is missing.
  it("loads agentation with a literal dynamic import", async () => {
    const { code, imports } = await bundle(
      `export * from "${source("agentation.tsx")}";`,
    );
    expect(code).toMatch(/import\([`"']agentation[`"']\)/);
    expect(imports).not.toContain("agentation");
  });

  it("loads the theme values without Emotion in a preview", async () => {
    const { imports } = await bundle(
      `export { createStorybookPreview } from "${source("index.ts")}";`,
    );
    expect(imports.filter((id) => id.startsWith("storybook/"))).toEqual([
      "storybook/theming/create",
    ]);
  });

  // `docsBackground` calls `create`, which must come from the same entry.
  it("imports create and themes from the theme values entry and no node: module", async () => {
    const { code, imports } = await bundle(
      `export { createStorybookPreview } from "${source("index.ts")}";`,
    );
    expect(imports.filter((id) => id.startsWith("storybook/"))).toEqual([
      "storybook/theming/create",
    ]);
    expect(imports).not.toContain("storybook/theming");
    expect(imports.filter((id) => id.startsWith("node:"))).toEqual([]);
    expect(code).not.toMatch(/["'`]node:/);
    expect(code).toMatch(/\bcreate\b/);
  });

  it("keeps React and the stubs out of the alias helper", async () => {
    const { code, imports } = await bundle(
      `export { createNextStorybookAliases } from "${source("index.ts")}";`,
    );
    expect(imports).toEqual([]);
    expect(code).not.toMatch(/URLSearchParams|process/);
  });

  it.each([
    ["next-link.tsx", ["react/jsx-runtime"]],
    ["next-navigation.ts", []],
  ])("loads %s without process or a node: module", async (file, expected) => {
    const { code, imports } = await bundle(
      `export * from "${source(file)}"; export * as all from "${source(file)}";`,
    );
    // Vitest sets NODE_ENV to "test", which selects React's dev runtime.
    expect(
      imports.map((id) => id.replace("jsx-dev-runtime", "jsx-runtime")),
    ).toEqual(expected);
    expect(code).not.toMatch(/\bprocess\b|node:/);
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

  it.each([
    [["dark"], false],
    [["light"], false],
    [["light", "dark"], true],
    [["dark", "light"], true],
  ] as const)(
    "reads the themes addon from colorSchemes: %j",
    (colorSchemes, expected) => {
      // `colorSchemes` wins over the older option.
      for (const hasDarkMode of [undefined, !expected]) {
        const { addons } = createStorybookMain({ colorSchemes, hasDarkMode });
        expect((addons as string[]).includes("@storybook/addon-themes")).toBe(
          expected,
        );
      }
    },
  );

  it("turns telemetry off only when asked", () => {
    expect(createStorybookMain({ disableTelemetry: true }).core).toEqual({
      disableTelemetry: true,
    });
    expect(createStorybookMain({ disableTelemetry: false })).not.toHaveProperty(
      "core",
    );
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

  describe("deprecated options", () => {
    const write = (file: string, text: string) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    };
    beforeEach(() => {
      write(
        ".storybook/preview.ts",
        'import { createStorybookPreview } from "@devdogsuga/design-kit/storybook";\nexport default createStorybookPreview({ annotations: true });\n',
      );
      write(
        "src/a.tsx",
        'import { PrototypeCanvas } from "@devdogsuga/design-kit/prototype";\n',
      );
      write(
        "src/b.tsx",
        'import { PrototypeCanvas } from "@devdogsuga/design-kit/prototype";\n',
      );
    });

    it("get one warning each when Storybook starts in development", () => {
      vi.stubEnv("NODE_ENV", "development");
      createStorybookMain();
      const texts = stderr.mock.calls.map((call: unknown[]) => String(call[0]));
      expect(texts).toHaveLength(2);
      expect(texts[0]).toContain("annotations");
      expect(texts[0]).toContain(".storybook/preview.ts");
      expect(texts[1]).toContain("PrototypeCanvas");
      expect(texts[1]).toContain("src/a.tsx, src/b.tsx");
      for (const text of texts)
        expect(text).toContain("npx --no -- design-kit review");
      // Storybook can load its config more than once.
      createStorybookMain();
      expect(stderr).toHaveBeenCalledTimes(2);
    });

    it.each(["production", "test", undefined])(
      "get no warning when NODE_ENV is %s",
      (mode) => {
        vi.stubEnv("NODE_ENV", mode);
        createStorybookMain();
        expect(stderr).not.toHaveBeenCalled();
      },
    );
  });

  it("prints the drift notice to stderr", () => {
    writeFileSync(join(dir, "design-kit.json"), '{ "kitVersion": "0.0.1" }');
    createStorybookMain();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining("npx --no -- design-kit update"),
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

  it("gives a dark-only app the dark docs theme", () => {
    const preview = createStorybookPreview({
      colorSchemes: ["dark"],
      parameters: { docs: { toc: true }, layout: "centered" },
    });
    expect(preview.parameters).toEqual({
      a11y: { test: "error" },
      docs: { theme: themes.dark, toc: true },
      layout: "centered",
    });
    // Storybook reads the composed parameters, which keep the docs renderer.
    expect(preview.composed.parameters).toMatchObject({
      docs: {
        renderer: expect.any(Function),
        theme: { base: "dark" },
        toc: true,
      },
    });
    expect(
      createStorybookPreview({ colorSchemes: ["dark"] }).parameters,
    ).toMatchObject({ docs: { theme: themes.dark } });
  });

  it("keeps a docs theme that the caller sets", () => {
    const theme = { ...themes.dark, appBg: "#000" };
    const preview = createStorybookPreview({
      colorSchemes: ["dark"],
      parameters: { docs: { theme } },
    });
    expect(preview.parameters).toMatchObject({ docs: { theme } });
  });

  it.each([undefined, ["light"], ["light", "dark"]] as const)(
    "sets no docs theme for colorSchemes: %j",
    (colorSchemes) => {
      const { parameters } = createStorybookPreview({ colorSchemes });
      expect(parameters).toEqual({ a11y: { test: "error" } });
    },
  );

  describe("docsBackground", () => {
    it("gives a dark-only app a dark docs theme with that background", () => {
      const preview = createStorybookPreview({
        colorSchemes: ["dark"],
        docsBackground: "#101010",
        parameters: { docs: { toc: true } },
      });
      expect(preview.parameters).toEqual({
        a11y: { test: "error" },
        docs: {
          theme: create({ base: "dark", appContentBg: "#101010" }),
          toc: true,
        },
      });
      expect(preview.parameters).toMatchObject({
        docs: { theme: { base: "dark", appContentBg: "#101010" } },
      });
      expect(preview.composed.parameters).toMatchObject({
        docs: {
          renderer: expect.any(Function),
          theme: { base: "dark", appContentBg: "#101010" },
        },
      });
    });

    it.each([undefined, ["light"], ["light", "dark"]] as const)(
      "gives colorSchemes %j a light docs theme with that background",
      (colorSchemes) => {
        const { parameters } = createStorybookPreview({
          colorSchemes,
          docsBackground: "#fafafa",
        });
        expect(parameters).toEqual({
          a11y: { test: "error" },
          docs: { theme: create({ base: "light", appContentBg: "#fafafa" }) },
        });
        expect(parameters).toMatchObject({
          docs: { theme: { base: "light", appContentBg: "#fafafa" } },
        });
      },
    );

    it("trims the color", () => {
      const { parameters } = createStorybookPreview({
        docsBackground: "  #101010\n",
      });
      expect(parameters).toMatchObject({
        docs: { theme: { appContentBg: "#101010" } },
      });
    });

    it.each(["", "   "])("treats %j as no background", (docsBackground) => {
      expect(createStorybookPreview({ docsBackground }).parameters).toEqual({
        a11y: { test: "error" },
      });
      expect(
        createStorybookPreview({ colorSchemes: ["dark"], docsBackground })
          .parameters,
      ).toEqual({ a11y: { test: "error" }, docs: { theme: themes.dark } });
    });

    it.each([undefined, ["dark"], ["light"]] as const)(
      "keeps a docs theme that the caller sets with colorSchemes %j",
      (colorSchemes) => {
        const theme = { ...themes.light, appContentBg: "#123456" };
        const { parameters } = createStorybookPreview({
          colorSchemes,
          docsBackground: "#101010",
          parameters: { docs: { theme, toc: true } },
        });
        expect(parameters).toEqual({
          a11y: { test: "error" },
          docs: { theme, toc: true },
        });
      },
    );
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

describe("createAgentationDecorator", () => {
  const Story = () => createElement("p", null, "Story");
  const Agentation = vi.fn((props: Record<string, unknown>) =>
    createElement("output", null, Object.keys(props).join()),
  );
  const frame = '<div id="app"><p>Story</p></div>';
  const story = { viewMode: "story", id: "button--primary" };
  type Wrap = ReturnType<typeof createAgentationDecorator>;
  const lastDecorator = (annotations: boolean | AgentationDecoratorOptions) =>
    (
      createStorybookPreview({
        decorators: [mocks.themeDecorator],
        annotations,
      }).decorators as Wrap[]
    ).at(-1)!;

  beforeEach(() => {
    fakeHooks.start();
    visit("button--primary");
    vi.stubGlobal("localStorage", new MemoryStorage());
  });
  afterEach(() => {
    fakeHooks.stop();
    vi.unstubAllGlobals();
  });

  const PATH = "/iframe.html";
  function visit(storyId: string) {
    const location = { pathname: PATH, search: `?id=${storyId}` };
    const window: Record<string, unknown> = { location };
    window.parent = window;
    vi.stubGlobal("window", window);
  }

  /** Renders until the toolbar has loaded and the storage is ready. */
  async function mount(
    decorator: Wrap,
    { unmount = false, id = story.id } = {},
  ) {
    const render = () => fakeHooks.render(decorator(Story, { ...story, id }));
    const first = render();
    fakeHooks.runEffects();
    if (unmount) fakeHooks.unmount();
    // Every pending promise callback runs before this one.
    await new Promise((resolve) => setImmediate(resolve));
    render();
    if (!unmount) fakeHooks.runEffects();
    return { first, second: render() };
  }

  it("is a Storybook decorator", () => {
    const decorator: Decorator = createAgentationDecorator();
    expect(decorator).toBeTypeOf("function");
  });

  it.each([
    ["outside dev mode", false, story],
    ["on a docs page", true, { viewMode: "docs" }],
    ["without a view mode", true, {}],
    ["without a context", true, undefined],
  ])("returns only the story %s", (_name, isDev, context) => {
    const loadAgentation = vi.fn();
    const decorator = createAgentationDecorator({ isDev, loadAgentation });
    const element = decorator(Story, context);
    expect(element.type).toBe(Story);
    expect(renderToStaticMarkup(element)).toBe("<p>Story</p>");
    expect(fakeHooks.effects).toEqual([]);
    expect(loadAgentation).not.toHaveBeenCalled();
  });

  // Vitest runs with MODE === "test", so the default stays off in story tests
  // and never mounts the toolbar during accessibility checks.
  it("stays off in Vitest test mode by default", () => {
    const element = createAgentationDecorator()(Story, story);
    expect(element.type).toBe(Story);
    expect(renderToStaticMarkup(element)).toBe("<p>Story</p>");
  });

  it("adds the toolbar to the story once it loads", async () => {
    const onSubmit = vi.fn();
    const loadAgentation = vi.fn(async () => ({ Agentation }));
    const { first, second } = await mount(
      createAgentationDecorator({
        isDev: true,
        loadAgentation,
        endpoint: "http://localhost:4747",
        copyFormat: "source",
        copyToClipboard: false,
        onSubmit,
      }),
    );
    expect(first).toBe(frame);
    expect(loadAgentation).toHaveBeenCalledOnce();
    expect(second).toMatch(/^<div id="app"><p>Story<\/p><output>/);
    // The options that configure the decorator do not reach the toolbar.
    expect(Agentation.mock.lastCall![0]).toEqual({
      endpoint: "http://localhost:4747",
      copyFormat: "source",
      copyToClipboard: false,
      onSubmit,
    });
  });

  it("drops a toolbar that loads after the story unmounts", async () => {
    const loadAgentation = vi.fn(async () => ({ Agentation }));
    const { second } = await mount(
      createAgentationDecorator({ isDev: true, loadAgentation }),
      { unmount: true },
    );
    expect(loadAgentation).toHaveBeenCalledOnce();
    expect(second).toBe(frame);
  });

  it.each<[string, AgentationDecoratorOptions["loadAgentation"]]>([
    ["rejects", () => Promise.reject(new Error("Cannot find module"))],
    [
      "throws",
      () => {
        throw new Error("Cannot find module");
      },
    ],
    ["returns null", async () => null],
    ["has no Agentation export", async () => ({})],
  ])("keeps the story when the import %s", async (_name, loadAgentation) => {
    const { second } = await mount(
      createAgentationDecorator({ isDev: true, loadAgentation }),
    );
    expect(second).toBe(frame);
    expect(localStorage).toHaveLength(0);
  });

  describe("story storage", () => {
    const PINS = `feedback-annotations-${PATH}`;
    const SESSION = `agentation-session-${PATH}`;
    const ACTIVE = `design-kit:agentation-active:${PATH}`;
    const bucket = (id: string) => `design-kit:agentation-story:${PATH}:${id}`;
    /** What the toolbar finds in localStorage each time it renders. */
    let seen: (string | null)[];
    const decorator = createAgentationDecorator({
      isDev: true,
      loadAgentation: async () => ({
        Agentation: () => {
          seen.push(localStorage.getItem(PINS));
          return createElement("output");
        },
      }),
    });
    const render = (id: string) =>
      fakeHooks.render(decorator(Story, { viewMode: "story", id }));
    beforeEach(() => {
      seen = [];
    });

    it("gives each story its own pins across page loads", async () => {
      await mount(decorator, { id: "button--primary" });
      expect(localStorage.getItem(ACTIVE)).toBe("button--primary");
      localStorage.setItem(PINS, "button pins");

      // A page load keeps the storage, loses the state, and runs no cleanup.
      fakeHooks.start();
      seen = [];
      await mount(decorator, { id: "card--primary" });
      expect(seen).toEqual([null]);
      expect(localStorage.getItem(bucket("button--primary"))).toBe(
        "button pins",
      );
      expect(localStorage.getItem(ACTIVE)).toBe("card--primary");
      localStorage.setItem(PINS, "card pins");

      fakeHooks.start();
      seen = [];
      await mount(decorator, { id: "button--primary" });
      expect(seen).toEqual(["button pins"]);
      expect(localStorage.getItem(bucket("card--primary"))).toBe("card pins");
    });

    it("removes the toolbar until a new story has its own pins", async () => {
      await mount(decorator, { id: "button--primary" });
      localStorage.setItem(PINS, "button pins");
      seen = [];

      expect(render("card--primary")).toBe(frame);
      expect(seen).toEqual([]);
      fakeHooks.runEffects();
      expect(render("card--primary")).toContain("<output>");
      expect(seen).toEqual([null]);

      render("button--primary");
      fakeHooks.runEffects();
      render("button--primary");
      expect(seen).toEqual([null, "button pins"]);
    });

    it("keeps the pins added since the last save after a reload", async () => {
      localStorage.setItem(bucket("button--primary"), "old pins");
      await mount(decorator, { id: "button--primary" });
      localStorage.setItem(PINS, "new pins");
      fakeHooks.start();
      seen = [];
      await mount(decorator, { id: "button--primary" });
      expect(seen).toEqual(["new pins"]);
    });

    it("does not bring back pins that were cleared", async () => {
      localStorage.setItem(bucket("button--primary"), "old pins");
      await mount(decorator, { id: "button--primary" });
      localStorage.removeItem(PINS);
      fakeHooks.unmount();
      expect(localStorage.getItem(bucket("button--primary"))).toBeNull();
    });

    it("saves on unmount only while the story owns the page's keys", async () => {
      await mount(decorator, { id: "button--primary" });
      localStorage.setItem(PINS, "button pins");
      localStorage.setItem(ACTIVE, "card--primary");
      fakeHooks.unmount();
      expect(localStorage.getItem(bucket("button--primary"))).toBeNull();
    });

    it("does not join the server session of another story", async () => {
      await mount(decorator, { id: "button--primary" });
      localStorage.setItem(SESSION, "session-1");
      fakeHooks.start();
      await mount(decorator, { id: "card--primary" });
      expect(localStorage.getItem(SESSION)).toBeNull();
      fakeHooks.start();
      await mount(decorator, { id: "button--primary" });
      expect(localStorage.getItem(SESSION)).toBe("session-1");
    });

    it("reads the story id from the URL when the context has none", async () => {
      visit("card--primary");
      fakeHooks.render(decorator(Story, { viewMode: "story" }));
      fakeHooks.runEffects();
      await new Promise((resolve) => setImmediate(resolve));
      fakeHooks.render(decorator(Story, { viewMode: "story" }));
      fakeHooks.runEffects();
      expect(localStorage.getItem(ACTIVE)).toBe("card--primary");
    });

    it("still shows the toolbar when the browser blocks storage", async () => {
      const blocked = () => {
        throw new DOMException("denied", "SecurityError");
      };
      vi.stubGlobal("localStorage", {
        getItem: blocked,
        setItem: blocked,
        removeItem: blocked,
      });
      const { second } = await mount(
        createAgentationDecorator({
          isDev: true,
          loadAgentation: async () => ({ Agentation }),
        }),
      );
      expect(second).toContain("<output>");
      expect(() => fakeHooks.unmount()).not.toThrow();
    });
  });

  it("wires into the preview outside the caller's decorators", () => {
    const { decorators, composed } = createStorybookPreview({
      decorators: [mocks.themeDecorator],
      annotations: true,
    });
    expect(decorators).toEqual([mocks.themeDecorator, expect.any(Function)]);
    expect(composed.decorators).toEqual(
      expect.arrayContaining(decorators as unknown[]),
    );
    const element = lastDecorator({ isDev: true })(Story, story);
    expect(renderToStaticMarkup(element)).toBe(frame);
  });

  it("passes the preview's options to the toolbar", async () => {
    const endpoint = "http://localhost:4747";
    const loadAgentation = async () => ({ Agentation });
    await mount(lastDecorator({ isDev: true, endpoint, loadAgentation }));
    expect(Agentation.mock.lastCall![0]).toEqual({ endpoint });

    const element = lastDecorator({ isDev: false, endpoint })(Story, story);
    expect(element.type).toBe(Story);
  });

  it.each([undefined, false])("adds nothing for annotations: %s", (value) => {
    expect(createStorybookPreview({ annotations: value })).not.toHaveProperty(
      "decorators",
    );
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

  it.each([
    [undefined, "var(--font-sans, inherit)"],
    ["Georgia, serif", "Georgia, serif"],
  ])("renders samples with fontFamily: %s", (fontFamily, expected) => {
    vi.mocked(measureContrast).mockReturnValue({
      rows: [{ ...row, scope: "base", pair: text, ratio: 18.2, pass: true }],
      disallowed: [],
    });
    const html = renderToStaticMarkup(
      createElement(ContrastMatrix, { css: "", pairs: [text], fontFamily }),
    );
    expect(html).toContain(`;font-family:${expected}">Sample text<`);
    expect(html.match(/font-family/g)).toHaveLength(1);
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
    expect(html).toContain('style="font-size:2rem;line-height:1.15;');
    expect(html).toContain('style="font-weight:850;');
    expect(html.match(/>Hello</g)).toHaveLength(2);
    expect(html).toContain("width:0.25rem");
    expect(html).toContain("<code>text-section</code>");
  });

  it.each([
    [undefined, "var(--font-sans, inherit)"],
    ["Georgia, serif", "Georgia, serif"],
  ])("renders text samples with fontFamily: %s", (fontFamily, expected) => {
    const html = render({ sampleText: "Hello", fontFamily });
    expect(html).toContain(
      `style="font-size:2rem;line-height:1.15;font-family:${expected}">Hello<`,
    );
    expect(html).toContain(
      `style="font-weight:850;font-family:${expected}">Hello<`,
    );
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
