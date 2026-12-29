/**
 * Compares `readComponentFile` with the real Vue, Svelte and Astro compilers.
 * Every file that a compiler imports must appear in the scan, or the scan must
 * report a problem so the item becomes unknown. Each case also asserts what the
 * compiler imports so a compiler change cannot make a test vacuous.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import * as astro from "@astrojs/compiler-rs";
import * as vue from "@vue/compiler-sfc";
import * as svelte from "svelte/compiler";
import { preprocessCSS, resolveConfig } from "vite";
import { afterAll, describe, expect, it } from "vitest";
import { readComponentFile } from "../../src/core/component-files";
import { cssSpecifiers, sheetImports } from "../../src/core/sheet-imports";
import { moduleSpecifiers } from "../../src/core/stories";

const I = (n: number) => `import x${n} from "./real${n}";`;
const many = (n: number) => "<script>".repeat(n);

const sorted = (paths: Iterable<string>) => [...new Set(paths)].sort();

function jsImportsOf(
  code: string,
  fileName: string,
  ignorePrefix?: string,
): string[] {
  return moduleSpecifiers(code, fileName)
    .map((specifier) => specifier.text)
    .filter((text) => !ignorePrefix || !text.startsWith(ignorePrefix));
}

function styleImportsOf(css: string, lang?: string): string[] {
  const normalized = (lang ?? "").trim().toLowerCase();
  if (normalized === "scss" || normalized === "text/scss") {
    return sheetImports(css, "scss").map((specifier) => specifier.text);
  }
  if (normalized === "sass" || normalized === "text/sass") {
    return sheetImports(css, "sass").map((specifier) => specifier.text);
  }
  if (normalized === "less" || normalized === "text/less") {
    return sheetImports(css, "less").map((specifier) => specifier.text);
  }
  return cssSpecifiers(css).map((specifier) => specifier.text);
}

function compileVueImports(text: string): string[] | null {
  try {
    const { descriptor, errors } = vue.parse(text, { filename: "a.vue" });
    if (errors.length > 0) return null;
    const found: string[] = [];
    const blocks = [
      descriptor.script,
      descriptor.scriptSetup,
      descriptor.template,
      ...descriptor.styles,
      ...descriptor.customBlocks,
    ];
    for (const block of blocks) {
      if (block?.src) found.push(block.src);
    }
    if (
      (descriptor.script && !descriptor.script.src) ||
      descriptor.scriptSetup
    ) {
      const compiled = vue.compileScript(descriptor, { id: "x" });
      const lang =
        descriptor.scriptSetup?.lang ?? descriptor.script?.lang ?? "js";
      const fileName =
        lang === "tsx"
          ? "a.tsx"
          : lang === "jsx"
            ? "a.jsx"
            : lang === "ts" || lang === "TS"
              ? "a.ts"
              : "a.js";
      found.push(
        ...jsImportsOf(compiled.content, fileName).filter(
          (spec) => spec !== "vue",
        ),
      );
    }
    if (descriptor.template && !descriptor.template.src) {
      const compiled = vue.compileTemplate({
        source: descriptor.template.content,
        ast: descriptor.template.ast,
        filename: "a.vue",
        id: "x",
        transformAssetUrls: true,
      });
      if (compiled.errors.length > 0) return null;
      found.push(
        ...jsImportsOf(compiled.code, "a.js").filter((spec) => spec !== "vue"),
      );
    }
    for (const style of descriptor.styles) {
      const lang =
        style.lang ??
        (typeof style.attrs.type === "string" ? style.attrs.type : undefined);
      found.push(...styleImportsOf(style.content, lang));
    }
    return sorted(found);
  } catch {
    return null;
  }
}

function compileSvelteImports(text: string): string[] | null {
  try {
    const compiled = svelte.compile(text, {
      filename: "a.svelte",
      generate: "client",
    });
    const found = jsImportsOf(compiled.js.code, "a.js", "svelte/");
    if (compiled.css?.code) {
      found.push(
        ...cssSpecifiers(compiled.css.code).map((specifier) => specifier.text),
        ...sheetImports(compiled.css.code, "scss").map(
          (specifier) => specifier.text,
        ),
      );
    }
    return sorted(found);
  } catch {
    return null;
  }
}

async function compileAstroImports(text: string): Promise<string[] | null> {
  try {
    const compiled = await astro.transform(text, { filename: "/a.astro" });
    const errors = (compiled.diagnostics ?? []).filter(
      (diagnostic) => diagnostic.severity === "error",
    );
    if (errors.length > 0) return null;
    const found = jsImportsOf(compiled.code, "a.ts", "astro/").filter(
      (spec) => !spec.startsWith("/a.astro?"),
    );
    for (const script of compiled.scripts ?? []) {
      if (script.type === "external" && script.src) {
        found.push(script.src);
      } else if (script.type === "inline" && script.code) {
        found.push(...jsImportsOf(script.code, "a.ts", "astro/"));
      }
    }
    for (const clientOnly of compiled.clientOnlyComponents ?? []) {
      if (clientOnly.specifier) found.push(clientOnly.specifier);
    }
    for (const css of compiled.css ?? []) {
      found.push(
        ...cssSpecifiers(css).map((specifier) => specifier.text),
        ...sheetImports(css, "scss").map((specifier) => specifier.text),
      );
    }
    return sorted(found);
  } catch {
    return null;
  }
}

interface Case {
  name: string;
  text: string;
  /** Exact specifiers that the real compiler imports, or null when it refuses the file. */
  compiler: string[] | null;
  /** True when the scanner is expected to report a problem instead of resolving every path. */
  expectProblem?: true;
  /** Limits shared with scripts (such as `import(("./x"))`). */
  unseen?: string[];
}

