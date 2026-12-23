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
import {
  readThemeCssFiles,
  resolvePackageCss,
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
      '@import "./palette.css";\n:root { --brand: red; }',
    );
    write(
      "app/globals.css",
      '@import "./theme/brand.css";\n@import "./theme/palette.css";',
    );
    expect(paths(["app/globals.css"])).toEqual([
      "shared/tokens.css",
      "app/theme/palette.css",
      "app/theme/brand.css",
      "shared/tokens.css",
      "app/theme/palette.css",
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

  it("lists a file each time the caller or an import applies it", () => {
    write("palette.css", ":root { --ink: #000000; }");
    write("globals.css", '@import "./palette.css";');
    expect(paths(["palette.css", "globals.css"])).toEqual([
      "palette.css",
      "palette.css",
      "globals.css",
    ]);
    expect(paths(["globals.css", "palette.css"])).toEqual([
      "palette.css",
      "globals.css",
      "palette.css",
    ]);
  });

  it("lists a file each time a different file imports it", () => {
    write("tokens.css", "");
    write("a.css", '@import "./tokens.css";');
    write("b.css", '@import "./tokens.css";');
    write("globals.css", '@import "./a.css";\n@import "./b.css";');
    expect(paths(["globals.css"])).toEqual([
      "tokens.css",
      "a.css",
      "tokens.css",
      "b.css",
      "globals.css",
    ]);
  });

  it("keeps the cascade order of a, b, a so the second a wins", () => {
    write("a.css", ":root { --ink: #ffffff; }");
    write("b.css", ":root { --ink: #000000; }");
    write(
      "globals.css",
      '@import "./a.css";\n@import "./b.css";\n@import "./a.css";',
    );
    expect(paths(["globals.css"])).toEqual([
      "a.css",
      "b.css",
      "a.css",
      "globals.css",
    ]);
    expect(readThemeCssFiles(["globals.css"], dir)).toEqual([
      ":root { --ink: #ffffff; }",
      ":root { --ink: #000000; }",
      ":root { --ink: #ffffff; }",
      '@import "./a.css";\n@import "./b.css";\n@import "./a.css";',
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

  it.each([
    ["a style rule", "body { color: red; }"],
    ["@theme", "@theme { --color-ink: red; }"],
    ["@layer with a block", "@layer base { :root { --a: red; } }"],
    ["@custom-variant", "@custom-variant dark (&:is(.dark *));"],
  ])("ignores an @import after %s, as a browser does", (_, rule) => {
    write("early.css", ":root { --a: red; }");
    write("late.css", ":root { --a: blue; }");
    write(
      "globals.css",
      `@import "./early.css";\n${rule}\n@import "./late.css";`,
    );
    expect(paths(["globals.css"])).toEqual(["early.css", "globals.css"]);
  });

  it("reads imports after comments, @charset, skipped imports and @layer a, b;", () => {
    write("a.css", ":root { --a: red; }");
    write(
      "globals.css",
      [
        '@charset "utf-8";',
        "/* Theme */",
        '@import "tailwindcss";',
        "@layer theme, base, components, utilities;",
        '@import "./print.css" print;',
        '@import "./a.css";',
      ].join("\n"),
    );
    write("print.css", "");
    expect(paths(["globals.css"])).toEqual(["a.css", "globals.css"]);
  });

  it.each([
    '@import "./b.css" layer(theme);',
    '@import "./b.css" layer;',
    '@import url("./b.css") layer(base);',
    '@import "brand/palette.css" layer(theme);',
  ])("throws for a theme stylesheet in a cascade layer: %s", (rule) => {
    write("b.css", ":root { --a: red; }");
    write("node_modules/brand/package.json", JSON.stringify({ name: "brand" }));
    write("node_modules/brand/palette.css", ":root { --a: red; }");
    write("globals.css", rule);
    expect(() => paths(["globals.css"])).toThrow(
      /Unsupported layered @import "[^"]+" in .*globals\.css\. Design-Kit cannot measure CSS cascade layer precedence/,
    );
  });

  it("throws for a layered import in a nested file", () => {
    write("b.css", "");
    write("a.css", '@import "./b.css" layer(theme);');
    write("globals.css", '@import "./a.css";');
    expect(() => paths(["globals.css"])).toThrow(
      /layered @import "\.\/b\.css"/,
    );
  });

  it("skips a layered framework import, a layered URL and a conditional layer", () => {
    write("print.css", "");
    write(
      "globals.css",
      [
        '@import "tailwindcss/theme.css" layer(theme);',
        '@import "tailwindcss" layer(base);',
        '@import url("https://fonts.example.com/inter.css") layer(fonts);',
        '@import "./print.css" layer(base) print;',
      ].join("\n"),
    );
    expect(paths(["globals.css"])).toEqual(["globals.css"]);
  });

  it("stops at a folder symlink that points back to its own folder", () => {
    write("a.css", '@import "./self/a.css";\n:root { --a: red; }');
    symlinkSync(dir, join(dir, "self"), "junction");
    expect(paths(["a.css"])).toEqual(["a.css"]);
  });

  it("stops at a cycle through a folder symlink", () => {
    write("theme/a.css", '@import "./loop/b.css";');
    write("theme/b.css", '@import "./loop/a.css";');
    symlinkSync(join(dir, "theme"), join(dir, "theme/loop"), "junction");
    expect(paths(["theme/a.css"])).toEqual(["theme/loop/b.css", "theme/a.css"]);
  });

  it.each([
    ['@import "./a.css?inline";', "a query"],
    ['@import "./a.css#top";', "a hash"],
    ["@import url(./a.css?v=2);", "url() with a query"],
  ])("drops %s from a local path (%s)", (rule) => {
    write("a.css", ":root { --a: red; }");
    write("globals.css", rule);
    expect(paths(["globals.css"])).toEqual(["a.css", "globals.css"]);
  });

  it.each([
    ['@import "./my\\ theme.css";', "my theme.css"],
    ['@import "./my\\20 theme.css";', "my theme.css"],
    ["@import url(./my\\ theme.css);", "my theme.css"],
    ["@import 'ink\\'s.css';", "ink's.css"],
    ['@import "./\\69 nk.css";', "ink.css"],
  ])("reads the CSS escapes in %s as %s", (rule, file) => {
    write(file, ":root { --a: red; }");
    write("globals.css", rule);
    expect(paths(["globals.css"])).toEqual([file, "globals.css"]);
  });

  it("reads a bare file name as a file beside the stylesheet", () => {
    write("src/tokens.css", ":root { --a: red; }");
    write(
      "node_modules/tokens.css/package.json",
      JSON.stringify({ name: "tokens.css", main: "index.css" }),
    );
    write("node_modules/tokens.css/index.css", ":root { --a: blue; }");
    write("src/globals.css", '@import "tokens.css";');
    expect(resolveThemeCssEntries(["src/globals.css"], dir)).toEqual([
      { path: join(dir, "src/tokens.css"), packageSpecifier: null },
      { path: join(dir, "src/globals.css"), packageSpecifier: null },
    ]);
  });

  it.each(["style", "import"])(
    "resolves a package stylesheet through the %s export condition",
    (condition) => {
      write(
        "node_modules/brand-kit/package.json",
        JSON.stringify({
          name: "brand-kit",
          type: "module",
          exports: {
            "./palette.css": { [condition]: "./dist/palette.css" },
            "./themes/*": { [condition]: "./dist/themes/*" },
          },
        }),
      );
      write("node_modules/brand-kit/dist/palette.css", ":root { --a: red; }");
      write("node_modules/brand-kit/dist/themes/dark.css", ".dark {}");
      write(
        "globals.css",
        '@import "brand-kit/palette.css?inline";\n@import "brand-kit/themes/dark.css";',
      );
      expect(resolveThemeCssEntries(["globals.css"], dir)).toEqual([
        {
          path: join(dir, "node_modules/brand-kit/dist/palette.css"),
          packageSpecifier: "brand-kit/palette.css",
        },
        {
          path: join(dir, "node_modules/brand-kit/dist/themes/dark.css"),
          packageSpecifier: "brand-kit/themes/dark.css",
        },
        { path: join(dir, "globals.css"), packageSpecifier: null },
      ]);
    },
  );

  it("resolves the style condition of a package's root export", () => {
    write(
      "node_modules/brand-kit/package.json",
      JSON.stringify({
        name: "brand-kit",
        exports: {
          ".": { style: "./dist/brand.css", import: "./dist/index.js" },
        },
      }),
    );
    write("node_modules/brand-kit/dist/brand.css", ":root { --a: red; }");
    expect(resolvePackageCss(join(dir, "globals.css"), "brand-kit")).toBe(
      join(dir, "node_modules/brand-kit/dist/brand.css"),
    );
  });
});
