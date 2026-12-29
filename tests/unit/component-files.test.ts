import { describe, expect, it } from "vitest";
import {
  COMPONENT_FILE,
  decodeHtmlReferences,
  findComponentParts,
  readComponentFile,
} from "../../src/core/component-files";
import { fileSpecifiers, loadersOf } from "../../src/core/imports";
import { replaceSpecifiers } from "../../src/review/source-files";

const readPaths = (text: string, file: string) => {
  const { imports, problems } = readComponentFile(text, file);
  for (const specifier of imports) {
    expect(specifier.start).toBeGreaterThanOrEqual(0);
    expect(specifier.end).toBeGreaterThanOrEqual(specifier.start);
    expect(specifier.end).toBeLessThanOrEqual(text.length);
    if (!specifier.isUnclear) {
      expect(text.slice(specifier.start, specifier.end)).toBe(specifier.text);
    }
  }
  return {
    imports: imports.map((entry) => entry.text),
    problems: problems.map((problem) => problem.text),
  };
};

describe("COMPONENT_FILE", () => {
  it("matches .vue, .svelte and .astro files only", () => {
    expect(COMPONENT_FILE.test("card.vue")).toBe(true);
    expect(COMPONENT_FILE.test("card.svelte")).toBe(true);
    expect(COMPONENT_FILE.test("card.astro")).toBe(true);
    expect(COMPONENT_FILE.test("card.tsx")).toBe(false);
    expect(COMPONENT_FILE.test("card.mdx")).toBe(false);
    expect(COMPONENT_FILE.test("card.marko")).toBe(false);
    expect(COMPONENT_FILE.test("card.vue.ts")).toBe(false);
  });
});

describe("findComponentParts", () => {
  it("returns script and style parts with offsets from the start of the file", () => {
    const text = [
      "<template><p>Hi</p></template>",
      '<script lang="ts">import a from "./a";</script>',
      '<style lang="scss">@use "./colors";</style>',
    ].join("\n");
    const parts = findComponentParts(text, "vue", "src/card.vue");
    expect(parts.problems).toEqual([]);
    expect(parts.scripts).toHaveLength(1);
    expect(parts.styles).toHaveLength(1);
    const [script] = parts.scripts;
    const [style] = parts.styles;
    expect(script?.fileName).toBe("block.ts");
    expect(text.slice(script!.start, script!.end)).toBe(script!.text);
    expect(style?.syntax).toBe("scss");
    expect(text.slice(style!.start, style!.end)).toBe(style!.text);
  });
});

