import { describe, expect, it } from "vitest";
import { fileSpecifiers } from "../../src/core/imports";

/** The paths in a style sheet, as they stand there. */
const pathsIn = (text: string, file: string) =>
  fileSpecifiers(text, file).map((specifier) => {
    // An edit by `promote` replaces exactly this part of the file.
    expect(text.slice(specifier.start, specifier.end)).toBe(specifier.text);
    return specifier.text;
  });
const META = '@use "sass:meta";';
const unclearIn = (text: string, file: string) =>
  fileSpecifiers(text, file).flatMap(({ text: path, isUnclear }) =>
    isUnclear ? [path] : [],
  );

describe("an import in Sass", () => {
  it.each<[string, string[]]>([
    ['@use "./dep.scss";', ["./dep.scss"]],
    ["@use 'dep' as *;", ["dep"]],
    ['@use"dep"', ["dep"]],
    ['@use "dep" with ($a: "x;y", $b: f("z")); @use "b";', ["dep", "b"]],
    ['@use "dep" with (\n  $a: 1,\n  $b: 2\n);\n@use "b";', ["dep", "b"]],
    ['@forward "dep" show a, $b;', ["dep"]],
    ['@forward "dep" as a-* hide b;', ["dep"]],
    ['@import "a", \'b\' , "c";', ["a", "b", "c"]],
    ['@import "a",\n  "b";', ["a", "b"]],
    ['@import "a" screen, projection;', ["a"]],
    ['@import "a" supports(display: grid) screen, "b";', ["a", "b"]],
    [
      "@import url(\"a.css\"), url( b.css ), url('c.css') print;",
      [...["a.css", "b.css", "c.css"]],
    ],
    ['.x { @import "a" }\n@import "b";', ["a", "b"]],
    [`${META} @include meta.load-css("a");`, ["a"]],
    [
      '@use "sass:meta" as m; @include m.load-css("a", $with: ("b": "c"));',
      ["a"],
    ],
    ['@use "sass:meta" as *; @include load-css($url: "a");', ["a"]],
    [`${META} .x { @include meta.load-css(\n  "a"\n); }`, ["a"]],
    ["@use /* 'gone' */ 'dep';", ["dep"]],
    ["@use // 'gone'\n 'dep';", ["dep"]],
  ])("is found in %j", (text, expected) => {
    expect(pathsIn(text, "a.scss")).toEqual(expected);
    expect(pathsIn(text, "a.module.scss")).toEqual(expected);
    expect(unclearIn(text, "a.scss")).toEqual([]);
  });

  it.each([
    '@use "sass:math"; @use "sass:map" as m;',
    '@import "https://a.b/c.css", "//a.b/c.css", "http://a.b/c";',
    "@import url(https://a.b/c.css), url(//a.b/c.css);",
    '@import url("https://a.b/css?family=#{$font}");',
    '// @use "a";\n/* @use "b"; */ /* \n @import "c";\n*/',
    '.x { content: "@import \'a\'; @use \\"b\\";"; }',
    '.x { background: url("#{$base}/a.png"), url($base + "/b.png"), url($c); }',
    '// url(./a.png)\n.x { content: "b.png"; }',
    '@user "a"; @imports "b"; @use-me "c";',
    '@mixin load-css($a) { color: $a }\n.x { @include other.load("a") }',
    '@mixin load-css($a) { color: $a }\n.x { @include load-css("a") }',
    '@use "sass:meta" as *; @mixin load-css($a) {}\n@include load-css($b);',
    "@include lib.load-css($a); @include load-css(red);",
    '$a: load-css("b");',
    "@import ;",
    "@use",
    "",
  ])("is no file in %j", (text) => {
    expect(pathsIn(text, "a.scss")).toEqual([]);
  });

  it.each([
    // The marks of a comment in a text or in an address start no comment.
    '.x { content: "/*"; } @use "a"; .y { content: "*/"; }',
    '.x { background: url(//b.c/d.png) } @use "a";',
    '.x{background:url(data:image/*;base64,//b)}@use "a";',
    ".x { content: '//'; } @use 'a';",
    // A text can hold code with texts of its own.
    '.x { width: calc(#{map.get($b, "}")} + 1px) } @use "a";',
    '.x { content: "#{f("//")}"; } @use "a";',
    '.x { content: "#{f("}", \'/*\')}"; } @use "a";',
    '.x { content: "\\""; } @use "a";',
    '.x { content: "b\\\nc"; } @use "a";',
    // A text without its end stops at the end of the line, as in CSS.
    ".x { content: \"b\n}\n@use 'a';",
    "// it's\n@use 'a';",
    "/* it's */ @use 'a';",
  ])("is found behind %j", (text) => {
    expect(pathsIn(text, "a.scss")).toEqual(["a"]);
  });

  it.each<[string, string[]]>([
    ['@use "./dep"\n', ["./dep"]],
    ['@use "./dep";\n@use "b"', ["./dep", "b"]],
    ["@import dep, ./other, 'c'\n.x\n  color: red\n", ["dep", "./other", "c"]],
    ["@import dep // gone\n", ["dep"]],
    ["@import dep.css screen, print\n", ["dep.css"]],
    ['@use "a" with (\n  $b: 1\n)\n@use "c"\n', ["a", "c"]],
    [`${META}\n.x\n  +meta.load-css("a")\n  +other("b")\n`, ["a"]],
    [`${META}\n.x\n  @include meta.load-css("a")\n`, ["a"]],
    // A comment goes on for as long as the lines are indented further.
    ['// a\n  @import b\n\n  @import c\n@import "d"\n', ["d"]],
    ['.x\n  /* a\n    @import b\n  @import "d"\n', ["d"]],
    ['.x\r\n  // a\r\n    @import b\r\n  @import "d"\r\n', ["d"]],
    ['/* a */\n@import "d"\n', ["d"]],
    ['/* a\n  b */\n@import "d"\n', ["d"]],
  ])("is found without braces in %j", (text, expected) => {
    expect(pathsIn(text, "a.sass")).toEqual(expected);
    expect(unclearIn(text, "a.sass")).toEqual([]);
  });

  it.each<[string, string]>([
    ['@import "themes/#{$name}";', "themes/#{$name}"],
    ['@import url("#{$base}/a.css");', "#{$base}/a.css"],
    ["@import url($base);", "$base"],
    [`${META} @include meta.load-css($path);`, "$path"],
    [
      `${META} @include meta.load-css("a/" + $path, $with: ());`,
      '"a/" + $path',
    ],
    [`${META} @include meta.load-css($url: f("a", "b"));`, 'f("a", "b")'],
    [`${META} @include meta.load-css("a/#{$path}");`, "a/#{$path}"],
  ])("is not clear in %j", (text, path) => {
    expect(pathsIn(text, "a.scss")).toEqual([path]);
    expect(unclearIn(text, "a.scss")).toEqual([path]);
  });

  it("is only a guess when another module has the mixin", () => {
    const text = '@use "lib"; @include lib.load-css("a");';
    expect(fileSpecifiers(text, "a.scss")).toMatchObject([
      { text: "lib", rule: "use" },
      { text: "a", rule: "guess", isOptional: true },
    ]);
  });

  it.each([
    ['@use "./d\\65p";', "./dep"],
    ['@use "./my%20dep";', "./my dep"],
    [".x { background: url(my\\ a\\(1\\).png) }", "my a(1).png"],
    ['.x { background: url("a\\\nb.png") }', "ab.png"],
    ['.x { background: url("100%.png") }', "100%.png"],
  ])("has no escape in the path of %j", (text, path) => {
    expect(fileSpecifiers(text, "a.scss")).toMatchObject([{ text: path }]);
  });
});

