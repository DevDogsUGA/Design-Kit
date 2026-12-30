import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize } from "node:path";
import { createServer, defaultClientConditions } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findLoadedFile, type Loader } from "../../src/core/imports";
import { createPackageScanner } from "../../src/review/package-names";
import { createPackageFinder } from "../../src/review/packages";
import {
  fileAt,
  findRepository,
  isPackageFile,
  isPackagePath,
} from "../../src/review/repository";

let root: string;
let app: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-packages-")));
  app = join(root, "apps/web");
  mkdirSync(app, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: root });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, content = ""): string {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function link(target: string, path: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  symlinkSync(join(root, target), join(root, path));
}

describe("a path that leads out of the app", () => {
  it.each([
    "../../packages/sdk/palette.css",
    "../other/theme.css",
    "../../a b.css",
  ])("may be %s", (path) => {
    expect(isPackagePath(path, "apps/web")).toBe(true);
  });

  it.each([
    "../../../outside.css",
    "../../../../../etc/passwd",
    "/etc/passwd",
    "src/app.css",
    "./../other/theme.css",
    "../",
    "../..",
    "../../",
    "../other/",
    "../other/../../../outside.css",
    "../other/./theme.css",
    "../other//theme.css",
    "..//other/theme.css",
    "../web/src/app.css",
    "../../apps/web/design-kit.json",
    "../../apps/other/theme.css",
    "../../.git/config",
    "../../.GIT/config",
    "../../packages/sdk/.git/hooks/pre-commit",
    "../../node_modules/x/a.css",
    "../..\\outside.css",
    "../C:/outside.css",
    "../other/a\0.css",
  ])("may not be %j", (path) => {
    expect(isPackagePath(path, "apps/web")).toBe(false);
  });

  it("may not exist when the app is the repository", () => {
    expect(isPackagePath("../other/theme.css", "")).toBe(false);
  });

  it("leads to a file only inside the repository", () => {
    const palette = write("packages/sdk/palette.css");
    const outside = mkdtempSync(join(tmpdir(), "design-kit-outside-"));
    writeFileSync(join(outside, "secret.css"), "");
    symlinkSync(outside, join(root, "packages/linked"));
    link("apps/web", "packages/app");
    write("apps/web/src/app.css");
    write("apps/web/node_modules/x/a.css");
    link("apps/web/node_modules/x", "packages/x");

    expect(fileAt(app, "../../packages/sdk/palette.css")).toBe(palette);
    expect(fileAt(app, "../../packages/sdk")).toBeNull();
    expect(fileAt(app, "../../packages/sdk/gone.css")).toBeNull();
    expect(fileAt(app, "../../packages/linked/secret.css")).toBeNull();
    expect(fileAt(app, "../../packages/app/src/app.css")).toBeNull();
    expect(fileAt(app, "../../packages/x/a.css")).toBeNull();
    expect(fileAt(app, "src/app.css")).toBe(join(app, "src/app.css"));
    rmSync(outside, { recursive: true });
  });

  it("leads out of the repository through no link of the app", () => {
    const outside = mkdtempSync(join(tmpdir(), "design-kit-outside-"));
    writeFileSync(join(outside, "other.css"), "");
    write("apps/web/src/app.css");
    write("apps/web/node_modules/x/a.css");
    write("apps/web/src/.git/config");
    write("packages/sdk/palette.css");
    symlinkSync(outside, join(app, "src/linked"));
    link("apps/web/node_modules/x", "apps/web/src/x");
    link("packages/sdk", "apps/web/src/sdk");

    for (const path of [
      "src/linked/other.css",
      "src/x/a.css",
      "node_modules/x/a.css",
      "src/.git/config",
      "/etc/hosts",
    ])
      expect(fileAt(app, path)).toBeNull();
    const inside = join(app, "src/sdk/palette.css");
    expect(fileAt(app, "src/sdk/palette.css")).toBe(inside);
    // Without Git, the app is the limit.
    rmSync(join(root, ".git"), { recursive: true });
    expect(fileAt(app, "src/sdk/palette.css")).toBeNull();
    expect(fileAt(app, "src/app.css")).toBe(join(app, "src/app.css"));
    rmSync(outside, { recursive: true });
  });

  it("belongs to no repository without Git", () => {
    rmSync(join(root, ".git"), { recursive: true });
    write("packages/sdk/palette.css");
    expect(findRepository(app)).toBeNull();
    expect(fileAt(app, "../../packages/sdk/palette.css")).toBeNull();
  });

  it("is a file of another package", () => {
    const repository = findRepository(app)!;
    expect(repository).toEqual({ root, app, place: "apps/web" });
    const isOne = (path: string) => isPackageFile(join(root, path), repository);
    expect(isOne("packages/sdk/palette.css")).toBe(true);
    expect(isOne("apps/web/src/app.css")).toBe(false);
    expect(isOne("apps/website/src/app.css")).toBe(true);
    expect(isOne("node_modules/x/a.css")).toBe(false);
    expect(isOne("../outside.css")).toBe(false);
  });
});

describe("the package finder", () => {
  const find = (path: string, loader: Loader = "script") =>
    createPackageFinder().find(path, join(app, "src/a.ts"), loader);

  it("follows exports, and a link to a package of the repository", () => {
    write(
      "packages/sdk/package.json",
      JSON.stringify({
        name: "@acme/sdk",
        exports: {
          "./brand": { types: "./brand.d.ts", import: "./dist/brand.js" },
          "./brand/*.css": "./dist/*.css",
          "./types": { types: "./types.d.ts" },
        },
      }),
    );
    link("packages/sdk", "apps/web/node_modules/@acme/sdk");
    const folder = join(root, "packages/sdk");
    expect(find("@acme/sdk/brand")).toEqual({
      name: "@acme/sdk",
      folder,
      target: join(folder, "dist/brand.js"),
      isType: false,
    });
    expect(find("@acme/sdk/types")).toMatchObject({
      target: null,
      isType: true,
    });
    expect(find("@acme/sdk/brand/palette.css", "css")?.target).toBe(
      join(folder, "dist/palette.css"),
    );
    expect(find("@acme/sdk/other")).toEqual({
      name: "@acme/sdk",
      folder,
      target: null,
      isType: false,
    });
    expect(find("nobody")).toBeNull();
    expect(find("./a")).toBeNull();
  });

  it("uses the main file, and a style sheet for a style sheet", () => {
    write(
      "node_modules/x/package.json",
      '{ "name": "x", "main": "a.cjs", "module": "a.mjs", "style": "a.css" }',
    );
    write("node_modules/y/package.json", '{ "name": "y" }');
    const folder = join(root, "node_modules");
    expect(find("x")?.target).toBe(join(folder, "x/a.mjs"));
    expect(find("x", "css")?.target).toBe(join(folder, "x/a.css"));
    expect(find("x/b/c.js")?.target).toBe(join(folder, "x/b/c.js"));
    expect(find("y")?.target).toBe(join(folder, "y/index.js"));
  });

  it("looks again after an install", () => {
    const finder = createPackageFinder();
    const from = join(app, "src/a.ts");
    expect(finder.find("x", from, "script")).toBeNull();
    finder.refresh();
    expect(finder.version()).toBe(0);
    write("node_modules/x/package.json", '{ "name": "x" }');
    finder.refresh();
    expect(finder.version()).toBe(1);
    expect(finder.find("x", from, "script")?.name).toBe("x");
  });

  it("names the package of a file", () => {
    write("packages/sdk/package.json", '{ "name": "@acme/sdk" }');
    // It only says how to read the files beside it.
    write("packages/sdk/dist/package.json", '{ "type": "module" }');
    expect(
      createPackageFinder().packageOf(join(root, "packages/sdk/dist/a.js")),
    ).toEqual({ name: "@acme/sdk", folder: join(root, "packages/sdk") });
  });
});

/** The value of `imports` or `exports`, what the code imports, and the file. */
type MapCase = [name: string, map: object, path: string, file: string];

describe("a map in package.json leads to the file that Vite loads", () => {
  const FILES = ["a", "b", "dist/a", "dist/lib/a", "src/a", "dist/$&", "up/a"];
  /** Asks Vite with the conditions that Storybook sets, and then the finder. */
  async function compare(
    [, map, path, file]: MapCase,
    kind: "imports" | "exports",
    isStyle: boolean,
  ) {
    const extension = isStyle ? ".css" : ".js";
    const loader = isStyle ? "css" : "script";
    const manifest = JSON.stringify({ name: "x", [kind]: map });
    write("node_modules/x/package.json", manifest);
    for (const name of FILES) write(`node_modules/x/${name}${extension}`);
    const from =
      kind === "imports"
        ? join(root, "node_modules/x/index.js")
        : join(app, "a.js");
    const vite = await createServer({
      root: app,
      configFile: false,
      logLevel: "silent",
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true },
      resolve: {
        conditions: [
          "storybook",
          "stories",
          "test",
          ...defaultClientConditions,
        ],
      },
    });
    try {
      const { client } = vite.environments;
      // As Vite does for `@import`.
      const resolveStyle = vite.config.createResolver({
        extensions: [".css"],
        mainFields: ["style"],
        conditions: ["style", "development|production"],
        tryIndex: false,
        preferRelative: true,
      });
      const loaded = isStyle
        ? await resolveStyle(path, from)
        : (await client.pluginContainer.resolveId(path, from))?.id;
      const wanted = join(root, "node_modules/x", file);
      // Vite writes every path with "/".
      expect(loaded && normalize(loaded)).toBe(wanted);
      const finder = createPackageFinder();
      if (kind === "exports")
        expect(finder.find(path, from, loader)?.target).toBe(wanted);
      else {
        const found = finder.findImport(path, from, loader);
        expect(found && join(dirname(found.from), found.target)).toBe(wanted);
      }
    } finally {
      await vite.close();
    }
  }

  it.each<MapCase>([
    [
      "stories",
      { "#p": { stories: "./a.js", default: "./b.js" } },
      "#p",
      "a.js",
    ],
    ["test", { "#p": { test: "./a.js", default: "./b.js" } }, "#p", "a.js"],
    [
      "the longest pattern",
      { "#lib/*": "./b.js", "#*.m.js": "./dist/*.js" },
      "#lib/a.m.js",
      "dist/lib/a.js",
    ],
    [
      "a pattern with a longer end",
      { "#lib/*": "./dist/*", "#lib/*.js": "./src/*.js" },
      "#lib/a.js",
      "src/a.js",
    ],
    [
      "no empty match",
      { "#palette*": "./b.js", "#pal*": "./a.js" },
      "#palette",
      "a.js",
    ],
    ["a dollar sign", { "#*": "./dist/*.js" }, "#$&", "dist/$&.js"],
    [
      "a blocked condition in a list",
      { "#p": [{ browser: null, default: "./b.js" }, "./a.js"] },
      "#p",
      "a.js",
    ],
    ["a second entry", { "#p": "#q", "#q": "./a.js" }, "#p", "a.js"],
    [
      "the pattern for a second entry",
      { "#p": "#lib/a.m.js", "#*.m.js": "./b.js", "#lib/*": "./a.js" },
      "#p",
      "a.js",
    ],
  ])("for an import with %s", async (...entry) => {
    await compare(entry, "imports", false);
  });

  it.each<MapCase>([
    ["stories", { ".": { stories: "./a.js", default: "./b.js" } }, "x", "a.js"],
    [
      "a pattern with a longer end",
      { "./lib/*": "./dist/*", "./lib/*.js": "./src/*.js" },
      "x/lib/a.js",
      "src/a.js",
    ],
    [
      "the longest start",
      { "./*.m.js": "./b.js", "./lib/*": "./a.js" },
      "x/lib/a.m.js",
      "a.js",
    ],
    ["an empty match", { "./lib*": "./a.js" }, "x/lib", "a.js"],
    [
      "a blocked condition",
      { ".": { browser: null, default: "./a.js" } },
      "x",
      "a.js",
    ],
  ])("for an export with %s", async (...entry) => {
    await compare(entry, "exports", false);
  });

  it.each<MapCase>([
    [
      "browser, stories and style",
      {
        "#p": { browser: "./b.css", stories: "./b.css", style: "./a.css" },
      },
      "#p",
      "a.css",
    ],
    ["a second entry", { "#p": "#q", "#q": "./a.css" }, "#p", "a.css"],
  ])("for a style sheet with %s", async (...entry) => {
    await compare(entry, "imports", true);
  });

  it("and ends at a loop, as in Vite", () => {
    const imports = { "#p": "#q", "#q": "#p", "#self": "#self" };
    write("node_modules/x/package.json", JSON.stringify({ imports }));
    write("node_modules/x/index.js");
    const from = join(root, "node_modules/x/index.js");
    const finder = createPackageFinder();
    for (const path of ["#p", "#self"]) {
      const target = finder.findImport(path, from, "script")?.target;
      expect(target).toMatch(/^#/);
      expect(finder.find(target ?? "", from, "script")).toBeNull();
    }
  });
});

describe("an import in a sheet leads to the file that Vite loads", () => {
  /** Vite's own settings for each language, from `createCSSResolvers`. */
  const OPTIONS = {
    sass: {
      extensions: [".scss", ".sass", ".css"],
      mainFields: ["sass", "style"],
      conditions: ["sass", "style", "development|production"],
      ...{ tryIndex: true, tryPrefix: "_" },
      ...{ preferRelative: true, skipMainField: true },
    },
    less: {
      extensions: [".less", ".css"],
      mainFields: ["less", "style"],
      conditions: ["less", "style", "development|production"],
      ...{ tryIndex: false, preferRelative: true },
    },
  };
  const manifest = (fields: object) => JSON.stringify({ name: "x", ...fields });
  const IN_X = "node_modules/x/";

  /** The loader, the import, the files that are there, and what Vite loads. */
  it.each<["sass" | "less", string, Record<string, string>, string | null]>([
    ["sass", "./a", { "a.css": "", "a/index.scss": "" }, "a.css"],
    ["sass", "./a", { "a.scss": "", "a.sass": "", "a.css": "" }, "a.scss"],
    ["sass", "./a", { "a.sass": "", "_a.scss": "" }, "a.sass"],
    ["sass", "./a.scss", { "a.scss": "", "_a.scss": "" }, "a.scss"],
    ["sass", "./a.scss", { "_a.scss": "" }, "_a.scss"],
    ["sass", "./a", { "_a.sass": "", "_a.css": "" }, "_a.sass"],
    ["sass", "./a", { "a/index.css": "", "a/_index.scss": "" }, "a/index.css"],
    ["sass", "./a", { "a/_index.sass": "", "_a.scss": "" }, "a/_index.sass"],
    ["sass", "./a.b", { "_a.b.scss": "" }, "_a.b.scss"],
    ["sass", "./a", { "a.less": "", "a.ts": "", "_a/a.scss": "" }, null],
    ["less", "./a", { "a.less": "", "a.css": "" }, "a.less"],
    ["less", "./a", { "_a.less": "", "a/index.less": "" }, null],
    [
      "sass",
      "x",
      {
        [`${IN_X}package.json`]: manifest({ sass: "b.scss", main: "a.js" }),
        ...{ [`${IN_X}a.js`]: "", [`${IN_X}b.scss`]: "" },
      },
      `${IN_X}b.scss`,
    ],
    [
      "sass",
      "x",
      {
        [`${IN_X}package.json`]: manifest({ main: "a.js" }),
        ...{ [`${IN_X}a.js`]: "", [`${IN_X}_index.scss`]: "" },
      },
      `${IN_X}_index.scss`,
    ],
    [
      "sass",
      "x/b",
      {
        [`${IN_X}package.json`]: manifest({
          exports: { "./b": { sass: "./_c.scss", default: "./a.js" } },
        }),
        ...{ [`${IN_X}a.js`]: "", [`${IN_X}_c.scss`]: "" },
      },
      `${IN_X}_c.scss`,
    ],
    [
      "less",
      "x",
      {
        [`${IN_X}package.json`]: manifest({ less: "b.less", style: "a.css" }),
        ...{ [`${IN_X}a.css`]: "", [`${IN_X}b.less`]: "" },
      },
      `${IN_X}b.less`,
    ],
  ])("%s %s with %j", async (loader, path, files, expected) => {
    for (const [name, content] of Object.entries(files))
      write(`apps/web/${name}`, content);
    const from = write(`apps/web/entry.${loader === "sass" ? "scss" : loader}`);
    const vite = await createServer({
      root: app,
      configFile: false,
      logLevel: "silent",
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true },
    });
    try {
      const resolveSheet = vite.config.createResolver(OPTIONS[loader]);
      const loaded = await resolveSheet(path, from);
      const wanted = expected && join(app, expected);
      expect(loaded ? normalize(loaded) : null).toBe(wanted);
      const target = path.startsWith(".")
        ? join(app, path)
        : createPackageFinder().find(path, from, loader)?.target;
      expect(target && findLoadedFile(target, loader)).toBe(wanted);
    } finally {
      await vite.close();
    }
  });
});

