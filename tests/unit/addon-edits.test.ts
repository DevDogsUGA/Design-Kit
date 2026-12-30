import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { createServer, type Plugin, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import {
  createEdits,
  snapshotPaths,
  type Edits,
  type FileEvent,
} from "../../src/addon/edits";
import {
  createPreviewFiles,
  fileAtAddress,
  parseDevAddress,
  pathKey,
  pathOf,
  type PreviewFiles,
} from "../../src/addon/preview-files";
import { listExtensions } from "../../src/review/takeover";
import type { Edit } from "../../src/review/frame-messages";

const later = (ms: number) => new Promise((done) => setTimeout(done, ms));
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

/**
 * The addon beside a real Vite whose watcher sees nothing by itself, and pages
 * like the previews. A restart starts another Vite.
 */
async function start({
  plugins = [],
  waitMs = 3000,
  initial = {},
}: {
  plugins?: Plugin[];
  waitMs?: number;
  initial?: Record<string, string>;
} = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-pages-")));
  const write = (name: string, text: string) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  };
  write("src/foo.js", 'import { color } from "./palette"; color;');
  write("src/palette/index.js", 'export const color = "red";');
  write("src/other.js", "export {};");
  write("src/app.css", '@import "./parts/tokens.css"; a { color: red }');
  write("src/parts/tokens.css", "b { color: red }");
  write("notes.md", "Nothing");
  for (const [name, text] of Object.entries(initial)) write(name, text);
  // A file from just before the first page looks new to the second one.
  const before = new Date(Date.now() - 60_000);
  for (const name of readdirSync(root, { recursive: true, encoding: "utf8" }))
    utimesSync(join(root, name), before, before);

  // The addon allows 100 ms between the clocks of files and pages.
  await later(150);
  let server: ViteDevServer;
  let files: PreviewFiles;
  let edits: Edits;
  let isStopped = false;
  const told: Edit[] = [];
  const restarts: string[] = [];
  const asked: string[] = [];
  async function boot() {
    const start = snapshotPaths(root);
    server = await createServer({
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
        {
          name: "another-folder-first",
          enforce: "pre",
          resolveId(id) {
            const file = join(root, "first/palette.js");
            return id === "./palette" && existsSync(file) ? file : undefined;
          },
        },
        ...plugins,
      ],
    });
    files = createPreviewFiles(root, () => []);
    isStopped = false;
    const current = server;
    edits = createEdits({
      ...{ root, files, start, waitMs },
      extensions: () => listExtensions(),
      ask: (address) =>
        serve(current, address).catch((error: unknown) => {
          if (error instanceof Error && "code" in error) {
            if (error.code === "ERR_LOAD_URL") return { status: 404 };
            if (error.code === "ERR_CLOSED_SERVER") return null;
          }
          return { status: 500 };
        }),
      tell: (edit) => told.push(edit),
      restart: (reason) => {
        restarts.push(reason);
        isStopped = true;
      },
    });
  }
  /** As in Vite's answer, the map is a part of the code when there is one. */
  async function serve(vite: ViteDevServer, address: string) {
    asked.push(address);
    const result = await vite.transformRequest(address);
    if (!result) return null;
    if (!result.map?.mappings) return result.code;
    const map = Buffer.from(JSON.stringify(result.map)).toString("base64");
    return `${result.code}\n//# sourceMappingURL=data:application/json;base64,${map}`;
  }
  await boot();
  stops.push(async () => {
    await server.close();
    rmSync(root, { recursive: true });
  });
  /** What a preview loads, and what it shows. */
  async function load(...addresses: string[]) {
    let text = "";
    for (const address of addresses) {
      files.note(address);
      text += (await server.transformRequest(address))?.code ?? "";
    }
    return text;
  }
  return {
    ...{ root, write, told, restarts, asked, load },
    editsOpen: () => edits.open(),
    /** Null when the page waits for a restart, and then the file it leads to. */
    async open(): Promise<{ page: number; palette: string } | null> {
      const page = await edits.open();
      if (page === null) return null;
      const text = await load("/src/foo.js");
      const palette = text.match(/"\/([^"?]*palette[^"?]*)/)?.[1] ?? "";
      if (palette) await load(`/${palette}`);
      await load("/src/other.js", "/src/app.css");
      return { page, palette };
    },
    async openAfterRestart() {
      expect(isStopped).toBe(true);
      await later(150);
      await server.close();
      await boot();
      return this.open();
    },
    since: (page: number) => edits.since(page),
    /** The watcher sees a file now. */
    see(event: FileEvent, name: string) {
      const file = join(root, name);
      server.watcher.emit(event, file);
      server.watcher.emit("all", event, file);
      edits.report(event, file);
    },
  };
}

