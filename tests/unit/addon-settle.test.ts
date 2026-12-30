import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer, type InlineConfig, type Plugin } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import {
  createEdits,
  snapshotPaths,
  type FileEvent,
} from "../../src/addon/edits";
import { createPreviewFiles } from "../../src/addon/preview-files";
import { listExtensions } from "../../src/review/takeover";

const later = (ms: number) => new Promise((done) => setTimeout(done, ms));
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

/** The addon beside a real Vite that answers over HTTP, as in Storybook. */
async function start({
  files: content,
  plugins = () => [],
  css = {},
  waitMs = 1500,
}: {
  files: Record<string, string>;
  plugins?: (root: string) => Plugin[];
  css?: InlineConfig["css"];
  waitMs?: number;
}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-settle-")));
  const write = (name: string, text: string) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  };
  const before = new Date(Date.now() - 60_000);
  for (const [name, text] of Object.entries(content)) {
    write(name, text);
    utimesSync(join(root, name), before, before);
  }
  // The addon allows 100 ms between the clocks of files and pages.
  await later(150);
  const start = snapshotPaths(root);
  const vite = await createServer({
    ...{ root, configFile: false, logLevel: "silent", css },
    optimizeDeps: { noDiscovery: true },
    server: {
      ...{ middlewareMode: true, ws: false },
      watch: { usePolling: true, interval: 100_000 },
    },
    plugins: plugins(root),
  });
  const http = createHttpServer((request, response) => {
    vite.middlewares(request, response, () => {
      response.statusCode = 404;
      response.end();
    });
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  const address = http.address();
  if (address === null || typeof address === "string")
    throw new Error("No port");
  const origin = `http://127.0.0.1:${address.port}`;
  stops.push(async () => {
    http.closeAllConnections();
    await new Promise<void>((done) => http.close(() => done()));
    await vite.close();
    rmSync(root, { recursive: true, force: true });
  });
  const files = createPreviewFiles(root, () => []);
  const restarts: string[] = [];
  const asked: string[] = [];
  const edits = createEdits({
    ...{ root, files, start, waitMs },
    extensions: () => listExtensions(),
    async ask(path, signal) {
      asked.push(path);
      const response = await fetch(origin + path, { signal });
      return response.ok ? await response.text() : { status: response.status };
    },
    tell: () => {},
    restart: (reason) => restarts.push(reason),
  });
  return {
    ...{ root, write, restarts, asked, edits },
    /** What a preview loads. */
    async load(path: string) {
      files.note(path);
      return (await fetch(origin + path)).text();
    },
    /** The watcher sees a file now. */
    see(event: FileEvent, name: string) {
      const file = join(root, name);
      vite.watcher.emit(event, file);
      vite.watcher.emit("all", event, file);
      edits.report(event, file);
    },
    edit(name: string, text: string) {
      write(name, text);
      this.see("change", name);
    },
  };
}

const SHEETS = {
  "src/app.css": '@import "./tokens.css";\na { color: red }',
  "src/tokens.css": "b { color: red }",
};

/** Gives its own text for a sheet until the hook has ended. */
function cachedSheet(root: string, delayMs: number): Plugin {
  let cache = "/* v0 */ .x { color: red }";
  let edits = 0;
  return {
    name: "cached-sheet",
    enforce: "pre",
    async watchChange(id) {
      if (!id.endsWith("app.css")) return;
      const text = `/* v${(edits += 1)} */ .x { color: blue }`;
      await later(delayMs);
      cache = text;
    },
    transform: (_, id) =>
      id.split("?")[0] === join(root, "src/app.css").replaceAll("\\", "/")
        ? cache
        : undefined,
  };
}

describe("an edit that a plugin serves late", () => {
  it("waits while both answers are the old one", async () => {
    const app = await start({
      files: SHEETS,
      plugins: (root) => [cachedSheet(root, 500)],
    });
    expect(await app.load("/src/app.css")).toContain("v0");
    await later(200);
    app.edit("src/app.css", "a { color: blue }");
    expect(await app.edits.open()).toBe(1);
    expect(await app.load("/src/app.css")).toContain("v1");
    expect(app.restarts).toEqual([]);
  });
  it("restarts when the first of two edits has not been proven", async () => {
    const app = await start({
      files: SHEETS,
      plugins: (root) => [cachedSheet(root, 300)],
      waitMs: 4000,
    });
    await app.load("/src/app.css");
    await later(200);
    app.edit("src/app.css", "a { color: blue }");
    await later(200);
    app.edit("src/app.css", "a { color: green }");
    expect(await app.edits.open()).toBeNull();
    expect(app.restarts).toHaveLength(1);
  });
  it("restarts Storybook when the answer never changes", async () => {
    const app = await start({
      files: SHEETS,
      plugins: (root) => [cachedSheet(root, 5000)],
      waitMs: 400,
    });
    await app.load("/src/app.css");
    await later(200);
    app.edit("src/app.css", "a { color: blue }");
    expect(await app.edits.open()).toBeNull();
    expect(app.restarts).toEqual(["The builder keeps the old src/app.css."]);
  });
  it("takes no answer for an address that changed before its first answer", async () => {
    const app = await start({
      files: SHEETS,
      plugins: (root) => [cachedSheet(root, 5000)],
      waitMs: 400,
    });
    const loading = app.load("/src/app.css");
    app.edit("src/app.css", "a { color: blue }");
    await loading;
    expect(await app.edits.open()).toBeNull();
  });
});

describe("an edit whose two answers never agree", () => {
  const cases: [string, Parameters<typeof start>[0], string, string][] = [
    [
      "class names with a hash of the address",
      {
        files: { "src/card.module.css": ".box { color: red }" },
        css: { modules: { generateScopedName: "[name]_[hash:base64:5]" } },
      },
      "src/card.module.css",
      ".box { color: blue }",
    ],
    [
      "a plugin that compares the exact address",
      {
        files: SHEETS,
        plugins: (root) => [
          {
            name: "exact",
            enforce: "pre",
            transform: (code, id) =>
              id === join(root, "src/app.css").replaceAll("\\", "/")
                ? `${code}\n/* exact */`
                : undefined,
          },
        ],
      },
      "src/app.css",
      '@import "./tokens.css";\na { color: blue }',
    ],
    [
      "a plugin that puts the comparison query in a CSS string",
      {
        files: SHEETS,
        plugins: () => [
          {
            name: "query-content",
            enforce: "pre",
            transform(code, id) {
              if (!id.includes("app.css")) return;
              const query = id.includes("?__design_kit_check=1")
                ? "?__design_kit_check=1"
                : "";
              return `${code} .query { content: "${query}" }`;
            },
          },
        ],
      },
      "src/app.css",
      '@import "./tokens.css";\na { color: blue }',
    ],
    [
      "a number that counts the answers",
      {
        files: SHEETS,
        plugins: () => {
          let count = 0;
          return [
            {
              name: "count",
              enforce: "pre",
              transform: (code, id) =>
                id.includes("app.css")
                  ? `/* ${(count += 1)} */\n${code}`
                  : undefined,
            },
          ];
        },
      },
      "src/app.css",
      '@import "./tokens.css";\na { color: blue }',
    ],
  ];
  it.each(cases)("restarts for %s", async (_, options, name, text) => {
    const app = await start(options);
    await app.load(`/${name}`);
    await later(250);
    app.edit(name, text);
    expect(await app.edits.open()).toBeNull();
    expect(app.restarts).toHaveLength(1);
  });
  it("restarts when a second edit comes before the first arrived", async () => {
    const [[, options, name, text]] = [cases[0]!];
    const app = await start(options);
    await app.load(`/${name}`);
    await later(250);
    app.edit(name, text);
    app.edit(name, text.replace("blue", "green"));
    expect(await app.edits.open()).toBeNull();
  });
});

describe("an edit that keeps the answer", () => {
  it("of an imported picture and of ?url needs no restart", async () => {
    const app = await start({
      files: { "src/icon.svg": "<svg/>", "src/data.json": '{"a":1}' },
      waitMs: 500,
    });
    await app.load("/src/icon.svg?import");
    await app.load("/src/icon.svg");
    await app.load("/src/data.json?url");
    await later(200);
    app.edit("src/icon.svg", "<svg><g/></svg>");
    app.edit("src/data.json", '{"a":2}');
    expect(await app.edits.open()).toBe(2);
    expect(app.restarts).toEqual([]);
  });
  it("of a comment in a sheet restarts when the answer stays the same", async () => {
    const app = await start({
      files: SHEETS,
      plugins: () => [
        {
          name: "minify",
          enforce: "pre",
          transform: (code, id) =>
            id.includes(".css")
              ? code.replace(/\/\*.*?\*\//g, "").trim()
              : undefined,
        },
      ],
      waitMs: 500,
    });
    await app.load("/src/app.css");
    await later(200);
    app.edit("src/app.css", `/* Colors */ ${SHEETS["src/app.css"]}`);
    expect(await app.edits.open()).toBeNull();
    expect(app.restarts).toHaveLength(1);
  });
});

it("counts a watcher event with an empty file and the following write as two edits", async () => {
  const app = await start({ files: { "src/a.js": "export const a = 1;" } });
  await app.load("/src/a.js");
  await later(200);
  app.edit("src/a.js", "");
  // The watcher drops a second event that comes this soon.
  app.write("src/a.js", "export const a = 2;");
  expect(await app.edits.open()).toBeNull();
  expect(app.restarts).toHaveLength(1);
});

it("restarts when two sheets of one address change together", async () => {
  const app = await start({ files: SHEETS, waitMs: 3000 });
  await app.load("/src/app.css");
  await later(200);
  app.write("src/app.css", '@import "./tokens.css";\na { color: blue }');
  app.edit("src/tokens.css", "b { color: blue }");
  expect(await app.edits.open()).toBeNull();
  expect(app.restarts).toHaveLength(1);
});

it.each(["my style.css", "[id].css", "(group).css", "@tokens.css"])(
  "settles an edit of %s",
  async (name) => {
    const app = await start({
      files: { [`src/${name}`]: "a { color: red }" },
      waitMs: 500,
    });
    const address = `/src/${encodeURI(name)}`;
    await app.load(address);
    await later(200);
    app.edit(`src/${name}`, "a { color: blue }");
    expect(await app.edits.open()).toBe(1);
    expect(await app.load(address)).toContain("blue");
    expect(app.restarts).toEqual([]);
  },
);

it("asks twice at most for a new address, however many previews load it", async () => {
  const app = await start({ files: SHEETS });
  await Promise.all(
    Array.from({ length: 40 }, async () => {
      await app.edits.open();
      await app.load("/src/app.css");
    }),
  );
  await later(200);
  expect(app.asked).toHaveLength(2);
});

describe("proof at the normal address", () => {
  it.each([
    ["one edit with a different answer", "single", true],
    ["first load of a new path", "new", true],
    ["answer is the file", "raw", true],
    ["an unchanged answer with a changed selector", "selector", false],
    ["two equal answers after an edit before the first load", "first", false],
    ["a hashed CSS module edited before the first load", "first-module", false],
    ["two equal intermediate answers that stay the same", "twice", false],
    ["an old script with a source map filled from disk", "map", false],
  ] as const)("%s", async (_, scenario, shouldOpen) => {
    const name =
      scenario === "map"
        ? "src/card.js"
        : scenario === "first-module"
          ? "src/card.module.css"
          : "src/card.css";
    const address = `/${name}`;
    const old =
      scenario === "map"
        ? 'export const label = "old";'
        : "a/**/.active { color: red }";
    const edited =
      scenario === "map"
        ? 'export const label = "new";'
        : "a .active { color: blue }";
    let cached = old;
    const late = new Set(["selector", "first", "twice", "map"]).has(scenario);
    // A plugin can return an older answer even after the watcher ran. An empty
    // map lets Vite fill sourcesContent from the newer file on some transforms.
    const app = await start({
      files: scenario === "new" ? {} : { [name]: old },
      waitMs: scenario === "twice" ? 2200 : 450,
      css: {
        modules: { generateScopedName: "[name]_[local]_[hash:base64:5]" },
      },
      plugins: () =>
        late
          ? [
              {
                name: "late-transform-cache",
                enforce: "pre",
                transform(_, id) {
                  if (id.split("?")[0]?.endsWith(name))
                    return {
                      code: cached,
                      map:
                        scenario === "map"
                          ? {
                              version: 3,
                              mappings: "AAAA",
                              names: [],
                              sources: [name],
                            }
                          : null,
                    };
                },
              },
            ]
          : [],
    });
    const url = scenario === "raw" ? address + "?direct" : address;
    const isFirst = scenario === "first" || scenario === "first-module";
    if (!isFirst && scenario !== "new") {
      await app.load(url);
      await later(200);
    }
    if (scenario === "new") {
      app.write(name, edited);
      app.see("add", name);
      await app.load(url);
    } else {
      app.edit(
        name,
        scenario === "selector" ? "a .active { color: red }" : edited,
      );
      if (isFirst) await app.load(url);
    }
    if (scenario === "twice") {
      app.edit(name, "a .active { color: green }");
      cached = edited;
      app.see("change", name);
    }
    expect((await app.edits.open()) !== null).toBe(shouldOpen);
    expect(app.restarts).toHaveLength(shouldOpen ? 0 : 1);
  });
});

it("restarts if the first add event follows two contents at a new path", async () => {
  const name = "src/card.css";
  let cached = "";
  const app = await start({
    files: {},
    waitMs: 500,
    plugins: () => [
      {
        name: "cache-before-add",
        enforce: "pre",
        transform: (_, id) => (id.includes("card.css") ? cached : undefined),
      },
    ],
  });
  cached = ".card { color: red }";
  app.write(name, cached);
  await later(25);
  app.write(name, ".card { color: blue }");
  app.see("add", name);
  expect(await app.load("/" + name)).toContain("red");
  expect(await app.edits.open()).toBeNull();
  expect(app.restarts).toHaveLength(1);
});