describe("scripts in Vue, Svelte and Astro", () => {
  it("reads multiple scripts in Vue and module scripts in Svelte", () => {
    const vue = [
      '<script lang="ts">import { a } from "./a";</script>',
      '<script setup lang="ts" generic="T extends Record<string, number>">',
      'import { b } from "./b";',
      "</script>",
      "<template><div /></template>",
    ].join("\n");
    expect(readPaths(vue, "card.vue")).toEqual({
      imports: ["./a", "./b"],
      problems: [],
    });

    const svelte = [
      '<script module lang="ts">export { a } from "./a";</script>',
      '<script lang="ts">import { b } from "./b";</script>',
      "<p>Hi</p>",
    ].join("\n");
    expect(readPaths(svelte, "card.svelte")).toEqual({
      imports: ["./a", "./b"],
      problems: [],
    });
  });

  it("reads Astro frontmatter and markup scripts", () => {
    const astro = [
      "---",
      'import Card from "./card.astro";',
      "---",
      "<Card />",
      '<script>import "./client.ts";</script>',
    ].join("\n");
    expect(readPaths(astro, "page.astro")).toEqual({
      imports: ["./card.astro", "./client.ts"],
      problems: [],
    });
  });

  it("parses lang=ts and Astro without JSX, and tsx/jsx with JSX", () => {
    // In a .ts parse, `<T>value` is a cast, not an unclosed JSX element.
    const vueTs = [
      '<script lang="ts">',
      "const value = <string>input;",
      'import { helper } from "./helper";',
      "</script>",
    ].join("\n");
    expect(readPaths(vueTs, "a.vue")).toEqual({
      imports: ["./helper"],
      problems: [],
    });

    const astro = [
      "---",
      "const value = <string>input;",
      'import { helper } from "./helper";',
      "---",
      "<div />",
    ].join("\n");
    expect(readPaths(astro, "a.astro")).toEqual({
      imports: ["./helper"],
      problems: [],
    });

    const vueTsx = [
      '<script lang="tsx">',
      'export const view = () => <button onClick={() => import("./click")} />;',
      "</script>",
    ].join("\n");
    expect(readPaths(vueTsx, "a.vue")).toEqual({
      imports: ["./click"],
      problems: [],
    });

    const vueJsx = [
      '<script lang="jsx">',
      'export const view = () => <button onClick={() => import("./click")} />;',
      "</script>",
    ].join("\n");
    expect(readPaths(vueJsx, "a.vue")).toEqual({
      imports: ["./click"],
      problems: [],
    });
  });

  it("reads src on script, template, style and Vue custom blocks", () => {
    const vue = [
      '<template src="./badge.html"></template>',
      '<script src="./badge.ts" />',
      '<style lang="scss" src="./colors"></style>',
      '<i18n src="./en.json" />',
    ].join("\n");
    const { imports, problems } = readComponentFile(vue, "badge.vue");
    // The template can use files that nobody reads here.
    expect(problems).toMatchObject([
      { text: expect.stringMatching(/badge\.html/) },
    ]);
    expect(
      imports.map(({ text, loader, rule }) => ({ text, loader, rule })),
    ).toEqual([
      { text: "./badge.html", loader: undefined, rule: undefined },
      { text: "./badge.ts", loader: undefined, rule: undefined },
      { text: "./colors", loader: "sass", rule: "use" },
      { text: "./en.json", loader: undefined, rule: undefined },
    ]);
  });

  it("finds literal dynamic import() in markup", () => {
    const svelte = [
      "{#await import('./lazy.svelte') then mod}",
      "<svelte:component this={mod.default} />",
      "{/await}",
    ].join("\n");
    expect(readPaths(svelte, "card.svelte")).toEqual({
      imports: ["./lazy.svelte"],
      problems: [],
    });

    const astro = ["<div>{await import(/* chunk */ `./extra.ts`)}</div>"].join(
      "\n",
    );
    expect(readPaths(astro, "card.astro")).toEqual({
      imports: ["./extra.ts"],
      problems: [],
    });
  });

  it("marks import type as a type and keeps inline type imports for counting", () => {
    const text = [
      '<script lang="ts">',
      'import type { Props } from "./props";',
      'import { type Helper } from "./helper";',
      'import { value } from "./value";',
      "</script>",
    ].join("\n");
    const { imports } = readComponentFile(text, "card.vue");
    expect(imports).toMatchObject([
      { text: "./props", isType: true },
      { text: "./helper", inlineTypes: "import" },
      { text: "./value" },
    ]);
    expect(imports[1]?.isType).toBeUndefined();
    expect(imports[2]?.isType).toBeUndefined();
  });
});

describe("styles in Vue, Svelte and Astro", () => {
  it("reads css, postcss, scss, sass and less blocks with their own loaders", () => {
    const vue = [
      '<style>@import "./base.css";</style>',
      '<style lang="css">@import "./plain.css";</style>',
      '<style lang="postcss">@import "./post.css";</style>',
      '<style lang="scss">@use "./colors"; @import "./mixins";</style>',
      '<style lang="sass">\n@use "./indented"\n</style>',
      '<style lang="less">@import "./vars";</style>',
    ].join("\n");
    const { imports, problems } = readComponentFile(vue, "card.vue");
    expect(problems).toEqual([]);
    expect(
      imports.map((entry) => ({
        text: entry.text,
        loaders: loadersOf("card.vue", entry),
      })),
    ).toEqual([
      { text: "./base.css", loaders: ["css"] },
      { text: "./plain.css", loaders: ["css"] },
      { text: "./post.css", loaders: ["css"] },
      { text: "./colors", loaders: ["sass", "sass-use"] },
      { text: "./mixins", loaders: ["sass", "sass-import"] },
      { text: "./indented", loaders: ["sass", "sass-use"] },
      { text: "./vars", loaders: ["less"] },
    ]);
    expect(fileSpecifiers(vue, "card.vue")).toEqual(imports);
  });
});