describe("configuration and linked stylesheets", () => {
  it("tells open pages about edits while Storybook waits for its restart", async () => {
    const app = await start({
      initial: { "package.json": '{"imports":{"#card":"./src/old.js"}}' },
    });
    await app.open();
    app.write("package.json", '{"imports":{"#card":"./src/new.js"}}');
    expect(await app.editsOpen()).toBeNull();
    const before = app.told.length;
    app.write("src/other.js", "export const next = 1;");
    app.see("change", "src/other.js");
    expect(app.told.slice(before)).toEqual([
      { page: expect.any(Number), urls: ["/src/other.js"] },
    ]);
    expect(app.restarts).toHaveLength(1);
  });

  it("restarts for an import map edit before the first preview opens", async () => {
    const app = await start({
      initial: { "package.json": '{"imports":{"#card":"./src/old.js"}}' },
    });
    app.write("package.json", '{"imports":{"#card":"./src/new.js"}}');
    expect(await app.editsOpen()).toBeNull();
    expect(app.restarts).toEqual(["package.json changed."]);
  });

  it("follows a Sass partial through a workspace package manifest", async () => {
    const app = await start();
    app.write(
      "src/theme.scss",
      '@use "@team/tokens" as tokens; .button { color: tokens.$label; }',
    );
    app.write(
      "packages/tokens/package.json",
      '{"name":"@team/tokens","sass":"./tokens.scss"}',
    );
    app.write("packages/tokens/tokens.scss", "$label: red;");
    mkdirSync(join(app.root, "node_modules/@team"), { recursive: true });
    symlinkSync(
      join(app.root, "packages/tokens"),
      join(app.root, "node_modules/@team/tokens"),
      "junction",
    );
    expect(await app.load("/src/theme.scss")).toContain("color: red");
    app.write("packages/tokens/tokens.scss", "$label: blue;");
    app.see("change", "packages/tokens/tokens.scss");
    expect(app.told.at(-1)?.urls).toContain("/src/theme.scss");
  });

  it("restarts for an untracked style file while a loaded import is unresolved", async () => {
    const app = await start({
      plugins: [
        {
          name: "custom-sass-import",
          enforce: "pre",
          transform(source, id) {
            if (!id.endsWith("/theme.scss")) return;
            return {
              code: source.replace("@use 'virtual:tokens';", ""),
              map: null,
            };
          },
        },
      ],
    });
    app.write("src/theme.scss", "@use 'virtual:tokens'; p { color: red; }");
    app.write("parts/_tokens.scss", "$label: red;");
    await app.load("/src/theme.scss");
    app.write("parts/_tokens.scss", "$label: blue;");
    app.see("change", "parts/_tokens.scss");
    expect(app.restarts).toEqual(["parts/_tokens.scss changed."]);
  });

  it.each([
    "vite.config.ts",
    ".storybook/main.ts",
    "postcss.config.js",
    "tailwind.config.mjs",
  ])("restarts when %s changes before the watcher reports it", async (file) => {
    const app = await start();
    await app.open();
    app.write(file, "export default {};");
    expect(await app.editsOpen()).toBeNull();
    expect(app.restarts).toEqual([`${file} changed.`]);
  });
});

