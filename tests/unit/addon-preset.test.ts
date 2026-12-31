import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { createServer, type InlineConfig, resolveConfig } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addressOfBuilder,
  experimental_devServer,
  experimental_serverChannel,
  findAdapter,
  previewHead,
  staticDirs,
  viteFinal,
} from "../../src/addon/preset";
import { isOwnFile } from "../../src/addon/preview-files";
import { parseReport } from "../../src/review/preview-report";
import {
  EDIT_EVENT,
  EDITS_PATH,
  PAGE_ATTRIBUTE,
  PREVIEW_FILES_PATH,
} from "../../src/review/frame-messages";
import {
  isPageOrigin,
  REVIEW_ADDON,
  REVIEW_PROCESS_VARIABLE,
  REVIEW_PROPS_PATH,
  REVIEW_TOKEN_HEADER,
  REVIEW_TOKEN_VARIABLE,
} from "../../src/storybook/review-settings";
import {
  createStorybookMain,
  createStorybookViteConfig,
} from "../../src/storybook/index";

type Handler = Parameters<
  Parameters<typeof experimental_devServer>[0]["use"]
>[0];
const HEAD = "<script>before()</script>";
const REVIEW = "http://127.0.0.1:4400";

// Vitest sets this for story tests, and also for these tests.
beforeEach(() => vi.stubEnv("VITEST", ""));
afterEach(() => {
  for (const server of servers.splice(0)) server.emit("close");
  vi.unstubAllEnvs();
});
/** What a browser or the review server sends. */
const requestOf = (
  url: string,
  headers: Record<string, string | undefined> = {},
  body?: string,
): Parameters<Handler>[0] => ({
  ...{ url, headers, method: body === undefined ? "GET" : "POST" },
  async *[Symbol.asyncIterator]() {
    if (body !== undefined) yield Buffer.from(body);
  },
});
/** The HTTP server that Storybook gives to its middleware. */
const servers: EventEmitter[] = [];
function openServer(): EventEmitter {
  const server = new EventEmitter();
  servers.push(server);
  return server;
}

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
    expect(() => previewHead(HEAD)).toThrow("loopback");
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
      expect(
        addressOfBuilder(join(app, "node_modules/fake-builder")),
      ).toContain("fake-builder/index.mjs");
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

