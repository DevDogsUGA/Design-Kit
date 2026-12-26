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
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  const find = (path: string, isStyle = false) =>
    createPackageFinder().find(path, join(app, "src/a.ts"), isStyle);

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
    expect(find("@acme/sdk/brand/palette.css", true)?.target).toBe(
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
    expect(find("x", true)?.target).toBe(join(folder, "x/a.css"));
    expect(find("x/b/c.js")?.target).toBe(join(folder, "x/b/c.js"));
    expect(find("y")?.target).toBe(join(folder, "y/index.js"));
  });

  it("looks again after an install", () => {
    const finder = createPackageFinder();
    const from = join(app, "src/a.ts");
    expect(finder.find("x", from, false)).toBeNull();
    finder.refresh();
    expect(finder.version()).toBe(0);
    write("node_modules/x/package.json", '{ "name": "x" }');
    finder.refresh();
    expect(finder.version()).toBe(1);
    expect(finder.find("x", from, false)?.name).toBe("x");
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

describe("the names in a package", () => {
  const read = (path: string, names?: string[], isStyle = false) => {
    const found = createPackageScanner(createPackageFinder()).read({
      path,
      from: join(app, "src/a.tsx"),
      isStyle,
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