describe("an edit", () => {
  it("is told with the addresses that have the file", async () => {
    const app = await start();
    await app.open();
    app.write("src/other.js", "export const a = 1;");
    app.see("change", "src/other.js");
    expect(app.told).toEqual([{ page: 1, urls: ["/src/other.js"] }]);
    // No page has these.
    app.write("src/unopened.js", "");
    app.see("add", "src/unopened.js");
    app.see("change", "src/unopened.js");
    app.see("change", "notes.md");
    expect(app.told).toHaveLength(1);
  });
  it("of a sheet is told with the sheet that imports it", async () => {
    const app = await start();
    await app.open();
    app.see("change", "src/parts/tokens.css");
    expect(app.told).toEqual([{ page: 1, urls: ["/src/app.css"] }]);
  });
  it("of a file that only the text of another one names is told to all", async () => {
    const app = await start();
    app.write("src/other.js", 'read("notes.md");');
    await app.open();
    app.see("change", "notes.md");
    expect(app.told).toEqual([{ page: 1, urls: null }]);
  });
  it("makes no page old that opened after it", async () => {
    const app = await start();
    expect(await app.open()).toMatchObject({ page: 0 });
    app.write("src/other.js", "export const a = 1;");
    const opening = app.open();
    await later(100);
    expect(app.told).toEqual([]);
    app.see("change", "src/other.js");
    expect(await opening).toMatchObject({ page: 1 });
    expect(app.told).toEqual([{ page: 1, urls: ["/src/other.js"] }]);
    // The page asks for what it missed before its socket opened.
    expect(app.since(0)).toEqual(app.told);
    expect(app.since(1)).toEqual([]);
  });
  it("is in the page that opens after it, also when a plugin is slow", async () => {
    const app = await start({
      plugins: [{ name: "slow", watchChange: () => later(700).then(() => {}) }],
    });
    await app.open();
    app.write("src/other.js", 'export const word = "new";');
    app.see("change", "src/other.js");
    await app.open();
    expect(await app.load("/src/other.js")).toContain('"new"');
  });
  it("of a sheet waits for a slow plugin too", async () => {
    const app = await start({
      plugins: [{ name: "slow", watchChange: () => later(700).then(() => {}) }],
    });
    await app.open();
    await later(100);
    app.write("src/parts/tokens.css", "b { color: blue }");
    app.see("change", "src/parts/tokens.css");
    await app.open();
    expect(await app.load("/src/app.css")).toContain("blue");
  });
  it("restarts Storybook when the watcher never sees it", async () => {
    const app = await start({ waitMs: 200 });
    await app.open();
    app.write("src/other.js", 'export const word = "new";');
    expect(await app.open()).toBeNull();
    expect(app.restarts).toEqual(["The watcher did not see src/other.js."]);
  });
  it("holds two concurrent opens after an edit until the watcher reports it", async () => {
    const app = await start({ waitMs: 400 });
    await app.open();
    app.write("src/other.js", 'export const word = "v1";');
    await later(150);
    const openA = app.open();
    await later(20);
    const openB = app.open();
    expect(await Promise.all([openA, openB])).toEqual([null, null]);
    expect(app.restarts).toEqual(["The watcher did not see src/other.js."]);
  });
  it("restarts before a slow transform answers and shows every edit after the restart", async () => {
    const app = await start({
      waitMs: 6000,
      initial: { "src/data.json": '{"v": 0}' },
      plugins: [
        {
          name: "slow-and-rewrite",
          enforce: "pre",
          watchChange: () => later(2300).then(() => {}),
          transform(code, id) {
            if (!id.endsWith("other.js")) return;
            const out = `/* pre */\n${code.replace(/\/\/.*/g, "")}`;
            return {
              code: out,
              map: {
                version: 3,
                sources: [id],
                sourcesContent: [out],
                names: [],
                mappings: "AAAA",
              },
            };
          },
        },
      ],
    });
    await app.open();
    await app.load("/src/data.json");
    await later(100);

    app.write("src/parts/tokens.css", "b { color: blue }");
    app.see("change", "src/parts/tokens.css");
    app.write("src/data.json", '{"v": 1}');
    app.see("change", "src/data.json");
    app.write("src/other.js", 'export const word = "v1";');
    app.see("change", "src/other.js");
    const started = performance.now();
    expect(await app.open()).toBeNull();
    expect(performance.now() - started).toBeLessThan(2000);
    expect(app.restarts).toHaveLength(1);
    expect(await app.openAfterRestart()).not.toBeNull();
    expect(await app.load("/src/app.css")).toContain("blue");
    expect(await app.load("/src/data.json")).toContain("1");
    expect(await app.load("/src/other.js")).toContain('"v1"');
  }, 15_000);
  it("restarts when a touch or a comment leaves the served answer unchanged", async () => {
    const app = await start({
      waitMs: 300,
      plugins: [
        {
          name: "strip-comments",
          enforce: "pre",
          transform(code, id) {
            if (!id.split("?")[0]?.endsWith("other.js")) return;
            const out = `/* pre */\n${code.replace(/\/\/[^\n]*/g, "").trimEnd()}\n`;
            return {
              code: out,
              map: {
                version: 3,
                sources: [id],
                sourcesContent: [out],
                names: [],
                mappings: "AAAA",
              },
            };
          },
        },
      ],
    });
    await app.open();
    await later(50);
    // Same bytes, newer mtime/ctime (like touch or save without edits).
    const same = readFileSync(join(app.root, "src/parts/tokens.css"), "utf8");
    app.write("src/parts/tokens.css", same);
    app.see("change", "src/parts/tokens.css");
    expect(await app.open()).toBeNull();
    expect(await app.openAfterRestart()).not.toBeNull();
    app.write("src/other.js", "export {}; // comment only");
    app.see("change", "src/other.js");
    expect(await app.open()).toBeNull();
    expect(app.restarts).toHaveLength(2);
  });
  it("restarts when an intermediate answer changes but a fresh answer is unavailable", async () => {
    const app = await start({ waitMs: 300 });
    const file = join(app.root, "src/other.js");
    const files = createPreviewFiles(app.root, () => []);
    const restarts: string[] = [];
    let cached = "export {};";
    const edits = createEdits({
      root: app.root,
      files,
      waitMs: 150,
      extensions: () => listExtensions(),
      ask: async (address) => (address.includes("?") ? null : cached),
      tell: () => {},
      restart: (reason) => restarts.push(reason),
    });

    files.note("/src/other.js");
    app.write("src/other.js", 'export const word = "v2";');
    edits.report("change", file);
    await later(50);
    cached = 'export const word = "v1";';

    expect(await edits.open()).toBeNull();
    expect(restarts).toEqual(["The builder keeps the old src/other.js."]);
  });

  it("checks every address that serves an edited file", async () => {
    const app = await start({ waitMs: 300 });
    const file = join(app.root, "src/data.json");
    const files = createPreviewFiles(app.root, () => []);
    const restarts: string[] = [];
    app.write("src/data.json", '{"v":0}');
    const edits = createEdits({
      root: app.root,
      files,
      waitMs: 150,
      extensions: () => listExtensions(),
      ask: async (address) =>
        address === "/src/data.json?import"
          ? "export default {v:0};"
          : address.includes("?import")
            ? "export default {v:1};"
            : readFileSync(file, "utf8"),
      tell: () => {},
      restart: (reason) => restarts.push(reason),
    });

    files.note("/src/data.json");
    files.note("/src/data.json?import");
    app.write("src/data.json", '{"v":1}');
    edits.report("change", file);

    expect(await edits.open()).toBeNull();
    expect(restarts).toEqual(["The builder keeps the old src/data.json."]);
  });

  it("shows a syntax error and then the correction without a restart", async () => {
    const app = await start({
      waitMs: 300,
      plugins: [
        {
          name: "parse-scripts",
          transform(code, id) {
            if (id.split("?")[0]?.endsWith("/other.js")) this.parse(code);
          },
        },
      ],
    });
    await app.open();

    app.write("src/other.js", "export const word = ;");
    app.see("change", "src/other.js");
    expect(await app.editsOpen()).toBe(1);
    await expect(app.load("/src/other.js")).rejects.toThrow();

    app.write("src/other.js", 'export const word = "fixed";');
    app.see("change", "src/other.js");
    expect(await app.editsOpen()).toBe(2);
    expect(await app.load("/src/other.js")).toContain('"fixed"');
    expect(app.restarts).toEqual([]);
  });

  it("waits for the watcher when a loaded file without a rival disappears", async () => {
    const app = await start({ waitMs: 500 });
    await app.open();

    rmSync(join(app.root, "src/other.js"));
    let number: number | null | undefined;
    const opening = app.editsOpen().then((page) => (number = page));
    await later(75);
    expect(number).toBeUndefined();

    app.see("unlink", "src/other.js");
    expect(await opening).toBe(1);
    await expect(app.load("/src/other.js")).rejects.toThrow();
    expect(app.restarts).toEqual([]);
  });

  it("waits when a file changes with an older preserved mtime", async () => {
    const app = await start({ waitMs: 250 });
    await app.open();
    const oldTime = new Date(Date.now() - 60_000);
    app.write("src/other.js", 'export const word = "v1-longer";');
    utimesSync(join(app.root, "src/other.js"), oldTime, oldTime);
    expect(await app.open()).toBeNull();
    expect(app.restarts).toEqual(["The watcher did not see src/other.js."]);
  });
  it("does not restart for a loaded file whose mtime is in the future", async () => {
    const app = await start({ waitMs: 250 });
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(app.root, "src/other.js"), future, future);
    expect(await app.open()).toMatchObject({ page: 0 });
    expect(await app.open()).toMatchObject({ page: 0 });
    expect(app.restarts).toEqual([]);
  });
  it("catches an edit made after Vite pre-transformed a static import and before its first request", async () => {
    const app = await start({
      waitMs: 300,
      initial: {
        "src/entry.js": 'import { b } from "./pre.js"; export const a = b;\n',
        "src/pre.js": 'export const b = "v0";\n',
      },
    });
    await app.open();
    // Loading entry.js causes Vite 8 to pre-transform pre.js with v0.
    await app.load("/src/entry.js");
    await later(50);
    // pre.js changes before any preview requests /src/pre.js, and watcher is slow.
    app.write("src/pre.js", 'export const b = "v1";\n');
    await app.load("/src/pre.js");
    // The next preview must not serve cached v0.
    expect(await app.open()).toBeNull();
    expect(app.restarts).toEqual(["The builder keeps the old src/pre.js."]);
  });
  it("asks each address at most once at a time across concurrent opens", async () => {
    const app = await start({
      initial: { "src/data.json": '{"v": 0}' },
      plugins: [
        {
          name: "slow-css",
          async transform(code, id) {
            if (id.endsWith("app.css")) await later(80);
            return code;
          },
        },
      ],
    });
    await app.open();
    await app.load("/src/data.json");
    app.asked.length = 0;
    await Promise.all(Array.from({ length: 40 }, () => app.open()));
    await later(150);
    expect(app.asked.length).toBeLessThanOrEqual(4);
  });
  it("accepts the raw final file without a fresh probe after a superseded answer", async () => {
    const app = await start();
    const file = join(app.root, "src/other.js");
    const files = createPreviewFiles(app.root, () => []);
    const restarts: string[] = [];
    let reply!: (text: string) => void;
    const response = new Promise<string>((resolve) => {
      reply = resolve;
    });
    let reads = 0;
    let probes = 0;
    const edits = createEdits({
      root: app.root,
      files,
      waitMs: 250,
      extensions: () => listExtensions(),
      async ask(address) {
        if (address.includes("?")) probes += 1;
        else if (++reads === 1) return response;
        return readFileSync(file, "utf8");
      },
      tell: () => {},
      restart: (reason) => restarts.push(reason),
    });
    files.note("/src/other.js");
    app.write("src/other.js", 'export const word = "v1";');
    edits.report("change", file);
    await Promise.resolve();
    app.write("src/other.js", 'export const word = "v2";');
    edits.report("change", file);
    reply("export {};");

    expect(await edits.open()).toBe(2);
    expect(probes).toBe(0);
    expect(restarts).toEqual([]);
  });

  it("ends an older settle cleanly when a newer edit arrives", async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "design-kit-settle-")),
    );
    stops.push(async () => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src/other.js"), 'export const word = "v0";');
    const files = createPreviewFiles(root, () => []);
    let rejects = false;
    let active = 0;
    let maxActive = 0;
    const restarts: string[] = [];
    const edits = createEdits({
      root,
      files,
      waitMs: 400,
      extensions: () => listExtensions(),
      ask: async (address) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await later(15);
        active -= 1;
        if (rejects) throw new Error("ERR_CLOSED_SERVER");
        if (address.includes("?"))
          return readFileSync(join(root, "src/other.js"), "utf8");
        return 'export const word = "v1";';
      },
      tell: () => {},
      restart: (reason) => restarts.push(reason),
    });
    await edits.open();
    files.note("/src/other.js");
    writeFileSync(join(root, "src/other.js"), 'export const word = "v1";');
    edits.report("change", join(root, "src/other.js"));
    writeFileSync(join(root, "src/other.js"), 'export const word = "v2";');
    edits.report("change", join(root, "src/other.js"));
    writeFileSync(join(root, "src/other.js"), 'export const word = "v3";');
    edits.report("change", join(root, "src/other.js"));
    // Builder serves intermediate v1 while disk has v3, so it must restart instead of returning v1.
    expect(await edits.open()).toBeNull();
    expect(restarts).toEqual(["The builder keeps the old src/other.js."]);
    expect(maxActive).toBeLessThanOrEqual(2);
    rejects = true;
    await later(50);
  });
});

