import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readThemeCssFiles,
  resolveThemeCssEntries,
  resolveThemeCssFiles,
  resolveThemeCssRelativePaths,
} from "../../src/core/theme-files";

let dir: string;

beforeEach(() => {
  // The real path, because macOS puts its temporary folder behind a symlink.
  dir = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-theme-files-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function write(path: string, content = ""): void {
  const target = join(dir, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

const paths = (cssFiles: string[]) =>
  resolveThemeCssRelativePaths(cssFiles, dir);

describe("resolveThemeCssFiles", () => {
  it("returns a file without imports unchanged", () => {
    write("globals.css", ":root { --a: red; }");
    expect(resolveThemeCssFiles(["globals.css"], dir)).toEqual([
      join(dir, "globals.css"),
    ]);
  });

  it.each([
    ['@import "./a.css";', "double quotes"],
    ["@import './a.css';", "single quotes"],
    ['@import url("./a.css");', "url() with double quotes"],
    ["@import url('./a.css');", "url() with single quotes"],
    ["@import url(./a.css);", "url() without quotes"],
    ['@import "./a.css" layer(base);', "layer(base)"],
    ['@import "./a.css" layer;', "an anonymous layer"],
    ['@import url("./a.css") layer(theme);', "url() and layer(theme)"],
    ['@import "./a";', "no extension"],
    ['@import "./a.css" /* palette */;', "a comment"],
  ])("follows %s (%s)", (rule) => {
    write("a.css", ":root { --a: red; }");
    write("globals.css", `${rule}\n:root { --b: blue; }`);
    expect(paths(["globals.css"])).toEqual(["a.css", "globals.css"]);
  });

  it("follows nested imports in parent folders, in cascade order", () => {
    write("shared/tokens.css", ":root { --space: 4px; }");
    write("app/theme/palette.css", '@import "../../shared/tokens.css";');
    write(
      "app/theme/brand.css",
      ':root { --brand: red; }\n@import "./palette.css";',
    );
    write(
      "app/globals.css",
      '@import "./theme/brand.css";\n@import "./theme/palette.css";',
    );
    expect(paths(["app/globals.css"])).toEqual([
      "shared/tokens.css",
      "app/theme/palette.css",
      "app/theme/brand.css",
      "app/globals.css",
    ]);
  });

  it("puts an imported file before the file that imports it", () => {
    write("palette.css", ":root { --ink: #000000; }");
    write("globals.css", '@import "./palette.css";\n:root { --ink: #111111; }');
    expect(readThemeCssFiles(["globals.css"], dir)).toEqual([
      ":root { --ink: #000000; }",
      '@import "./palette.css";\n:root { --ink: #111111; }',
    ]);
  });

  it("lists a file once when the caller also passes it", () => {
    write("palette.css", ":root { --ink: #000000; }");
    write("globals.css", '@import "./palette.css";');
    expect(paths(["palette.css", "globals.css"])).toEqual([
      "palette.css",
      "globals.css",
    ]);
    expect(paths(["globals.css", "palette.css"])).toEqual([
      "palette.css",
      "globals.css",
    ]);
    expect(paths(["globals.css", "./globals.css"])).toEqual([
      "palette.css",
      "globals.css",
    ]);
  });

  it("lists a file once when two files import it", () => {
    write("tokens.css", "");
    write("a.css", '@import "./tokens.css";');
    write("b.css", '@import "./tokens.css";');
    write("globals.css", '@import "./a.css";\n@import "./b.css";');
    expect(paths(["globals.css"])).toEqual([
      "tokens.css",
      "a.css",
      "b.css",
      "globals.css",
    ]);
  });

  it("stops at a cycle", () => {
    write("a.css", '@import "./b.css";\n:root { --a: red; }');
    write("b.css", '@import "./a.css";\n:root { --b: blue; }');
    expect(paths(["a.css"])).toEqual(["b.css", "a.css"]);
    expect(paths(["b.css"])).toEqual(["a.css", "b.css"]);
  });

  it("stops at a file that imports itself", () => {
    write("a.css", '@import "./a.css";');
    expect(paths(["a.css"])).toEqual(["a.css"]);
  });

  it.each([
    '@import "./print.css" print;',
    '@import "./print.css" screen and (min-width: 40rem);',
    '@import "./print.css" supports(display: grid);',
    '@import "./print.css" layer(base) supports(display: grid);',
    '@import "./print.css" layer(base) print;',
  ])("skips a conditional import: %s", (rule) => {
    write("print.css", ":root { --a: red; }");
    write("globals.css", rule);
    expect(paths(["globals.css"])).toEqual(["globals.css"]);
  });

  it.each([
    '@import "tailwindcss";',
    '@import "tailwindcss/theme.css";',
    '@import "tw-animate-css";',
    '@import "shadcn/tailwind.css";',
    '@import "https://fonts.example.com/inter.css";',
    '@import url("https://fonts.example.com/inter.css");',
    '@import "//fonts.example.com/inter.css";',
    '@import url("data:text/css,a{}");',
    '@import "some-package";',
  ])("skips %s", (rule) => {
    write("globals.css", rule);
    expect(paths(["globals.css"])).toEqual(["globals.css"]);
  });

  it("skips the framework stylesheets even when they are installed", () => {
    for (const name of ["tailwindcss", "tw-animate-css", "shadcn"]) {
      write(
        `node_modules/${name}/package.json`,
        JSON.stringify({ name, style: "index.css" }),
      );
      write(`node_modules/${name}/index.css`, ":root { --x: red; }");
      write(`node_modules/${name}/tailwind.css`, ":root { --x: red; }");
    }
    write(
      "globals.css",
      [
        '@import "tailwindcss";',
        '@import "tailwindcss/index.css";',
        '@import "tw-animate-css";',
        '@import "shadcn/tailwind.css";',
      ].join("\n"),
    );
    expect(paths(["globals.css"])).toEqual(["globals.css"]);
  });

  it("skips an import whose file is missing", () => {
    write("globals.css", '@import "./missing.css";\n@import "../gone.css";');
    expect(paths(["globals.css"])).toEqual(["globals.css"]);
  });

  it("throws for a missing file that the caller passes", () => {
    expect(() => resolveThemeCssFiles(["missing.css"], dir)).toThrow(/ENOENT/);
  });

  it("resolves a package stylesheet from node_modules", () => {
    write(
      "node_modules/@devdogsuga/sdk/package.json",
      JSON.stringify({ name: "@devdogsuga/sdk", version: "1.0.0" }),
    );
    write(
      "node_modules/@devdogsuga/sdk/brand/base.css",
      ":root { --base: red; }",
    );
    write(
      "node_modules/@devdogsuga/sdk/brand/palette.css",
      '@import "./base.css";\n:root { --brand: blue; }',
    );
    write(
      "src/globals.css",
      '@import "tailwindcss";\n@import "@devdogsuga/sdk/brand/palette.css";',
    );
    expect(paths(["src/globals.css"])).toEqual([
      "node_modules/@devdogsuga/sdk/brand/base.css",
      "node_modules/@devdogsuga/sdk/brand/palette.css",
      "src/globals.css",
    ]);
    expect(resolveThemeCssEntries(["src/globals.css"], dir)).toEqual([
      {
        path: join(dir, "node_modules/@devdogsuga/sdk/brand/base.css"),
        packageSpecifier: null,
      },
      {
        path: join(dir, "node_modules/@devdogsuga/sdk/brand/palette.css"),
        packageSpecifier: "@devdogsuga/sdk/brand/palette.css",
      },
      { path: join(dir, "src/globals.css"), packageSpecifier: null },
    ]);
  });

  it("resolves a package stylesheet through the exports map", () => {
    write(
      "node_modules/brand-kit/package.json",
      JSON.stringify({
        name: "brand-kit",
        exports: { "./palette.css": "./dist/palette.css" },
      }),
    );
    write("node_modules/brand-kit/dist/palette.css", ":root { --a: red; }");
    write("globals.css", '@import "brand-kit/palette.css";');
    expect(paths(["globals.css"])).toEqual([
      "node_modules/brand-kit/dist/palette.css",
      "globals.css",
    ]);
  });

  it("skips a package stylesheet that is not installed or not exported", () => {
    write(
      "node_modules/locked/package.json",
      JSON.stringify({ name: "locked", exports: { ".": "./index.js" } }),
    );
    write("node_modules/locked/palette.css", ":root { --a: red; }");
    write(
      "globals.css",
      '@import "absent/palette.css";\n@import "locked/palette.css";',
    );
    expect(paths(["globals.css"])).toEqual(["globals.css"]);
  });

  it("reads files relative to rootDir", () => {
    write("styles/a.css", ":root { --a: red; }");
    write("styles/globals.css", '@import "./a.css";');
    expect(resolveThemeCssFiles(["styles/globals.css"], dir)).toEqual([
      join(dir, "styles/a.css"),
      join(dir, "styles/globals.css"),
    ]);
  });

  it("ignores an @import nested in another rule", () => {
    write("a.css", ":root { --a: red; }");
    write("globals.css", '@media print { @import "./a.css"; }');
    expect(paths(["globals.css"])).toEqual(["globals.css"]);
  });
});