describe("markup asset paths", () => {
  it("guesses relative paths, imports aliases of Vue, and skips URLs and public paths", () => {
    const vue = [
      "<template>",
      '  <img src="./logo.png" srcset="./a.png 1x, @/assets/b.png 2x" />',
      '  <img src="@/assets/hero.png" />',
      '  <video poster="./poster.jpg" src="./clip.mp4"></video>',
      '  <svg><use href="./icons.svg#close" /></svg>',
      '  <img src="/images/public.png" />',
      '  <img src="https://example.com/a.png" />',
      '  <a href="#top">Top</a>',
      '  <img :src="dynamicSrc" />',
      "</template>",
    ].join("\n");
    const { imports, problems } = readComponentFile(vue, "card.vue");
    expect(problems).toEqual([]);
    expect(imports.map((entry) => entry.text)).toEqual([
      "./logo.png",
      "./a.png",
      "@/assets/b.png",
      "@/assets/hero.png",
      "./poster.jpg",
      "./clip.mp4",
      "./icons.svg#close",
    ]);
    // Svelte and Astro leave such a path as it is.
    expect(
      readComponentFile('<img src="@/a.png" />', "card.svelte").imports,
    ).toMatchObject([{ text: "@/a.png", rule: "guess" }]);
    for (const entry of imports) {
      const rule = entry.text.startsWith("@") ? undefined : "guess";
      expect(entry.rule).toBe(rule);
      expect(vue.slice(entry.start, entry.end)).toBe(entry.text);
    }
  });
});

describe("problems for unknown languages and unclosed blocks", () => {
  it("reports unknown template, script and style languages with file and language names", () => {
    const pug = '<template lang="pug">p Hi</template>\n';
    expect(readComponentFile(pug, "card.vue", "src/card.vue").problems).toEqual(
      [
        {
          text: expect.stringMatching(/src\/card\.vue.*pug/i),
          isHidden: true,
        },
      ],
    );

    const coffee = '<script lang="coffee">a = 1</script>\n';
    expect(
      readComponentFile(coffee, "card.svelte", "src/card.svelte").problems,
    ).toEqual([
      {
        text: expect.stringMatching(/src\/card\.svelte.*coffee/i),
        isHidden: true,
      },
    ]);

    const stylus = '<style lang="stylus">.a\n  color red\n</style>\n';
    expect(
      readComponentFile(stylus, "card.astro", "src/card.astro").problems,
    ).toEqual([
      {
        text: expect.stringMatching(/src\/card\.astro.*stylus/i),
        isHidden: true,
      },
    ]);
  });

  it("reads a block without an end up to the end of the file", () => {
    expect(readPaths('<script>import "./a";', "a.vue")).toEqual({
      imports: ["./a"],
      problems: [],
    });
    expect(readPaths('<style>@import "./a.css";', "a.svelte")).toEqual({
      imports: ["./a.css"],
      problems: [],
    });
  });

  it("reports an external template of Vue and an escape in url()", () => {
    expect(
      readComponentFile('<template src="./b.html" />', "a.vue", "src/a.vue"),
    ).toMatchObject({
      imports: [{ text: "./b.html" }],
      problems: [{ text: expect.stringMatching(/src\/a\.vue.*b\.html/) }],
    });
    expect(
      readComponentFile("<style>.a{b:url(./\\61.png)}</style>", "a.vue")
        .problems,
    ).toMatchObject([{ text: expect.stringMatching(/escape/) }]);
  });

  it("knows the language of a person from the language of a template", () => {
    const problemsOf = (lang: string) =>
      readComponentFile(`<template lang="${lang}">a</template>`, "a.vue")
        .problems.length;
    expect(["en", "pt-BR", "zh-Hans", "html", ""].map(problemsOf)).toEqual([
      0, 0, 0, 0, 0,
    ]);
    expect(["pug", "md"].map(problemsOf)).toEqual([1, 1]);
  });

  it("reports Astro frontmatter without an end", () => {
    expect(
      readComponentFile('---\nimport "./a";\n', "a.astro", "src/a.astro")
        .problems,
    ).toEqual([
      {
        text: expect.stringMatching(/src\/a\.astro.*frontmatter/i),
        isHidden: true,
      },
    ]);
  });
});