// These came from the tests of the Vite plugin.
describe("a new file that takes over an import", () => {
  const FIRST = { palette: "src/palette/index.js" };
  it("shows in every new page, also before Vite sees the file", async () => {
    const app = await start();
    expect(await app.open()).toMatchObject(FIRST);
    app.write("src/palette.js", 'export const color = "blue";');
    expect(await app.open()).toBeNull();
    expect(app.restarts).toHaveLength(1);
    const next = await app.openAfterRestart();
    expect(next).toMatchObject({ palette: "src/palette.js" });
    rmSync(join(app.root, "src/palette.js"));
    expect(await app.open()).toBeNull();
    expect(await app.openAfterRestart()).toMatchObject(FIRST);
    expect(app.restarts).toHaveLength(2);
  });
  it("restarts Storybook when Vite sees the file, and when it is gone", async () => {
    const app = await start();
    await app.open();
    app.write("src/palette.ts", 'export const color = "blue";');
    app.see("add", "src/palette.ts");
    app.write("src/palette.js", 'export const color = "pink";');
    app.see("add", "src/palette.js");
    expect(app.restarts).toEqual(["src/palette.ts can take over an import."]);
    const next = await app.openAfterRestart();
    expect(next).toMatchObject({ palette: "src/palette.js" });
    // The new Vite can report a file that its pages already have.
    app.see("add", "src/palette.js");
    app.see("add", "src/palette.ts");
    expect(app.restarts).toHaveLength(1);
    rmSync(join(app.root, "src/palette.js"));
    app.see("unlink", "src/palette.js");
    expect(app.restarts[1]).toBe("src/palette.js is gone.");
  });
  it("restarts nothing for a file that no import leads to", async () => {
    const app = await start();
    await app.open();
    for (const name of ["src/unrelated.js", "src/.other.js.tmp"]) {
      app.write(name, "");
      app.see("add", name);
    }
    rmSync(join(app.root, "src/unrelated.js"));
    app.see("unlink", "src/unrelated.js");
    expect(app.told).toEqual([]);
    expect(app.restarts).toEqual([]);
  });
  it("is not the same as a saved file that Vite sees as added", async () => {
    const app = await start();
    await app.open();
    await app.open();
    const name = "src/palette/index.js";
    app.write(name, 'export const color = "pink";');
    app.see("add", name);
    expect(app.told).toEqual([{ urls: [`/${name}`], page: 1 }]);
    await app.open();
    expect(app.restarts).toEqual([]);
  });
  it("is not a file that only has the same name", async () => {
    const app = await start();
    await app.open();
    for (const name of ["src/unrelated/palette.test.js", "src/palette.d.ts"]) {
      app.write(name, "export {};");
      app.see("add", name);
    }
    expect(app.restarts).toEqual([]);
    // The one that wins the import still counts after them.
    app.write("src/palette.js", 'export const color = "blue";');
    app.see("add", "src/palette.js");
    expect(app.restarts).toHaveLength(1);
  });
  it("counts too when it is in a folder that no page has used", async () => {
    const app = await start();
    expect(await app.open()).toMatchObject(FIRST);
    app.write("first/palette.js", 'export const color = "blue";');
    app.see("add", "first/palette.js");
    expect(app.restarts).toHaveLength(1);
    const next = await app.openAfterRestart();
    expect(next).toMatchObject({ palette: "first/palette.js" });
  });
  it("counts too when it is a folder with an index file", async () => {
    const app = await start({
      initial: {
        "src/other.js": 'import "./part";',
        "src/part.jsx": "export {};",
      },
    });
    await later(150);
    await app.open();
    await app.load("/src/part.jsx");
    await app.open();
    app.write("src/part/header.jsx", "export {};");
    app.see("add", "src/part/header.jsx");
    expect(await app.open()).not.toBeNull();
    app.write("src/part/index.js", "export {};");
    app.see("add", "src/part/index.js");
    expect(app.restarts).toHaveLength(1);
  });
  it("restarts when an alias-folder file is deleted and another folder has a rival", async () => {
    const app = await start();
    app.write("first/palette.js", 'export const color = "blue";');
    await app.editsOpen();
    await app.load("/first/palette.js");
    rmSync(join(app.root, "first/palette.js"));
    app.see("unlink", "first/palette.js");
    expect(app.restarts).toEqual(["first/palette.js is gone."]);
  });
  it("restarts when a nested directory with a rival is added before the watcher reports it", async () => {
    const app = await start({
      initial: { "src/ui/card.tsx": "export const x = 1;" },
    });
    await app.open();
    await app.load("/src/ui/card.tsx");
    await app.open();
    app.write("src/own/ui/card.tsx", "export const x = 2;");
    expect(await app.open()).toBeNull();
    expect(app.restarts).toEqual([
      "src/own/ui/card.tsx can take over an import.",
    ]);
  });
  it("restarts when a rival is added in an existing alias folder before the watcher reports it", async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "design-kit-alias-folder-")),
    );
    stops.push(async () => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "src/palette"), { recursive: true });
    mkdirSync(join(root, "first"), { recursive: true });
    writeFileSync(
      join(root, "src/palette/index.js"),
      'export const color = "red";',
    );
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(root, "src/palette/index.js"), old, old);
    await later(150);
    const files = createPreviewFiles(root, () => [
      { find: "@/", replacement: `${root}/first/` },
    ]);
    const restarts: string[] = [];
    const edits = createEdits({
      root,
      files,
      extensions: () => listExtensions(),
      ask: async () => readFileSync(join(root, "src/palette/index.js"), "utf8"),
      tell: () => {},
      restart: (reason) => restarts.push(reason),
    });
    await edits.open();
    files.note("/src/palette/index.js");
    await edits.open();
    writeFileSync(
      join(root, "first/palette.js"),
      'export const color = "blue";',
    );
    expect(await edits.open()).toBeNull();
    expect(restarts).toEqual(["first/palette.js can take over an import."]);
  });
  it("does not restart when add writes dependencies to package.json", async () => {
    const app = await start();
    app.write("package.json", '{"name":"app","type":"module"}');
    await app.open();

    app.write(
      "package.json",
      '{"name":"app","type":"module","dependencies":{"a":"1.0.0"}}',
    );
    expect(await app.open()).not.toBeNull();
    app.see("change", "package.json");
    expect(await app.open()).not.toBeNull();
    expect(app.restarts).toEqual([]);
  });

  it("restarts when an install replaces a package, and not when it adds one", async () => {
    const app = await start();
    const install = (name: string, version: string) =>
      app.write(
        `node_modules/${name}/package.json`,
        JSON.stringify({ name, version }),
      );
    app.write("package.json", '{"dependencies":{"used":"1.0.0"}}');
    install("used", "1.0.0");
    const root = app.root;
    const files = createPreviewFiles(root, () => []);
    const restarts: [
      reason: string,
      kind: "file" | "package",
      file: string | undefined,
    ][] = [];
    const edits = createEdits({
      ...{ root, files, waitMs: 3000 },
      extensions: () => listExtensions(),
      ask: async () => null,
      tell: () => {},
      restart: (reason, kind, file) => restarts.push([reason, kind, file]),
    });
    app.write(
      "package.json",
      '{"dependencies":{"used":"1.0.0","fresh":"1.0.0"}}',
    );
    install("fresh", "1.0.0");
    app.write("yarn.lock", "fresh");
    expect(await edits.open()).toBe(0);
    install("used", "2.0.0");
    // Also without another preview.
    while (edits.lookAtPackages() === "waiting") await later(50);
    expect(restarts).toEqual([
      [
        "The package used changed from 1.0.0 to 2.0.0.",
        "package",
        "node_modules/used/package.json",
      ],
    ]);
    expect(await edits.open()).toBeNull();
  });

  it("waits through a package.json replacement that only changes dependencies", async () => {
    const app = await start({ waitMs: 300 });
    app.write("package.json", '{"name":"app","type":"module"}');
    await app.open();

    rmSync(join(app.root, "package.json"));
    app.see("unlink", "package.json");
    let opened = false;
    const opening = app.editsOpen().then((page) => {
      opened = true;
      return page;
    });
    await later(60);
    expect(opened).toBe(false);

    app.write(
      "package.json",
      '{"name":"app","type":"module","dependencies":{"a":"1.0.0"}}',
    );
    app.see("add", "package.json");
    expect(await opening).not.toBeNull();
    expect(app.restarts).toEqual([]);
  });

  it.each(["style", "sass", "less"])(
    "restarts when %s in a package.json leads to another sheet",
    async (field) => {
      const app = await start();
      app.write("src/tokens/package.json", `{"${field}":"./a.css"}`);
      app.write("src/tokens/a.css", "a { color: red }");
      await app.load("/src/tokens/a.css");
      app.write("src/tokens/package.json", `{"${field}":"./b.css"}`);
      app.see("change", "src/tokens/package.json");
      expect(app.restarts).toEqual(["src/tokens/package.json changed."]);
    },
  );

  it("restarts when a package.json that a loaded file can depend on changes", async () => {
    const app = await start();
    app.write("package.json", '{"name":"app"}');
    app.write("src/card/package.json", '{"main":"./entry.js"}');
    app.write("src/card/entry.js", "export const x = 1;");
    app.write("unrelated/package.json", '{"name":"other"}');
    const old = new Date(Date.now() - 60_000);
    for (const f of [
      "package.json",
      "src/card/package.json",
      "src/card/entry.js",
      "unrelated/package.json",
    ])
      utimesSync(join(app.root, f), old, old);
    await later(150);
    await app.open();
    await app.load("/src/card/entry.js");
    // Unrelated package.json causes no restart.
    app.write("unrelated/package.json", '{"name":"other2"}');
    app.see("change", "unrelated/package.json");
    expect(app.restarts).toEqual([]);
    // Ancestor package.json restarts Storybook.
    app.write("src/card/package.json", '{"main":"./other.js"}');
    app.see("change", "src/card/package.json");
    expect(app.restarts).toEqual(["src/card/package.json changed."]);
  });
});