const VUE_CASES: Case[] = [
  {
    name: "plain",
    text: `<script setup>${I(1)}</script><template><p>{{x1}}</p></template>`,
    compiler: ["./real1"],
  },
  {
    name: "entityInBlockSrc",
    text: `<script src="./real&#49;.js"></script>`,
    compiler: ["./real1.js"],
  },
  {
    name: "entityNamedInBlockSrc",
    text: `<script src="./real1&period;js"></script>`,
    compiler: ["./real1.js"],
  },
  {
    name: "entityUnknownInBlockSrc",
    text: `<script src="./caf&eacute;.js"></script>`,
    compiler: ["./café.js"],
    expectProblem: true,
  },
  {
    name: "entityInAsset",
    text: `<template><img src="./real&#49;.png"></template>`,
    compiler: ["./real1.png"],
  },
  {
    name: "entityHexInAsset",
    text: `<template><img src="./real&#x31;.png"></template>`,
    compiler: ["./real1.png"],
  },
  {
    name: "entityNoSemiInAsset",
    text: `<template><img src="./real&#49.png"></template>`,
    compiler: ["./real1.png"],
  },
  {
    name: "entityUnknownInAsset",
    text: `<template><img src="./caf&eacute;.png"></template>`,
    compiler: ["./café.png"],
    expectProblem: true,
  },
  {
    name: "fiveScriptsInString",
    text: `<script>\nconst a = "${many(5)}";\n${I(1)}\nexport default {a, x1}</script>`,
    compiler: ["./real1"],
  },
  {
    name: "fakeBeforeAndMany",
    text: `<docs title="<script>\`"></docs>\n<script>\nconst a = "${many(5)}";\n${I(1)}\nexport default {a, x1}</script>`,
    compiler: ["./real1"],
  },
  {
    name: "fakeCommentAndMany",
    text: `<docs title="<script>/*"></docs>\n<script>\nconst a = "${many(4)}";\nimport x1 /* <script> */ from "./real1";\nconst b = "<script>/*";\nexport default {a, b, x1}</script>`,
    compiler: ["./real1"],
  },
  {
    name: "importWithComment",
    text: `<template><p @click="import /* a */ ('./real1.js')"></p></template>`,
    compiler: ["./real1.js"],
  },
  {
    name: "importWithTwoQuoteReferences",
    text: `<template><p @click="import(&quot;./real1.js&#34;)"></p></template>`,
    compiler: ["./real1.js"],
  },
  {
    name: "importInReferences",
    text: `<template><p @click="&#105;mport&lpar;&apos;./re&#97;l1.js'&rpar;"></p></template>`,
    compiler: ["./real1.js"],
  },
  {
    name: "dataScriptType",
    text: `<script setup type="application/json">${I(1)}</script><template>{{x1}}</template>`,
    compiler: ["./real1"],
  },
  {
    name: "scriptTextInAttr",
    text: `<template><p title="A tag such as <script>">a</p></template>`,
    compiler: [],
  },
  {
    name: "templateInEnglish",
    text: `<template><template lang="en" v-if="a">a</template></template>`,
    compiler: [],
  },
  {
    name: "aliasAsset",
    text: `<template><img src="@/real1.png"><video poster="~pkg/real2.png" /></template>`,
    compiler: ["@/real1.png", "pkg/real2.png"],
  },
  {
    name: "hashAsset",
    text: `<template><img src="#real1.png"></template>`,
    compiler: ["#real1.png"],
  },
  {
    name: "fakeStyleInAttr",
    text: `<docs title="<style>"></docs>\n<script>${I(1)}\nexport default {x1}</script>`,
    compiler: ["./real1"],
  },
  {
    name: "commentOpen",
    text: `<docs title="<!--"></docs>\n<script>${I(1)}\nexport default {x1}</script>`,
    compiler: ["./real1"],
  },
  {
    name: "upperTag",
    text: `<template><p/></template><style>@import "./real1.css";</style>`,
    compiler: ["./real1.css"],
  },
  {
    name: "upperScriptRefused",
    text: `<SCRIPT>${I(1)}\nexport default {x1}</SCRIPT>`,
    compiler: null,
  },
  {
    name: "mixedScriptRefused",
    text: `<ScRiPt lang="ts">${I(1)}\nexport default {x1}</ScRiPt>`,
    compiler: null,
  },
  {
    name: "langTsGeneric",
    text: `<script setup lang="ts" generic="T extends Record<string, number>">${I(1)}\nconst b = <T,>(v: T) => v; const c = <number>x1;</script><template>{{x1}}</template>`,
    compiler: ["./real1"],
  },
  {
    name: "langUnquoted",
    text: `<script lang=ts>${I(1)}\nconst a: number = 1; export default {x1, a}</script>`,
    compiler: ["./real1"],
  },
  {
    name: "langSingleQuote",
    text: `<script lang='ts'>${I(1)}\nconst a: number = 1; export default {x1, a}</script>`,
    compiler: ["./real1"],
  },
  {
    name: "slashClose",
    text: `<script>${I(1)}\nexport default {x1}</script\n>`,
    compiler: ["./real1"],
  },
  {
    name: "closeWithSpaces",
    text: `<script>${I(1)}\nexport default {x1}</script  \t>`,
    compiler: ["./real1"],
  },
  {
    name: "bom",
    text: `\uFEFF<script setup>${I(1)}</script><template>{{x1}}</template>`,
    compiler: ["./real1"],
  },
  {
    name: "crlf",
    text: `<script setup>\r\n${I(1)}\r\n</script>\r\n<template>{{x1}}</template>`,
    compiler: ["./real1"],
  },
  {
    name: "secondScript",
    text: `<script>${I(1)}\nexport const a = x1;</script>\n<script setup>${I(2)}</script><template>{{x2}}</template>`,
    compiler: ["./real1", "./real2"],
  },
  {
    name: "scriptSrcAndSetupRefused",
    text: `<script src="./real1.ts"></script>\n<script setup>${I(2)}</script><template>{{x2}}</template>`,
    compiler: null,
  },
  {
    name: "styleModule",
    text: `<template><p/></template><style module>@import "./real1.css";</style>`,
    compiler: ["./real1.css"],
  },
  {
    name: "styleSrcScss",
    text: `<template><p/></template><style src="./real1" lang="scss"></style>`,
    compiler: ["./real1"],
  },
  {
    name: "templateSrc",
    text: `<template src="./real1.html"></template><script>export default {}</script>`,
    expectProblem: true,
    compiler: ["./real1.html"],
  },
  {
    name: "videoPoster",
    text: `<template><video poster="./real1.png"></video></template>`,
    compiler: ["./real1.png"],
  },
  {
    name: "svgUse",
    text: `<template><svg><image xlink:href="./real1.svg"/><use href="./real2.svg#a"/></svg></template>`,
    compiler: ["./real1.svg", "./real2.svg"],
  },
  {
    name: "srcset",
    text: `<template><img srcset="./real1.png 1x, ./real2.png 2x"></template>`,
    compiler: ["./real1.png", "./real2.png"],
  },
  {
    name: "pictureSourceDataUrlComma",
    text: `<template><picture><source srcset="data:image/png;base64,iVBORw0KGgo= 1x, ./real1.png 2x"></picture></template>`,
    compiler: ["./real1.png"],
  },
  {
    name: "srcsetMultiline",
    text: `<template><img srcset="\n  ./real1.png 1x,\n  ./real2.png 2x\n"></template>`,
    compiler: ["./real1.png", "./real2.png"],
  },
  {
    name: "tilde",
    text: `<template><img src="~/real1.png"></template>`,
    compiler: ["real1.png"],
  },
  {
    name: "tildeAt",
    text: `<template><img src="~@/real1.png"></template>`,
    compiler: ["@/real1.png"],
  },
  {
    name: "unquoted",
    text: `<template><img src=./real1.png></template>`,
    compiler: ["./real1.png"],
  },
  {
    name: "multilineAttr",
    text: `<template><img\n  src = "./real1.png"\n></template>`,
    compiler: ["./real1.png"],
  },
  {
    name: "newlineInValue",
    text: `<template><img src="\n./real1.png"></template>`,
    compiler: [],
  },
  {
    name: "spaceInAssetPath",
    text: `<template><img src="./my real1.png"></template>`,
    compiler: ["./my real1.png"],
  },
  {
    name: "percentSpaceInAssetPath",
    text: `<template><img src="./my%20real1.png"></template>`,
    compiler: ["./my real1.png"],
  },
  {
    name: "dynamicEscaped",
    text: `<template><p @click="import('./rea\\u006c1')"></p></template>`,
    compiler: ["./real1"],
  },
  {
    name: "dynamicTicks",
    text: `<template><p @click="import(\`./real1\`)"></p></template>`,
    compiler: ["./real1"],
  },
  {
    name: "dynamicEntityInClick",
    text: `<template><p @click="import('./real&#49;.vue')"></p></template>`,
    compiler: ["./real1.vue"],
  },
  {
    name: "dynamicEntityQuotes",
    text: `<template><p @click="import(&apos;./real1.vue&apos;)"></p></template>`,
    compiler: ["./real1.vue"],
  },
  {
    name: "customBlock",
    text: `<i18n src="./real1.json"></i18n><script>export default {}</script>`,
    compiler: ["./real1.json"],
  },
  {
    name: "customBlockEntity",
    text: `<i18n src="./real&#49;.json"></i18n><script>export default {}</script>`,
    compiler: ["./real1.json"],
  },
  {
    name: "customAfterText",
    text: `text <b> x\n<script>export default {}</script>`,
    compiler: null,
  },
  {
    name: "customAfterVoid",
    text: `<img>\n<i18n src="./real1.json"></i18n><script>export default {}</script>`,
    compiler: null,
  },
];