describe("hidden text and overlapping ranges", () => {
  it("finds real blocks behind comments, attributes, strings and other blocks", () => {
    const commentInAttr =
      '<template><div title="<!--"></div></template>\n<script>import "./a";</script>';
    expect(readPaths(commentInAttr, "a.vue")).toEqual({
      imports: ["./a"],
      problems: [],
    });

    const scriptInComment =
      '<!-- <script> -->\n<script>import "./real";</script>';
    expect(readPaths(scriptInComment, "a.svelte")).toEqual({
      imports: ["./real"],
      problems: [],
    });

    const scriptInString =
      '<script>const tag = "<script>"; import "./real";</script>';
    expect(readPaths(scriptInString, "a.vue")).toEqual({
      imports: ["./real"],
      problems: [],
    });

    const styleInScript =
      '<script>const s = "<style>";</script><style lang="scss">@use "./colors";</style>';
    const styleResult = readComponentFile(styleInScript, "a.svelte");
    expect(styleResult.problems).toEqual([]);
    expect(styleResult.imports).toMatchObject([
      { text: "./colors", loader: "sass", rule: "use" },
    ]);

    const scriptInStyle =
      '<style>/* <script> */</style>\n<script lang="ts">import "./real";</script>';
    expect(readPaths(scriptInStyle, "a.vue")).toEqual({
      imports: ["./real"],
      problems: [],
    });

    const astroDashes = [
      "---",
      'import a from "./a.astro";',
      "const sep = `\n---\n`;",
      'import b from "./b.astro";',
      "---",
      "<p>---</p>",
    ].join("\n");
    expect(readPaths(astroDashes, "a.astro")).toEqual({
      imports: ["./a.astro", "./b.astro"],
      problems: [],
    });
  });

  it("deduplicates overlapping finds and keeps replaceSpecifiers safe", () => {
    const text = '<script src="./a.ts">import("./b");</script>';
    const { imports } = readComponentFile(text, "a.vue");
    expect(imports.map((entry) => entry.text)).toEqual(["./a.ts", "./b"]);
    expect(imports[0]?.rule).toBeUndefined();
    expect(replaceSpecifiers(text, imports, () => "")).toBe(
      '<script src="">import("");</script>',
    );

    // Nested or overlapping ranges never duplicate surrounding text.
    const nested = 'const x = "abcdef";';
    expect(
      replaceSpecifiers(
        nested,
        [
          { text: "abcdef", start: 11, end: 17 },
          { text: "cd", start: 13, end: 15 },
          { text: "ef", start: 15, end: 18 },
        ],
        () => "",
      ),
    ).toBe('const x = ";');
  });
});

describe("HTML character references and block type attributes", () => {
  it("decodes numeric and path-safe named references and reports unknown ones", () => {
    expect(decodeHtmlReferences("./real&#49;.png")).toMatchObject({
      text: "./real1.png",
      unknown: [],
    });
    expect(decodeHtmlReferences("./real&#x31;&period;png")).toMatchObject({
      text: "./real1.png",
      unknown: [],
    });
    expect(decodeHtmlReferences("./caf&eacute;.png")).toMatchObject({
      text: "./caf&eacute;.png",
      unknown: ["&eacute;"],
    });
    expect(decodeHtmlReferences("./x&#0;.png")).toMatchObject({
      text: "./x&#0;.png",
      unknown: ["&#0;"],
    });

    const raw = "a&lpar;b&#41;c";
    const { text, toRaw } = decodeHtmlReferences(raw);
    expect(text).toBe("a(b)c");
    expect([...text].map((_, at) => raw[toRaw(at)])).toEqual([..."a&b&c"]);
  });

  it("handles type attributes on script and style blocks and expression langs", () => {
    const svelteTs =
      '<script type="ts">const v = <string>x; import "./a";</script>';
    expect(readPaths(svelteTs, "a.svelte")).toEqual({
      imports: ["./a"],
      problems: [],
    });

    const moduleAndLang =
      '<script type="module" lang="ts">const v = <string>x; import "./a";</script>';
    expect(readPaths(moduleAndLang, "a.vue")).toEqual({
      imports: ["./a"],
      problems: [],
    });

    const jsonLd =
      '<script type="application/ld+json">{"@type":"Thing"}</script>';
    expect(readPaths(jsonLd, "a.astro")).toEqual({
      imports: [],
      problems: [],
    });

    const coffeeType = '<script type="text/coffeescript">a = 1</script>';
    expect(
      readComponentFile(coffeeType, "a.svelte", "src/a.svelte").problems,
    ).toEqual([
      {
        text: expect.stringMatching(/src\/a\.svelte.*text\/coffeescript/i),
        isHidden: true,
      },
    ]);

    const scssType = '<style type="text/scss">@use "./colors";</style>';
    const scssResult = readComponentFile(scssType, "a.svelte");
    expect(scssResult.problems).toEqual([]);
    expect(scssResult.imports).toMatchObject([
      { text: "./colors", loader: "sass", rule: "use" },
    ]);

    const exprLang = '<style lang={styleLang}>@use "./colors";</style>';
    expect(
      readComponentFile(exprLang, "a.svelte", "src/a.svelte").problems,
    ).toEqual([
      {
        text: expect.stringMatching(/src\/a\.svelte.*\{styleLang\}/),
        isHidden: true,
      },
    ]);

    const braceWithGt =
      '<script data-ok={a > b}>import "./a";</script><p>hi</p>';
    expect(readPaths(braceWithGt, "a.svelte")).toEqual({
      imports: ["./a"],
      problems: [],
    });
  });

  it("skips data URL commas inside srcset without emitting base64 guesses", () => {
    const text =
      '<template><picture><source srcset="data:image/png;base64,iVBORw0KGgo= 1x, ./logo.png 2x"></picture></template>';
    const { imports, problems } = readComponentFile(text, "a.vue");
    expect(problems).toEqual([]);
    expect(imports.map((entry) => entry.text)).toEqual(["./logo.png"]);
  });
});

