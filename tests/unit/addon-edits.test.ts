import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { createServer, type Plugin, type ViteDevServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import {
  createEdits,
  type Edits,
  type FileEvent,
  sourceIn,
} from "../../src/addon/edits";
import {
  createPreviewFiles,
  fileAtAddress,
  pathOf,
  type PreviewFiles,
} from "../../src/addon/preview-files";
import { listExtensions } from "../../src/addon/takeover";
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
}: { plugins?: Plugin[]; waitMs?: number } = {}) {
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
  async function boot() {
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
      ...{ root, files, waitMs },
      extensions: () => listExtensions(),
      ask: (address) => serve(current, address).catch(() => null),
      tell: (edit) => told.push(edit),
      restart: (reason) => {
        restarts.push(reason);
        isStopped = true;
      },
    });
  }
  /** As in Vite's answer, the map is a part of the code when there is one. */
  async function serve(vite: ViteDevServer, address: string) {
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
    ...{ root, write, told, restarts, load },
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
    const app = await start();
    app.write("src/other.js", 'import "./part";');
    app.write("src/part.jsx", "export {};");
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
});

describe("sourceIn", () => {
  it("reads the text of the file from Vite's own answer", async () => {
    const app = await start();
    await app.open();
    const text = readFileSync(join(app.root, "src/other.js"), "utf8");
    const map = { sourcesContent: [text] };
    const data = Buffer.from(JSON.stringify(map)).toString("base64");
    const start_ = "//# sourceMappingURL=data:application/json;";
    expect(sourceIn(`a\n${start_}base64,${data}`)).toBe(text);
    expect(sourceIn(`a\n${start_}charset=utf-8;base64,${data}\n`)).toBe(text);
    expect(sourceIn("a")).toBeNull();
    expect(sourceIn(`a\n${start_}base64,AAAA`)).toBeNull();
  });
});