describe("an import in Less", () => {
  it.each<[string, string[]]>([
    ['@import "a";', ["a"]],
    ["@import 'a.less';", ["a.less"]],
    ['@import (reference) "a";', ["a"]],
    ['@import (less, optional) "a.css"; @import(css)"b";', ["a.css", "b"]],
    [
      '@import url("a.less"); @import url(b.less) screen;',
      [...["a.less", "b.less"]],
    ],
    ['@import (css) url(a.css) layer("b");', ["a.css"]],
    ['.x { @import "a"; }', ["a"]],
    ['@import /* "gone" */ (reference) "a"; // @import "b";', ["a"]],
    ['.x { background: url(//b.c/d) } @import "a";', ["a"]],
    ['@plugin "b"; @use "c"; @media screen { @import "a"; }', ["a"]],
  ])("is found in %j", (text, expected) => {
    expect(pathsIn(text, "a.less")).toEqual(expected);
    expect(pathsIn(text, "a.module.less")).toEqual(expected);
    expect(unclearIn(text, "a.less")).toEqual([]);
  });

  it("is no file for an address, in a comment, or in a text", () => {
    const text = `@import "https://a.b/c.css"; @import url(//a.b/c.css);
// @import "a";
/* @import "b"; */
.x { content: '@import "c";'; background: url("@{base}/d.png"), url(@base); }
@import-name: "e";
@import "https://a.b/@{name}.css";`;
    expect(pathsIn(text, "a.less")).toEqual([]);
  });

  it("may have a file that is not there", () => {
    const [first, second] = fileSpecifiers(
      '@import (optional, reference) "a"; @import (reference) "b";',
      "a.less",
    );
    expect(first).toMatchObject({ text: "a", isOptional: true });
    expect(second).not.toHaveProperty("isOptional");
  });

  it("is not clear with a variable", () => {
    const text = '@import "@{base}/a"; @import url("@{base}/b.css");';
    expect(unclearIn(text, "a.less")).toEqual(["@{base}/a", "@{base}/b.css"]);
  });
});

it.each(["a.scss", "a.sass", "a.less"])(
  "finds an image and a font in %s, which can be gone",
  (file) => {
    const text = `.x\n  background: url("./a.png")\n  src: url( ../b.woff2?x ), url(//c.d/e)\n  mask: url(data:image/png;base64,AA==)\n`;
    expect(pathsIn(text, file)).toEqual(["./a.png", "../b.woff2?x"]);
    expect(unclearIn(text, file)).toEqual([]);
    for (const specifier of fileSpecifiers(text, file))
      expect(specifier.isOptional).toBe(true);
  },
);

it("leaves CSS as it is, where two slashes start no comment", () => {
  expect(pathsIn('// @import "a.css";\n', "a.css")).toEqual(["a.css"]);
});