describe("experimental_devServer, viteFinal, and preview scripts", () => {
  it("writes the preview head while the adapter is still starting", async () => {
    vi.stubEnv("DESIGN_KIT_REVIEW_ORIGIN", REVIEW);
    const server = openServer();
    experimental_devServer(
      { server, use() {} },
      { presets: { apply: () => new Promise(() => {}) } },
    );
    try {
      const head = await Promise.race([
        previewHead(HEAD),
        new Promise<null>((done) => setTimeout(() => done(null), 50)),
      ]);
      expect(head).toContain(PAGE_ATTRIBUTE);
      expect(head).toContain(HEAD);
    } finally {
      server.emit("close");
    }
  });
  it("returns the config unchanged from viteFinal", () => {
    const config = { resolve: { extensions: [".web.ts", ".ts"] }, base: "/" };
    expect(viteFinal(config)).toBe(config);
  });

  it("handles edits, props, and review tokens in experimental_devServer", async () => {
    const appDir = mkdtempSync(join(tmpdir(), "design-kit-devserver-"));
    try {
      mkdirSync(join(appDir, "src"), { recursive: true });
      const card = join(appDir, "src/card.js");
      const ignored = join(appDir, "src/ignored.js");
      writeFileSync(card, "export const a = 1;\n");
      writeFileSync(ignored, "export const b = 2;\n");

      const builderPath = join(appDir, "fake-builder.mjs");
      writeFileSync(
        builderPath,
        `let listen = null;
export function trigger(event) { listen?.(event); }
export function changeDetectionAdapter() {
  return {
    getResolveConfig: async () => ({ projectRoot: ${JSON.stringify(appDir)}, alias: [] }),
    onFileChange: (fn) => { listen = fn; },
  };
}
`,
      );

      vi.stubEnv("DESIGN_KIT_REVIEW_ORIGIN", REVIEW);
      vi.stubEnv(REVIEW_TOKEN_VARIABLE, "tok-123");
      const emitted: { event: string; data: unknown }[] = [];
      experimental_serverChannel({
        emit: (event, data) => emitted.push({ event, data }),
      });

      const handlers: Parameters<
        Parameters<typeof experimental_devServer>[0]["use"]
      >[0][] = [];
      experimental_devServer(
        { server: openServer(), use: (fn) => handlers.push(fn) },
        {
          port: 1,
          presets: { apply: async () => ({ builder: builderPath }) },
        },
      );
      expect(handlers).toHaveLength(1);
      const handler = handlers[0]!;

      async function call(
        url: string,
        headers: Record<string, string | undefined> = {},
        sent?: string,
      ) {
        const resHeaders = new Map<string, string>();
        let nextCalled = false;
        let status = 0;
        let body = "";
        let resolveEnd!: () => void;
        const ended = new Promise<void>((resolve) => {
          resolveEnd = resolve;
        });
        handler(
          requestOf(url, headers, sent),
          {
            set statusCode(code: number) {
              status = code;
            },
            get statusCode() {
              return status;
            },
            setHeader(name, value) {
              resHeaders.set(name.toLowerCase(), value);
            },
            end(text) {
              body = text;
              resolveEnd();
            },
          },
          () => {
            nextCalled = true;
            resolveEnd();
          },
        );
        await ended;
        return { status, headers: resHeaders, body, nextCalled };
      }

      // Wait for followEdits to resolve via /__design-kit/edits.
      const initial = await call(`${EDITS_PATH}?since=0`);
      expect(initial.status).toBe(200);
      expect(initial.headers.get(REVIEW_TOKEN_HEADER)).toBe("tok-123");
      expect(JSON.parse(initial.body)).toEqual({ edits: [] });

      // The review server asks which page has loaded which file.
      const list = JSON.stringify({
        page: "1",
        story: "ui-button--default",
        addresses: ["/button.css?t=1767139200000", "/gone.ts"],
      });
      writeFileSync(join(appDir, "button.css"), '@import "./base.css";');
      writeFileSync(join(appDir, "base.css"), "");
      writeFileSync(join(appDir, "other.ts"), "");
      const json = { "content-type": "application/json" };
      expect((await call(PREVIEW_FILES_PATH, {}, list)).status).toBe(415);
      expect((await call(PREVIEW_FILES_PATH, json, "[]")).status).toBe(400);
      expect((await call(PREVIEW_FILES_PATH, json, list)).status).toBe(200);
      expect((await call("/other.ts")).nextCalled).toBe(true);
      const answer = await call(PREVIEW_FILES_PATH);
      const found = parseReport(JSON.parse(answer.body));
      const named = ["ui-button--default"];
      expect(found?.files).toEqual([
        { file: join(appDir, "button.css"), stories: named },
        { file: join(appDir, "base.css"), stories: named },
        { file: join(appDir, "other.ts"), stories: null },
      ]);
      expect(found?.extensions).toContain(".tsx");

      // The watcher only reports edits to files a preview loaded.
      expect((await call("/src/card.js")).nextCalled).toBe(true);

      const builderMod: unknown = await import(addressOfBuilder(builderPath));
      if (
        typeof builderMod !== "object" ||
        builderMod === null ||
        !("trigger" in builderMod) ||
        typeof builderMod.trigger !== "function"
      )
        throw new Error("missing trigger");
      builderMod.trigger({ kind: "change", path: ignored });
      builderMod.trigger({ kind: "change", path: card });

      expect(emitted).toEqual([
        { event: EDIT_EVENT, data: { page: 1, urls: ["/src/card.js"] } },
      ]);
      const after = await call(`${EDITS_PATH}?since=0`);
      expect(JSON.parse(after.body)).toEqual({
        edits: [{ page: 1, urls: ["/src/card.js"] }],
      });

      // Props route handles docgen errors with a JSON 500 response.
      const props = await call(`${REVIEW_PROPS_PATH}?id=ui-button`);
      expect(props.status).toBe(500);
      expect(JSON.parse(props.body)).toMatchObject({
        error: expect.any(String),
      });
    } finally {
      rmSync(appDir, { recursive: true, force: true });
    }
  });

  it("forces preparation on the first run and leaves the shared optimizer cache alone on the next run", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-force-")));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    const packageFile = join(root, "node_modules/dep/package.json");
    const cacheDir = join(root, "shared");
    const builder = join(root, "builder.mjs");
    try {
      mkdirSync(dirname(packageFile), { recursive: true });
      mkdirSync(join(cacheDir, "deps"), { recursive: true });
      writeFileSync(
        join(cacheDir, "deps/_metadata.json"),
        "ordinary Storybook",
      );
      writeFileSync(
        join(root, "package.json"),
        '{"dependencies":{"dep":"1.0.0"}}',
      );
      writeFileSync(packageFile, '{"version":"1.0.0"}');
      writeFileSync(
        builder,
        `export const changeDetectionAdapter = () => ({
        getResolveConfig: async () => ({ projectRoot: ${JSON.stringify(root)}, alias: [] }),
        onFileChange() {},
      });`,
      );
      vi.stubEnv("DESIGN_KIT_REVIEW_ORIGIN", REVIEW);
      const begin = async () => {
        let ready: Promise<string> | undefined;
        experimental_devServer(
          {
            server: openServer(),
            use: (handler) => {
              ready = new Promise<string>((end) =>
                handler(
                  requestOf(EDITS_PATH),
                  { statusCode: 0, setHeader() {}, end },
                  () => end(""),
                ),
              );
            },
          },
          { presets: { apply: async () => ({ builder }) } },
        );
        const config = viteFinal({ root, plugins: [] });
        const resolved = await resolveConfig(
          { ...config, configFile: false, cacheDir, optimizeDeps: {} },
          "serve",
        );
        expect(JSON.parse((await ready) ?? "")).toEqual({ edits: [] });
        return resolved;
      };
      const first = await begin();
      expect(first.optimizeDeps.force).toBe(true);
      expect(
        first.plugins.some(({ name }) => name === "design-kit-read-settings"),
      ).toBe(false);
      await previewHead("");
      const next = await begin();
      expect(next.optimizeDeps.force).toBe(false);
      expect(readFileSync(join(cacheDir, "deps/_metadata.json"), "utf8")).toBe(
        "ordinary Storybook",
      );
      writeFileSync(packageFile, '{"version":"2.0.0"}');
      const changed = await begin();
      expect(changed.optimizeDeps.force).toBe(true);
      await previewHead("");
    } finally {
      await previewHead("");
      cwd.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("leaves a package change to the review server", async () => {
    const appDir = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-dep-")));
    const write = (name: string, text: string) => {
      mkdirSync(dirname(join(appDir, name)), { recursive: true });
      writeFileSync(join(appDir, name), text);
    };
    const install = (version: string) =>
      write(
        "node_modules/dep/package.json",
        `{"name":"dep","version":"${version}"}`,
      );
    const cacheDir = "node_modules/.cache/of-the-app";
    const own = join(appDir, cacheDir, "deps/_metadata.json");
    const builder = join(appDir, "builder.mjs");
    const exit = vi.fn();
    const { exit: realExit } = process;
    Object.defineProperty(process, "exit", { value: exit, configurable: true });
    const log = vi.spyOn(console, "log").mockReturnValue();
    try {
      write("package.json", '{"dependencies":{"dep":"1.0.0"}}');
      install("1.0.0");
      write(`${cacheDir}/deps/_metadata.json`, "{}");
      write(
        "builder.mjs",
        `export const changeDetectionAdapter = () => ({
  getResolveConfig: async () => ({ projectRoot: ${JSON.stringify(appDir)}, alias: [] }),
  onFileChange() {},
});`,
      );
      vi.stubEnv("DESIGN_KIT_REVIEW_ORIGIN", REVIEW);
      // The app's own viteFinal runs after the one of the addon.
      const config = viteFinal({ plugins: [] });
      await resolveConfig(
        { root: appDir, configFile: false, ...config, cacheDir },
        "serve",
      );
      let handler: Handler | null = null;
      experimental_devServer(
        { server: openServer(), use: (own) => (handler = own) },
        { port: 1, presets: { apply: async () => ({ builder }) } },
      );
      const read = async (url: string): Promise<unknown> => {
        const body = new Promise<string>((end) =>
          handler?.(
            requestOf(url),
            { statusCode: 0, setHeader() {}, end },
            () => end("null"),
          ),
        );
        return JSON.parse(await body);
      };
      await previewHead("");
      expect(existsSync(own)).toBe(true);
      const nothing = { files: [], events: [] };
      expect(await read(PREVIEW_FILES_PATH)).toMatchObject(nothing);
      install("2.0.0");
      const asked = () =>
        log.mock.calls
          .flat()
          .filter((line) =>
            /^Design-Kit restart: .*"kind":"package"/.test(line),
          );
      await new Promise((done) => setTimeout(done, 3500));
      expect(asked()).toHaveLength(0);
      // Only the review server ends Storybook, and it knows what counts.
      expect(exit).not.toHaveBeenCalled();
      expect(await read(PREVIEW_FILES_PATH)).toMatchObject(nothing);
      expect(await previewHead("")).toContain(PAGE_ATTRIBUTE);
      expect(existsSync(own)).toBe(true);
    } finally {
      Object.defineProperty(process, "exit", {
        value: realExit,
        configurable: true,
      });
      log.mockRestore();
      rmSync(appDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("leaves no timer behind when its server closes", async () => {
    const appDir = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-end-")));
    const packageFile = join(appDir, "node_modules/dep/package.json");
    const builder = join(appDir, "builder.mjs");
    const late = join(appDir, "late.mjs");
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(appDir);
    const log = vi.spyOn(console, "log").mockReturnValue();
    const error = vi.spyOn(console, "error").mockReturnValue();
    const started = vi.spyOn(globalThis, "setInterval");
    const cleared = vi.spyOn(globalThis, "clearInterval");
    try {
      mkdirSync(dirname(packageFile), { recursive: true });
      writeFileSync(
        join(appDir, "package.json"),
        '{"dependencies":{"dep":"1.0.0"}}',
      );
      writeFileSync(packageFile, '{"version":"1.0.0"}');
      writeFileSync(
        builder,
        `export const changeDetectionAdapter = () => ({
          getResolveConfig: async () => ({ projectRoot: ${JSON.stringify(appDir)}, alias: [] }),
          onFileChange() {},
        });`,
      );
      writeFileSync(
        late,
        `export const changeDetectionAdapter = () => {
          globalThis.adapterLooks = (globalThis.adapterLooks ?? 0) + 1;
        };`,
      );
      vi.stubEnv("DESIGN_KIT_REVIEW_ORIGIN", REVIEW);
      vi.stubEnv(REVIEW_PROCESS_VARIABLE, String(process.pid));
      const begin = (builder: string) => {
        const server = openServer();
        experimental_devServer(
          { server, use() {} },
          { presets: { apply: async () => ({ builder }) } },
        );
        return server;
      };
      const server = begin(builder);
      await previewHead("");
      server.emit("close");
      writeFileSync(packageFile, '{"version":"2.0.0"}');
      // This builder never becomes ready.
      const slow = begin(late);
      const looks = () => Number(Reflect.get(globalThis, "adapterLooks") ?? 0);
      await vi.waitFor(() => expect(looks()).toBeGreaterThan(1));
      slow.emit("close");
      const timers = started.mock.results.map(({ value }) => value);
      expect(timers.length).toBe(2);
      const ended = cleared.mock.calls.map(([timer]) => timer);
      for (const timer of timers) expect(ended).toContain(timer);
      await new Promise((done) => setTimeout(done, 100));
      const before = looks();
      await new Promise((done) => setTimeout(done, 1300));
      expect(looks()).toBe(before);
      expect(log).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      for (const spy of [cwd, log, error, started, cleared]) spy.mockRestore();
      rmSync(appDir, { recursive: true, force: true });
    }
  });

  it("executes early.ts and appends both address and storage scripts", async () => {
    const appended: string[] = [];
    let removed = 0;
    const prevDocument = globalThis.document;
    Object.defineProperty(globalThis, "document", {
      value: {
        createElement: () => ({
          textContent: "",
          remove() {
            removed += 1;
          },
        }),
        head: {
          append(node: { textContent: string }) {
            appended.push(node.textContent);
          },
        },
      },
      configurable: true,
    });
    try {
      vi.resetModules();
      await import("../../src/addon/early");
      expect(appended).toHaveLength(2);
      expect(removed).toBe(2);
      expect(appended[0]).toContain("location");
      expect(appended[1]).toContain("localStorage");
    } finally {
      Object.defineProperty(globalThis, "document", {
        value: prevDocument,
        configurable: true,
      });
    }
  });

  it("connects frame.ts to the Storybook channel and catches up when the socket opens", async () => {
    // Load review-frame while window is undefined so react-grab initializes in Node mode.
    await import("../../src/storybook/review-frame");
    vi.useFakeTimers();
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevLocation = globalThis.location;
    const prevHistory = globalThis.history;
    const prevPerformance = globalThis.performance;
    const prevObserver = globalThis.PerformanceObserver;
    const prevFetch = globalThis.fetch;

    const posted: unknown[] = [];
    const fetched: string[] = [];
    let socketOpenListener: (() => void) | undefined;
    const channelListeners = new Map<string, ((data: unknown) => void)[]>();

    const fakeWindow: Record<string, unknown> = {
      parent: { postMessage: (msg: unknown) => posted.push(msg) },
      addEventListener: () => {},
    };
    const fakeDocument = {
      currentScript: {
        dataset: { origin: REVIEW },
        getAttribute: (name: string) => (name === PAGE_ATTRIBUTE ? "3" : null),
      },
      referrer: `${REVIEW}/`,
      documentElement: {
        dataset: {} as Record<string, string>,
        addEventListener: () => {},
      },
      addEventListener: () => {},
    };
    Object.defineProperty(globalThis, "window", {
      value: fakeWindow,
      configurable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: fakeDocument,
      configurable: true,
    });
    Object.defineProperty(globalThis, "location", {
      value: {
        href: "http://127.0.0.1:6006/iframe.html",
        origin: "http://127.0.0.1:6006",
        replace: () => {},
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, "history", {
      value: {
        pushState: () => {},
        replaceState: () => {},
        back: () => {},
        forward: () => {},
        go: () => {},
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, "performance", {
      value: {
        now: () => 200,
        getEntriesByType: () => [
          { name: "http://127.0.0.1:6006/src/card.js", startTime: 50 },
        ],
      },
      writable: true,
      configurable: true,
    });
    Object.defineProperty(globalThis, "PerformanceObserver", {
      value: class {
        observe() {}
      },
      configurable: true,
    });
    Object.defineProperty(globalThis, "fetch", {
      value: async (url: string) => {
        fetched.push(url);
        return {
          ok: true,
          json: async () => ({ edits: [{ page: 4, urls: ["/src/card.js"] }] }),
        };
      },
      configurable: true,
    });

    try {
      await import("../../src/addon/frame");
      fakeWindow.__STORYBOOK_ADDONS_CHANNEL__ = {
        on(event: string, listener: (data: unknown) => void) {
          channelListeners.set(event, [
            ...(channelListeners.get(event) ?? []),
            listener,
          ]);
        },
        transports: [
          {
            isReady: false,
            socket: {
              readyState: 0,
              addEventListener(type: string, fn: () => void) {
                if (type === "open") socketOpenListener = fn;
              },
            },
          },
        ],
      };
      await vi.advanceTimersByTimeAsync(25);
      expect(channelListeners.has(EDIT_EVENT)).toBe(true);
      expect(fetched).toEqual([]);
      socketOpenListener?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetched).toEqual([`${EDITS_PATH}?since=3`]);
      expect(
        posted.some(
          (m) =>
            typeof m === "object" &&
            m !== null &&
            "type" in m &&
            m.type === "updated",
        ),
      ).toBe(true);
    } finally {
      Object.defineProperty(globalThis, "performance", {
        value: prevPerformance,
        writable: true,
        configurable: true,
      });
      vi.useRealTimers();
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
      });
      Object.defineProperty(globalThis, "document", {
        value: prevDocument,
        configurable: true,
      });
      Object.defineProperty(globalThis, "location", {
        value: prevLocation,
        configurable: true,
      });
      Object.defineProperty(globalThis, "history", {
        value: prevHistory,
        configurable: true,
      });
      Object.defineProperty(globalThis, "PerformanceObserver", {
        value: prevObserver,
        configurable: true,
      });
      Object.defineProperty(globalThis, "fetch", {
        value: prevFetch,
        configurable: true,
      });
    }
  });
});