const SVELTE_CASES: Case[] = [
  {
    name: "plain",
    text: `<script>${I(1)}</script>{x1}`,
    compiler: ["./real1"],
  },
  {
    name: "module",
    text: `<script module>${I(1)} export const a = x1;</script>\n<script lang="ts">${I(2)} const b: number = x2;</script>{b}`,
    compiler: ["./real1", "./real2"],
  },
  {
    name: "stringBefore",
    text: `{"<script>\`"}\n<p title="<!--">a</p>\n<script>${I(1)}</script>{x1}`,
    compiler: ["./real1"],
  },
  {
    name: "fakeAndMany",
    text: `{"<script>\`"}<script>const a = "${many(5)}";\n${I(1)}</script>{x1}{a}`,
    compiler: ["./real1"],
  },
  {
    name: "nestedScriptInExpr",
    text: `{(() => "<script>")()}<script>${I(1)}</script>{x1}`,
    compiler: ["./real1"],
  },
  {
    name: "styleTypeScss",
    text: `<style type="text/scss">@use "./real1";</style>`,
    compiler: ["./real1"],
  },
  {
    name: "scriptTypeTs",
    text: `<script type="ts">${I(1)}</script>{x1}`,
    compiler: ["./real1"],
  },
  {
    name: "langUnquoted",
    text: `<script lang=ts>${I(1)} const b: number = x1;</script>{b}`,
    compiler: ["./real1"],
  },
  {
    name: "langSingleQuote",
    text: `<script lang='ts'>${I(1)} const b: number = x1;</script>{b}`,
    compiler: ["./real1"],
  },
  {
    name: "scriptLangExpr",
    text: `<script lang={myLang}>${I(1)}</script>{x1}`,
    compiler: ["./real1"],
    expectProblem: true,
  },
  {
    name: "styleLangExpr",
    text: `<style lang={"scss"}>@use "./real1";</style>`,
    compiler: ["./real1"],
    expectProblem: true,
  },
  {
    name: "upperTag",
    text: `<SCRIPT>${I(1)}</SCRIPT>`,
    compiler: [],
  },
  {
    name: "closeWithSpaces",
    text: `<script>${I(1)}</script  \t>{x1}`,
    compiler: ["./real1"],
  },
  {
    name: "bom",
    text: `\uFEFF<script>${I(1)}</script>{x1}`,
    compiler: ["./real1"],
  },
  {
    name: "crlf",
    text: `<script>\r\n${I(1)}\r\n</script>\r\n{x1}`,
    compiler: ["./real1"],
  },
  {
    name: "awaitImport",
    text: `{#await import("./real1.svelte") then m}{m}{/await}`,
    compiler: ["./real1.svelte"],
  },
  {
    name: "awaitTicks",
    text: `{#await import(\`./real1.svelte\`) then m}{m}{/await}`,
    compiler: ["./real1.svelte"],
  },
  {
    name: "awaitComment",
    text: `{#await import(/* @vite-ignore */ "./real1.svelte") then m}{m}{/await}`,
    compiler: ["./real1.svelte"],
  },
  {
    name: "awaitEscaped",
    text: `{#await import("./rea\\u006c1.svelte") then m}{m}{/await}`,
    compiler: ["./real1.svelte"],
  },
  {
    name: "awaitEscapedHex",
    text: `{#await import("./\\x72eal1.svelte") then m}{m}{/await}`,
    compiler: ["./real1.svelte"],
  },
  {
    name: "awaitEscapedBrace",
    text: `{#await import("./\\u{72}eal1.svelte") then m}{m}{/await}`,
    compiler: ["./real1.svelte"],
  },
  {
    name: "awaitCommentBeforeBracket",
    text: `{#await import /* a */ ("./real1.svelte") then m}{m}{/await}`,
    compiler: ["./real1.svelte"],
  },
  {
    name: "scriptTextInAttr",
    text: `<p title="A tag such as <script>">a</p>`,
    compiler: [],
  },
  {
    name: "dataScriptType",
    text: `<script type="application/json">${I(1)}</script>{x1}`,
    compiler: ["./real1"],
  },
  {
    name: "awaitConcat",
    text: `{#await import("./real1" + ".svelte") then m}{m}{/await}`,
    compiler: [],
  },
  {
    name: "awaitParen",
    text: `{#await import(("./real1.svelte")) then m}{m}{/await}`,
    compiler: ["./real1.svelte"],
    unseen: ["./real1.svelte"],
  },
  {
    name: "nestedStyle",
    text: `<div><style>@import "./real1.css";</style></div>`,
    compiler: [],
  },
];