describe("character budget on 1 MB hostile files", () => {
  it("stops on 1 MB of <script tags quickly with a problem", () => {
    const unclosed = "<script ".repeat(130_000);
    const start1 = performance.now();
    const res1 = readComponentFile(unclosed, "hostile.vue", "src/hostile.vue");
    const ms1 = performance.now() - start1;
    expect(res1.problems).toEqual([
      {
        text: expect.stringMatching(/src\/hostile\.vue.*too many/i),
        isHidden: true,
      },
    ]);
    expect(ms1).toBeLessThan(2000);

    const comments = `${"import /* ".repeat(100_000)}*/`;
    const quotes = "import('".repeat(125_000);
    const links = '<a href="./a">'.repeat(70_000);
    for (const text of [comments, quotes, links]) {
      const start = performance.now();
      readComponentFile(text, "hostile.vue");
      expect(performance.now() - start).toBeLessThan(2000);
    }

    const closed = `${"<script>".repeat(130_000)}</script>`;
    const start2 = performance.now();
    const res2 = readComponentFile(closed, "hostile.vue", "src/hostile.vue");
    const ms2 = performance.now() - start2;
    expect(res2.problems).toEqual([
      {
        text: expect.stringMatching(/src\/hostile\.vue.*too many/i),
        isHidden: true,
      },
    ]);
    expect(ms2).toBeLessThan(2000);

    const singleAngle = `${"<script ".repeat(130_000)}></script>`;
    const start3 = performance.now();
    const res3 = readComponentFile(
      singleAngle,
      "hostile.vue",
      "src/hostile.vue",
    );
    const ms3 = performance.now() - start3;
    expect(res3.problems).toEqual([
      {
        text: expect.stringMatching(/src\/hostile\.vue.*too many/i),
        isHidden: true,
      },
    ]);
    expect(ms3).toBeLessThan(2000);
  });

  it("reads 1 MB of --- lines in Astro quickly", () => {
    const dashes = "---\n".repeat(250_000);
    const start1 = performance.now();
    const res1 = readComponentFile(
      dashes,
      "hostile.astro",
      "src/hostile.astro",
    );
    const ms1 = performance.now() - start1;
    expect(res1.problems).toEqual([]);
    expect(ms1).toBeLessThan(2000);

    const withImport = `---\nimport "./a";\n${"---\n".repeat(250_000)}`;
    const start2 = performance.now();
    const res2 = readComponentFile(
      withImport,
      "hostile.astro",
      "src/hostile.astro",
    );
    const ms2 = performance.now() - start2;
    expect(res2.imports.map((entry) => entry.text)).toEqual(["./a"]);
    expect(ms2).toBeLessThan(2000);
  });
});
