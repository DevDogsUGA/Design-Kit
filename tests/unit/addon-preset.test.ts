import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createServer, type InlineConfig } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addressOfBuilder,
  experimental_devServer,
  findAdapter,
  previewHead,
  staticDirs,
} from "../../src/addon/preset";
import { isOwnFile } from "../../src/addon/preview-files";
import {
  isPageOrigin,
  REVIEW_ADDON,
} from "../../src/storybook/review-settings";
import {
  createStorybookMain,
  createStorybookViteConfig,
} from "../../src/storybook/index";

const HEAD = "<script>before()</script>";
const REVIEW = "http://127.0.0.1:4400";

// Vitest sets this for story tests, and also for these tests.
beforeEach(() => vi.stubEnv("VITEST", ""));
afterEach(() => vi.unstubAllEnvs());

describe("the addon", () => {
  it("is in the list of createStorybookMain", () => {
    expect(createStorybookMain().addons).toContain(REVIEW_ADDON);
  });
  it.each([
    ["DESIGN_KIT_REVIEW_ORIGIN", REVIEW],
    ["DESIGN_KIT_BUNDLE_ORIGIN", "own"],
  ])(
    "does nothing without %s, and nothing in story tests",
    async (name, to) => {
      const app = { use: vi.fn() };
      const presets = { apply: () => Promise.resolve({}) };
      const expectNothing = async () => {
        expect(await previewHead(HEAD)).toBe(HEAD);
        expect(staticDirs(["../public"])).toEqual(["../public"]);
        experimental_devServer(app, { presets });
        expect(app.use).not.toHaveBeenCalled();
      };
      await expectNothing();
      vi.stubEnv(name, to);
      expect(await previewHead(HEAD)).toContain("frame.iife.js");
      expect(staticDirs(["../public"])).toHaveLength(2);
      vi.stubEnv("VITEST", "true");
      await expectNothing();
    },
  );
  it("answers only a studio on this computer", async () => {
    vi.stubEnv("DESIGN_KIT_REVIEW_ORIGIN", "https://example.com");
    await expect(previewHead(HEAD)).rejects.toThrow("loopback");
    expect(() => staticDirs()).toThrow("loopback");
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
  ])("takes %s as the origin of a page: %s", async (origin, expected) => {
    expect(isPageOrigin(origin)).toBe(expected);
    vi.stubEnv("DESIGN_KIT_BUNDLE_ORIGIN", origin);
    if (!expected) expect(() => staticDirs()).toThrow("must be");
    else expect(await previewHead(HEAD)).toContain(`data-origin="${origin}"`);
  });
  it.each(["own", "https://example.com"])(
    "puts the scripts into the page of a build for %s",
    async (origin) => {
      vi.stubEnv("DESIGN_KIT_BUNDLE_ORIGIN", origin);
      const page = (await previewHead(HEAD)) ?? "";
      expect(page).toContain(
        `<meta name="design-kit-bundle" content="${origin}">`,
      );
      // React Grab fails on a hook without a value, so this comes before it. A
      // script of the app can read the storage.
      const order = [
        "early.iife.js",
        "before()",
        "delete window.__REACT_DEVTOOLS_GLOBAL_HOOK__",
        "frame.iife.js",
      ].map((part) => page.indexOf(part));
      expect(order).not.toContain(-1);
      expect(order).toEqual(order.toSorted((a, b) => a - b));
    },
  );
  it("survives the String.replace of a builder", async () => {
    vi.stubEnv("DESIGN_KIT_BUNDLE_ORIGIN", "https://a$&b.com");
    const page = (await previewHead("")) ?? "";
    expect("<here>".replace("<here>", page)).toBe(page);
    expect(page).toContain('content="https://a&#36;&#38;b.com"');
  });
});