const ASTRO_CASES: Case[] = [
  {
    name: "plain",
    text: `---\n${I(1)}\n---\n<p>{x1}</p>`,
    compiler: ["./real1"],
  },
  {
    name: "bom",
    text: `\uFEFF---\n${I(1)}\n---\n<p>{x1}</p>`,
    compiler: ["./real1"],
  },
  {
    name: "blankLineFirst",
    text: `\n\n---\n${I(1)}\n---\n<p>{x1}</p>`,
    compiler: ["./real1"],
  },
  {
    name: "textFirst",
    text: `hello\n---\n${I(1)}\n---\n<p>{x1}</p>`,
    compiler: ["./real1"],
  },
  {
    name: "commentFirst",
    text: `<!-- hi -->\n---\n${I(1)}\n---\n<p>{x1}</p>`,
    compiler: [],
  },
  {
    name: "sameLine",
    text: `--- ${I(1)}\n---\n<p>{x1}</p>`,
    compiler: ["./real1"],
  },
  {
    name: "oneLine",
    text: `---${I(1)}---\n<p>{x1}</p>`,
    compiler: ["./real1"],
  },
  {
    name: "closeSameLine",
    text: `---\n${I(1)} ---\n<p>{x1}</p>`,
    compiler: ["./real1"],
  },
  {
    name: "closeSameLineThenFence",
    text: `---\nconst a = 1; ---\n<p>a</p>`,
    compiler: [],
  },
  {
    name: "fenceInString",
    text: `---\nconst a = \`\n---\n\`;\n${I(1)}\n---\n<p>{x1}</p>`,
    compiler: ["./real1"],
  },
  {
    name: "fenceInDoubleQuote",
    text: `---\nconst a = "---";\n${I(1)}\n---\n<p>{x1}</p>`,
    compiler: ["./real1"],
  },
  {
    name: "fenceInLineComment",
    text: `---\n// ---\n${I(1)}\n---\n<p>{x1}</p>`,
    compiler: ["./real1"],
  },
  {
    name: "fenceWithText",
    text: `---\n${I(1)}\n---<p>{x1}</p>`,
    compiler: ["./real1"],
  },
  {
    name: "fourDashesClose",
    text: `---\n${I(1)}\n----\n<p>{x1}</p>`,
    compiler: ["./real1"],
  },
  {
    name: "crlf",
    text: `---\r\n${I(1)}\r\n---\r\n<p>{x1}</p>`,
    compiler: ["./real1"],
  },
  {
    name: "expr",
    text: `---\n---\n{import("./real1.astro")}`,
    compiler: ["./real1.astro"],
  },
  {
    name: "script",
    text: `<script>${I(1)} x1()</script>`,
    compiler: ["./real1"],
  },
  {
    name: "scriptInExpr",
    text: `{true && <script>{\`\`}${I(1)}</script>}`,
    compiler: ["./real1"],
  },
  {
    name: "scriptSrc",
    text: `<script src="./real1.ts"></script>`,
    compiler: ["./real1.ts"],
  },
  {
    name: "scriptCloseSpaces",
    text: `<script>${I(1)} x1()</script  >`,
    compiler: ["./real1"],
  },
  {
    name: "upperTag",
    text: `<SCRIPT>${I(1)}</SCRIPT>`,
    compiler: [],
  },
  {
    name: "exprEscaped",
    text: `{import("./rea\\u006c1.astro")}`,
    compiler: ["./real1.astro"],
  },
  {
    name: "styleScss",
    text: `<style lang="scss">@use "./real1";</style>`,
    compiler: ["./real1"],
  },
  {
    name: "styleLangUnquoted",
    text: `<style lang=scss>@use "./real1";</style>`,
    compiler: ["./real1"],
  },
  {
    name: "styleLangSingleQuote",
    text: `<style lang='scss'>@use "./real1";</style>`,
    compiler: ["./real1"],
  },
  {
    name: "styleLangExpr",
    text: `<style lang={"scss"}>@use "./real1";</style>`,
    compiler: ["./real1"],
    expectProblem: true,
  },
  {
    name: "componentIsRelative",
    text: `---\n---\n<component is="./real1.astro" />`,
    compiler: [],
  },
  {
    name: "clientOnly",
    text: `---\nimport Comp from "./real1.tsx";\n---\n<Comp client:only="react" />`,
    compiler: ["./real1.tsx"],
  },
];