describe("the names in a package", () => {
  const read = (path: string, names?: string[], loader: Loader = "script") => {
    const found = createPackageScanner(createPackageFinder()).read({
      path,
      from: join(app, "src/a.tsx"),
      loader,
      ...(names && { names }),
    });
    return {
      tokens: [...found.tokens].sort(),
      classes: [...found.classes].sort(),
    };
  };
  beforeEach(() => write("node_modules/x/package.json", '{ "name": "x" }'));

  it("are the tokens and classes in the files that it imports", () => {
    write(
      "node_modules/x/index.js",
      `import { jsx } from "y"; import "./styles.css"; const more = require("./more");
       export const X = () => jsx("div", { className: "x-root dark", style: { color: "var(--border)" } });`,
    );
    write("node_modules/x/more.js", 'exports.a = { "--x-size": 1 };');
    write(
      "node_modules/x/styles.css",
      '@import "./base";\n.x { --own: 1; color: var(--ring, red) }',
    );
    write("node_modules/x/base.css", ".x { color: var( --card ) }");
    write("node_modules/y/package.json", '{ "name": "y" }');
    write("node_modules/y/index.js", 'export const jsx = "var(--deep)";');
    expect(read("x")).toEqual({
      tokens: ["--border", "--card", "--deep", "--ring", "--x-size"],
      classes: ["dark", "x-root"],
    });
  });

  it.each([
    [
      "re-exports",
      'export { default as A } from "./a.js";\nexport { default as B, B as C } from "./b.js";',
    ],
    [
      "local names",
      'import{default as n}from"./a.js";import{default as t}from"./b.js";export{n as A,t as B};',
    ],
    [
      "a namespace beside them",
      '/* icons */\nimport * as all from "./all.js";\nexport { all as icons };\nexport { default as A } from "./a.js";',
    ],
  ])("follow only the wanted names through an index with %s", (_, index) => {
    write("node_modules/x/index.js", index);
    write("node_modules/x/a.js", 'export default "var(--a)";');
    write("node_modules/x/b.js", 'export default "var(--b)";');
    write(
      "node_modules/x/all.js",
      'export * from "./a.js"; export * from "./b.js"',
    );
    expect(read("x", ["A"]).tokens).toEqual(["--a"]);
    expect(read("x").tokens).toEqual(["--a", "--b"]);
  });

  it("pass a name on through `export *`", () => {
    write(
      "node_modules/x/index.js",
      'export * from "./more.js";\nimport "./side.js";\n',
    );
    write(
      "node_modules/x/more.js",
      'export { A } from "./a.js";\nexport { B } from "./b.js";',
    );
    write("node_modules/x/a.js", 'export const A = "var(--a)";');
    write("node_modules/x/b.js", 'export const B = "var(--b)";');
    write("node_modules/x/side.js", 'document.body.style = "var(--side)";');
    expect(read("x", ["A"]).tokens).toEqual(["--a", "--side"]);
  });

  it("are all names of a file that also has code", () => {
    write(
      "node_modules/x/index.js",
      'import { A } from "./a.js";\nexport const B = () => A;\nexport { A };',
    );
    write("node_modules/x/a.js", 'export const A = "var(--a)";');
    expect(read("x", ["B"]).tokens).toEqual(["--a"]);
  });

  it("are empty for React, and for a package that is not there", () => {
    write("node_modules/react/package.json", '{ "name": "react" }');
    write("node_modules/react/index.js", '"--react"');
    expect(read("react").tokens).toEqual([]);
    expect(read("gone").tokens).toEqual([]);
  });
});