describe("the settings of Vite", () => {
  const settingsOf = (config: InlineConfig = {}) =>
    createStorybookViteConfig()({ plugins: [], ...config });
  it("change only for the studio, and never by a plugin", async () => {
    expect(await settingsOf()).toEqual({ plugins: [] });
    vi.stubEnv("DESIGN_KIT_BUNDLE_ORIGIN", "own");
    expect(await settingsOf()).toEqual({ plugins: [] });
    vi.stubEnv("DESIGN_KIT_REVIEW_ORIGIN", REVIEW);
    expect(await settingsOf()).toMatchObject({
      plugins: [],
      cacheDir: "node_modules/.cache/design-kit-review",
    });
    vi.stubEnv("VITEST", "true");
    expect(await settingsOf()).toEqual({ plugins: [] });
  });
  it("keep what the app sets", async () => {
    vi.stubEnv("DESIGN_KIT_REVIEW_ORIGIN", REVIEW);
    const config = await settingsOf({
      optimizeDeps: { include: ["a"], exclude: ["b"] },
      server: { fs: { strict: true }, watch: { ignored: "x", interval: 5 } },
    });
    expect(config.optimizeDeps).toMatchObject({ exclude: ["b"] });
    expect(config.optimizeDeps?.include).toEqual(
      expect.arrayContaining(["a", "@devdogsuga/design-kit/storybook"]),
    );
    expect(config.server).toMatchObject({
      fs: { strict: true },
      watch: { interval: 5 },
    });
    expect(config.server?.watch?.ignored).toEqual(
      expect.arrayContaining(["x", "**/.design-kit/**"]),
    );
    const off = await settingsOf({ server: { watch: null } });
    expect(off.server?.watch).toBeNull();
  });
  it("do not watch the files that the studio writes", async () => {
    vi.stubEnv("DESIGN_KIT_REVIEW_ORIGIN", REVIEW);
    const root = mkdtempSync(join(tmpdir(), "design-kit-watch-"));
    const { server: settings } = await settingsOf({
      server: { middlewareMode: true, ws: false },
    });
    const server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
      server: settings ?? {},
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
});

describe("isOwnFile", () => {
  it.each([
    ["/app/.design-kit/review.json", true],
    ["C:\\app\\design-approvals\\ui-button.json", true],
    ["/app/design-review.json", true],
    ["/app/src/design-approvals.tsx", false],
    ["/app/src/card.tsx", false],
  ])("%s: %s", (path, expected) => {
    expect(isOwnFile(path)).toBe(expected);
  });
});

describe("builder adapter lookup", () => {
  it("resolves a bare builder name from the app directory", () => {
    const app = mkdtempSync(join(tmpdir(), "design-kit-builder-"));
    try {
      mkdirSync(join(app, "node_modules/fake-builder"), { recursive: true });
      writeFileSync(join(app, "package.json"), '{"name":"app"}');
      writeFileSync(
        join(app, "node_modules/fake-builder/package.json"),
        '{"name":"fake-builder","main":"index.mjs"}',
      );
      writeFileSync(
        join(app, "node_modules/fake-builder/index.mjs"),
        "export const ok = true;\n",
      );
      const url = addressOfBuilder("fake-builder", app);
      expect(url).toMatch(/^file:\/\//);
      expect(url).toContain("fake-builder/index.mjs");
      expect(addressOfBuilder(join(app, "node_modules/fake-builder"))).toContain(
        "fake-builder/index.mjs",
      );
      expect(
        addressOfBuilder(join(app, "node_modules/fake-builder/index.mjs")),
      ).toContain("fake-builder/index.mjs");
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });

  it("stops with the real cause when the builder adapter never starts or has the wrong shape", async () => {
    const app = mkdtempSync(join(tmpdir(), "design-kit-adapter-"));
    try {
      const throwingBuilder = join(app, "throwing-builder.mjs");
      writeFileSync(
        throwingBuilder,
        'export function changeDetectionAdapter() { throw new Error("builder crashed"); }\n',
      );
      await expect(
        findAdapter(
          { presets: { apply: async () => ({ builder: throwingBuilder }) } },
          { timeoutMs: 120 },
        ),
      ).rejects.toThrow(/builder crashed/);

      const brokenBuilder = join(app, "broken-builder.mjs");
      writeFileSync(
        brokenBuilder,
        "export function changeDetectionAdapter() { return { nope: true }; }\n",
      );
      await expect(
        findAdapter(
          { presets: { apply: async () => ({ builder: brokenBuilder }) } },
          { timeoutMs: 120 },
        ),
      ).rejects.toThrow(/unsupported changeDetectionAdapter/);
    } finally {
      rmSync(app, { recursive: true, force: true });
    }
  });
});