function checkScan(
  file: string,
  text: string,
  real: string[] | null,
  expectProblem: boolean,
  unseen: readonly string[] = [],
) {
  if (real === null) return;
  const scan = readComponentFile(text, file);
  if (expectProblem) {
    expect(scan.problems.length).toBeGreaterThan(0);
    return;
  }
  expect(scan.problems).toEqual([]);
  const found = scan.imports.map((entry) =>
    entry.text.replace(/(?<!^)#.*$/, ""),
  );
  for (const path of real) {
    if (unseen.includes(path)) continue;
    expect(found).toContain(path);
  }
}

describe("Vue compiler comparison", () => {
  it.each(VUE_CASES)(
    "$name",
    ({ text, compiler, expectProblem = false, unseen }) => {
      const real = compileVueImports(text);
      expect(real).toEqual(compiler);
      checkScan("a.vue", text, real, expectProblem, unseen);
    },
  );
});

describe("Svelte compiler comparison", () => {
  it.each(SVELTE_CASES)(
    "$name",
    ({ text, compiler, expectProblem = false, unseen }) => {
      const real = compileSvelteImports(text);
      expect(real).toEqual(compiler);
      checkScan("a.svelte", text, real, expectProblem, unseen);
    },
  );
});

describe("Astro compiler comparison", () => {
  it.each(ASTRO_CASES)(
    "$name",
    async ({ text, compiler, expectProblem = false, unseen }) => {
      const real = await compileAstroImports(text);
      expect(real).toEqual(compiler);
      checkScan("a.astro", text, real, expectProblem, unseen);
    },
  );
});

describe("Vite's CSS plugins", () => {
  const folder = mkdtempSync(join(tmpdir(), "design-kit-styles-"));
  afterAll(() => rmSync(folder, { recursive: true }));

  it.each([
    '@import "./real.css";',
    "@import './real.css' layer(a);",
    "@import url(./real.css);",
    '@import url( "./real.css" ) screen;',
    '@import /* a */ "./real.css";',
    '@import/* a */"./real.css";',
    '@import"./real.css";',
    '@IMPORT "./real.css";',
    '/* @import "./gone.css"; */\n@import "./real.css";',
    '@import /* "*\\/" */ "./real.css";',
    "@import url(/* a */ ./real.css);",
    "@import url(./re\\61l.css);",
    '@import "./re\\61l.css";',
  ])("load no file of %s that the scan misses", async (css) => {
    writeFileSync(join(folder, "real.css"), ".a { color: red; }\n");
    const config = await resolveConfig(
      { configFile: false, root: folder, logLevel: "silent" },
      "build",
    );
    const deps = await preprocessCSS(css, join(folder, "a.css"), config).then(
      (result) => [...(result.deps ?? [])].map((path) => basename(path)),
      () => [],
    );
    const scan = readComponentFile(`<style>${css}</style>`, "a.vue");
    const found = scan.imports.map(({ text }) => basename(text));
    // An escape leads nowhere as it stands there, and that counts every file.
    const isSafe =
      scan.problems.length > 0 || found.some((path) => path.includes("\\"));
    if (!isSafe) expect(found).toEqual(expect.arrayContaining(deps));
    if (css === '@import "./real.css";') expect(deps).toEqual(["real.css"]);
  });
});

describe("dynamic import limits shared with scripts", () => {
  it("leaves computed and parenthesized import() specifiers out in scripts too", () => {
    expect(moduleSpecifiers('import("./a" + ".vue");', "a.ts")).toEqual([]);
    expect(moduleSpecifiers('import(("./a.vue"));', "a.ts")).toEqual([]);
  });
});