describe("preview-files resolution", () => {
  it("keeps the normal address query and removes only the hot update time", async () => {
    const app = await start();
    const files = createPreviewFiles(app.root, () => []);
    const address = "/src/foo.js?item=a%20b&t=preview";
    files.note(address + "&t=1798662000000");
    expect(files.addressesOf(join(app.root, "src/foo.js"))).toEqual([address]);
  });

  it("follows root-relative CSS imports, trailing-slash aliases, tsconfig paths, and symlinks", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-pf-")));
    const shared = realpathSync(
      mkdtempSync(join(tmpdir(), "design-kit-shared-")),
    );
    stops.push(async () => {
      rmSync(root, { recursive: true, force: true });
      rmSync(shared, { recursive: true, force: true });
    });
    mkdirSync(join(root, "src/parts"), { recursive: true });
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { paths: { "~/*": ["./src/*"] } } }),
    );
    writeFileSync(
      join(root, "src/app.css"),
      '@import "/src/parts/root-rel.css";\n@import "@/parts/mid.css";\n@import "~/parts/ts-alias.css";\n',
    );
    writeFileSync(join(root, "src/parts/root-rel.css"), "a { color: red; }");
    writeFileSync(join(root, "src/parts/mid.css"), '@import "./deep.css";');
    writeFileSync(join(root, "src/parts/deep.css"), "b { color: green; }");
    writeFileSync(join(root, "src/parts/ts-alias.css"), "c { color: blue; }");
    writeFileSync(join(shared, "card.ts"), "export const x = 1;");
    symlinkSync(shared, join(root, "src/shared"));

    const files = createPreviewFiles(root, () => [
      { find: "@/", replacement: `${root}/src/` },
    ]);
    files.note("/src/app.css");
    files.note("/src/shared/card.ts");

    expect(files.has(pathOf(root, "src/parts/root-rel.css"))).toBe(true);
    expect(files.addressesOf(pathOf(root, "src/parts/root-rel.css"))).toEqual([
      "/src/app.css",
    ]);
    expect(files.has(pathOf(root, "src/parts/mid.css"))).toBe(true);
    expect(files.has(pathOf(root, "src/parts/deep.css"))).toBe(true);
    expect(files.addressesOf(pathOf(root, "src/parts/deep.css"))).toEqual([
      "/src/app.css",
    ]);
    expect(files.has(pathOf(root, "src/parts/ts-alias.css"))).toBe(true);
    expect(files.has(pathOf(root, "src/shared/card.ts"))).toBe(true);
    expect(files.has(pathOf(shared, "card.ts"))).toBe(true);
    expect(files.addressesOf(pathOf(shared, "card.ts"))).toEqual([
      "/src/shared/card.ts",
    ]);
  });
});

describe("fileAtAddress", () => {
  it.each([
    ["/src/other.js?t=12", "src/other.js"],
    ["/src/a%20b.js", "src/a b.js"],
    ["/src/gone.js", null],
    ["/src", null],
    ["/@id/__x00__virtual:a", null],
    ["/@vite/client", null],
    ["/node_modules/react/index.js", null],
    ["/%", null],
  ])("finds %s in %s", async (address, expected) => {
    const app = await start();
    app.write("src/a b.js", "");
    const file = fileAtAddress(app.root, address);
    expect(file).toBe(expected && pathOf(app.root, expected));
    // As Vite does, so on Windows it is `/@fs/C:/app/src/other.js`.
    const other = pathOf(app.root, "src/other.js");
    const outside = fileAtAddress("/nowhere", posix.join("/@fs", other));
    expect(outside).toBe(other);
  });
  it("normalizes Windows drive-letter paths and /@fs/ addresses on any platform", () => {
    expect(parseDevAddress("C:/app", "/src/Card.tsx", "win32")).toBe(
      "C:/app/src/Card.tsx",
    );
    expect(parseDevAddress("C:\\app", "/@fs/c:/repo/Card.tsx", "win32")).toBe(
      "c:/repo/Card.tsx",
    );
    expect(parseDevAddress("C:\\app", "/@fs/C:/repo/Card.tsx", "win32")).toBe(
      "C:/repo/Card.tsx",
    );
    expect(pathKey("C:\\app\\src\\Card.tsx", "win32")).toBe(
      pathKey("c:/app/src/card.tsx", "win32"),
    );
    expect(pathKey("/app/src/Card.tsx", "linux")).not.toBe(
      pathKey("/app/src/card.tsx", "linux"),
    );
  });
});
