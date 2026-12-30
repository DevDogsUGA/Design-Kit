/**
 * Compares the files that Design-Kit counts for Sass and Less with the files that
 * the real tools load. Vite compiles each case with Sass or Less, and names every
 * file that it read and every image that it put into the build. Sass and Less
 * then compile the same case without Vite, because they look for other files.
 */
import { createRequire } from "node:module";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compileString, Logger } from "sass";
import { build, type InlineConfig, preprocessCSS, resolveConfig } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_PATHS } from "../../src/core/config";
import { toPosixPath } from "../../src/core/stories";
import { createSourceReader } from "../../src/review/sources";

/** The package has no types. */
const less: {
  render: (
    text: string,
    options: { filename: string },
  ) => Promise<{ css: string; imports: string[] }>;
} = createRequire(import.meta.url)("less");

const UI = "src/ui";

/**
 * A path starts beside the sheet, or in the app folder with a "/". Vite loads
 * `loads`, or stops with an error when it is null.
 */
type Row = [
  name: string,
  text: string,
  loads: string[] | null,
  more?: {
    /** Files that are there too. A list gives each one its usual content. */
    files?: Record<string, string> | string[];
    /** Only Sass or Less without Vite loads these. */
    counts?: string[];
    /** The README says that nobody can approve such an item. */
    isUnknown?: true;
    /** The README says that Design-Kit does not see these. */
    unseen?: string[];
  },
];

let parent: string;
/** Vite remembers which files are there, so each case has a folder of its own. */
let cases = 0;
beforeAll(() => {
  const folder = mkdtempSync(join(tmpdir(), "design-kit-compilers-"));
  parent = realpathSync.native(folder);
});
afterAll(() => rmSync(parent, { recursive: true, force: true }));

/** A style sheet gets a rule, and any other file its own name. */
function contentOf(file: string): string {
  if (file.endsWith(".sass")) return ".x\n  color: red\n";
  return /\.(css|scss|less)$/.test(file) ? ".x { color: red; }\n" : file;
}

const placeOf = (file: string) =>
  toPosixPath(file.startsWith("/") ? file.slice(1) : join(UI, file));
const sorted = (paths: Iterable<string>) => [...new Set(paths)].sort();

function writeApp(files: Record<string, string>): string {
  cases += 1;
  const root = join(parent, String(cases));
  for (const [file, content] of Object.entries(files)) {
    const path = join(root, placeOf(file));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return root;
}

/**
 * What Sass or Less loads without Vite, as paths from the app folder. They leave
 * the images to the browser. Null when they stop with an error.
 */
async function askCompiler(
  root: string,
  entry: string,
  text: string,
): Promise<string[] | null> {
  const file = join(root, UI, entry);
  const useSass = () =>
    compileString(text, {
      url: pathToFileURL(file),
      syntax: entry.endsWith(".sass") ? "indented" : "scss",
      logger: Logger.silent,
    });
  try {
    const loaded = entry.endsWith(".less")
      ? (await less.render(text, { filename: file })).imports
      : useSass().loadedUrls.map((url) => fileURLToPath(url));
    return sorted(
      loaded
        .filter((path) => path !== file)
        .map((path) => toPosixPath(relative(root, path))),
    );
  } catch {
    return null;
  }
}

/** Paths from the app folder. Null when Vite stops with an error. */
async function askVite(
  root: string,
  entry: string,
  text: string,
): Promise<string[] | null> {
  const file = join(root, UI, entry);
  // Sass warns about each `@import`.
  const quiet = { logger: Logger.silent };
  const base: InlineConfig = {
    root,
    configFile: false,
    logLevel: "silent",
    css: { preprocessorOptions: { scss: quiet, sass: quiet } },
  };
  try {
    const config = await resolveConfig(base, "build");
    const { deps = [] } = await preprocessCSS(text, file, config);
    const result = await build({
      ...base,
      build: {
        // Otherwise a small image is in the CSS, without its name.
        ...{ write: false, assetsInlineLimit: 0, minify: false },
        rolldownOptions: { input: file },
      },
    });
    const outputs = [result]
      .flat()
      .flatMap((bundle) => ("output" in bundle ? bundle.output : []));
    return sorted([
      ...[...deps].map((path) => toPosixPath(relative(root, path))),
      ...outputs
        .flatMap((output) =>
          output.type === "asset" ? output.originalFileNames : [],
        )
        .filter((path) => path !== placeOf(entry)),
    ]);
  } catch {
    return null;
  }
}

async function askDesignKit(root: string) {
  const reader = createSourceReader({
    appDir: root,
    config: {
      ...{ schemaVersion: 1, kitVersion: "0.4.1", framework: "vite" },
      paths: { ...DEFAULT_PATHS, ui: UI, theme: "src/theme.css" },
    },
  });
  const file = `${UI}/card.stories.tsx`;
  const { card } = await reader.read([{ id: "card", kind: "component", file }]);
  return card!;
}

function compareEach(entry: string, rows: Row[]) {
  it.each(rows)("%s: %s", async (_, text, loads, more = {}) => {
    const { files = [], counts = [], isUnknown, unseen = [] } = more;
    const names = [
      ...(loads ?? []),
      ...counts,
      ...(Array.isArray(files) ? files : []),
    ];
    const root = writeApp({
      "/package.json": "{}",
      "/src/theme.css": "",
      "card.tsx": `import "./${entry}";\nexport const Card = () => null;\n`,
      "card.stories.tsx": 'import { Card } from "./card";\nexport { Card };\n',
      [entry]: text,
      ...Object.fromEntries(names.map((name) => [name, contentOf(name)])),
      ...(Array.isArray(files) ? {} : files),
    });
    // Without these two, a comparison that asks nothing would pass.
    const inVite = await askVite(root, entry, text);
    expect(inVite).toEqual(loads && sorted(loads.map(placeOf)));
    const inCompiler = await askCompiler(root, entry, text);
    const loaded = sorted([...(inVite ?? []), ...(inCompiler ?? [])]);
    expect(loaded.filter((path) => !inVite?.includes(path))).toEqual(
      sorted(counts.map(placeOf)),
    );
    if (inVite === null && inCompiler === null) return;

    const own = ["card.tsx", "card.stories.tsx", entry];
    const { files: hashes, problems = [] } = await askDesignKit(root);
    // An app that compiles is known, except for the forms in the README.
    expect(problems.map(({ text }) => text)).toHaveLength(isUnknown ? 1 : 0);
    if (isUnknown) return;
    const left = new Set(unseen.map(placeOf));
    expect(sorted(Object.keys(hashes))).toEqual(
      sorted([
        ...own.map(placeOf),
        // A package counts by its version.
        ...loaded.filter(
          (path) => !path.includes("node_modules/") && !left.has(path),
        ),
      ]),
    );
  });
}

// Less names no such file in its result, so `compareEach` cannot ask about it.
it.each(['@import (inline) "./dep.css";', '@import (inline) ~"./dep.css";'])(
  "counts a file that Less copies: %s",
  async (text) => {
    const root = writeApp({
      "/package.json": "{}",
      "/src/theme.css": "",
      "card.tsx": 'import "./a.less";\nexport const Card = () => null;\n',
      "card.stories.tsx": 'import { Card } from "./card";\nexport { Card };\n',
      "a.less": text,
      "dep.css": ".x { color: tomato; }\n",
    });
    const filename = join(root, UI, "a.less");
    expect((await less.render(text, { filename })).css).toContain("tomato");
    const { files, problems = [] } = await askDesignKit(root);
    expect(problems).toEqual([]);
    expect(Object.keys(files)).toContain(placeOf("dep.css"));
  },
);

const KIT = "/node_modules/kit";
const kit = (fields: object, more: Record<string, string> = {}) => ({
  files: {
    [`${KIT}/package.json`]: JSON.stringify({ name: "kit", ...fields }),
    ...more,
  },
});
const LOAD = '@use "sass:meta";';
const RULE = ".x { color: red; }\n";

describe("an import in SCSS", () => {
  compareEach("a.scss", [
    // `preprocessCSS` keeps the app folder of its first call, so a path from
    // there has to be the first case of each language.
    ["root path", '@use "/deep/dep";', ["/deep/_dep.scss"]],
    ["extension", '@use "./dep.scss";', ["dep.scss"]],
    ["no extension", '@use "dep";', ["dep.scss"]],
    ["partial", '@use "./dep";', ["_dep.scss"]],
    ["partial with extension", '@use "./dep.scss";', ["_dep.scss"]],
    ["partial of the other syntax", '@use "./dep";', ["_dep.sass"]],
    ["index", '@use "./dep";', ["dep/_index.scss"]],
    ["index without underscore", '@use "./dep";', ["dep/index.scss"]],
    ["index css", '@use "./dep";', ["dep/index.css"]],
    ["css", '@use "./dep";', ["dep.css"]],
    ["css with extension", '@use "./dep.css";', ["dep.css"]],
    ["dot in the name", '@use "./dep.theme";', ["_dep.theme.scss"]],
    ["space in the name", '@use "./my dep" as d;', ["_my dep.scss"]],
    ["percent", '@use "./my%20dep" as d;', ["_my dep.scss"]],
    ["escape", '@use "./d\\65p";', ["_dep.scss"]],
    ["query", '@use "./dep.scss?x";', ["_dep.scss"]],
    ["forward", '@forward "./dep" show x;', ["_dep.scss"]],
    [
      "with",
      '@use "./dep" with ($b: "x;y");',
      ["_dep.scss"],
      {
        files: { "_dep.scss": "$b: 1 !default;" },
      },
    ],
    ["list", '@import "dep", "./other";', ["_dep.scss", "other.scss"]],
    ["import css", '@import "./dep.css";', ["dep.css"]],
    ["import url", '@import url("./dep.css");', ["dep.css"]],
    ["import url plain", "@import url(./dep.css);", ["dep.css"]],
    ["import url with a space", '@import url("./my dep.css");', ["my dep.css"]],
    ["import css of a media", '@import "./dep.css" screen;', ["dep.css"]],
    ["import in a rule", '.x { @import "./dep" }', ["_dep.scss"]],
    ["name of a Node module", '@use "constants";', ["_constants.scss"]],
    ["comment", '@use /* "./gone" */ "./dep";', ["_dep.scss"]],
    [
      "comment in a text",
      '@use "./dep"; .x { content: "/*"; } @import "./other"; .y { content: "*/"; }',
      ["_dep.scss", "_other.scss"],
    ],
    [
      "nested folders",
      '@use "./in/b";',
      ["in/_b.scss", "in/dep.css"],
      {
        files: { "in/_b.scss": '@import url("./dep.css");' },
      },
    ],
    ["name only a script has", '@use "./dep";', null, { files: ["dep.ts"] }],
    ["nothing there", '@use "./gone";', null],
  ]);
});

describe("one of several files in SCSS", () => {
  compareEach("a.scss", [
    // Sass without Vite stops with an error when two files are equally good.
    [
      "file and partial",
      '@use "./dep";',
      ["dep.scss"],
      { files: ["_dep.scss"] },
    ],
    [
      "file and index",
      '@use "./dep";',
      ["dep.scss"],
      { files: ["dep/_index.scss"] },
    ],
    [
      "partial and index",
      '@use "./dep";',
      ["dep/_index.scss"],
      { counts: ["_dep.scss"] },
    ],
    [
      "css and index",
      '@use "./dep";',
      ["dep.css"],
      { files: ["dep/_index.scss"] },
    ],
    [
      "css and partial",
      '@use "./dep";',
      ["dep.css"],
      { counts: ["_dep.scss"] },
    ],
    [
      "both kinds of index",
      '@use "./dep";',
      ["dep/index.scss"],
      { files: ["dep/_index.scss"] },
    ],
    ["both syntaxes", '@use "./dep";', ["_dep.scss"], { files: ["_dep.sass"] }],
    [
      "extension and partial",
      '@use "./dep.scss";',
      ["dep.scss"],
      { files: ["_dep.scss"] },
    ],
    [
      "extension beside css",
      '@use "./dep.scss";',
      ["dep.scss"],
      { files: ["dep.css"] },
    ],
  ]);
});

describe("an import-only file of Sass", () => {
  compareEach("a.scss", [
    [
      "partial",
      '@import "dep";',
      ["_dep.scss"],
      { counts: ["_dep.import.scss"] },
    ],
    [
      "no partial",
      '@import "dep";',
      ["dep.scss"],
      { counts: ["dep.import.scss"] },
    ],
    ["mixed", '@import "dep";', ["_dep.scss"], { counts: ["dep.import.sass"] }],
    [
      "index",
      '@import "dep";',
      ["dep/_index.scss"],
      { counts: ["dep/_index.import.scss"] },
    ],
    [
      "extension",
      '@import "dep.scss";',
      ["_dep.scss"],
      { counts: ["_dep.import.scss"] },
    ],
    ["alone", '@import "dep";', null, { counts: ["_dep.import.scss"] }],
    [
      "index beside a partial",
      '@import "dep";',
      ["dep/index.scss"],
      { counts: ["_dep.scss"], files: ["dep/index.import.scss"] },
    ],
    [
      "css with extension",
      '@import "dep.css";',
      ["dep.css"],
      { files: ["dep.import.css"] },
    ],
    [
      "in a rule",
      '.x { @import "./dep"; }',
      ["_dep.scss"],
      { counts: ["_dep.import.scss"] },
    ],
    ["use", '@use "dep";', ["_dep.scss"], { files: ["_dep.import.scss"] }],
    [
      "forward",
      '@forward "dep";',
      ["_dep.scss"],
      { files: ["_dep.import.scss"] },
    ],
    [
      "load-css",
      `${LOAD} @include meta.load-css("dep");`,
      ["_dep.scss"],
      { files: ["_dep.import.scss"] },
    ],
    [
      "use and import",
      '@use "dep"; @import "dep";',
      ["_dep.scss"],
      { counts: ["_dep.import.scss"] },
    ],
    [
      "file behind it",
      '@import "dep";',
      ["_dep.scss"],
      {
        counts: ["_dep.import.scss", "_more.scss"],
        files: { "_dep.import.scss": '@forward "more";' },
      },
    ],
  ]);
});

describe("load-css in Sass", () => {
  compareEach("a.scss", [
    [
      "sass:meta",
      `${LOAD} .x { @include meta.load-css("./dep"); }`,
      ["_dep.scss"],
    ],
    [
      "another name",
      '@use "sass:meta" as m; @include m.load-css($url: "./dep");',
      ["_dep.scss"],
    ],
    [
      "no name",
      '@use "sass:meta" as *; @include load-css("./dep", $with: ("b": 1));',
      ["_dep.scss"],
      {
        files: { "_dep.scss": `$b: 0 !default; ${RULE}` },
      },
    ],
    [
      "other order",
      `${LOAD} @include meta.load-css($with: (), $url: "dep");`,
      ["_dep.scss"],
    ],
    [
      "space before the colon",
      `${LOAD} @include meta.load-css($url : "dep");`,
      ["_dep.scss"],
    ],
    ["underscore", `${LOAD} @include meta.load_css("dep");`, ["_dep.scss"]],
    ["css of a url", `${LOAD} @include meta.load-css("dep.css");`, ["dep.css"]],
    [
      "own mixin",
      "@mixin load-css($c) { .y { color: $c; } } @include load-css(red);",
      [],
    ],
    [
      "own mixin with a text",
      '@mixin load-css($c) { .y { content: $c; } } @include load-css("dep");',
      [],
      { files: ["_dep.scss"] },
    ],
    [
      "own mixin with a variable",
      "@mixin load-css($c) { .y { color: $c; } } $a: red; @include load-css($a);",
      [],
    ],
    [
      "own mixin beside sass:meta",
      `${LOAD} @mixin load-css($c) { .y { color: $c; } } @include load-css(red); @include meta.load-css("dep");`,
      ["_dep.scss"],
    ],
    [
      "own mixin over sass:meta",
      '@use "sass:meta" as *; @mixin load-css($c) { .y { color: $c; } } @include load-css(red);',
      [],
    ],
    [
      "mixin of another module",
      '@use "lib"; @include lib.load-css(red); @include lib.load-css("gone");',
      ["_lib.scss"],
      {
        files: { "_lib.scss": "@mixin load-css($c) { .y { color: $c; } }" },
      },
    ],
    [
      "mixin of a module with the name meta",
      '@use "meta"; $a: red; @include meta.load-css($a);',
      ["_meta.scss"],
      {
        files: { "_meta.scss": "@mixin load-css($c) { .y { color: $c; } }" },
      },
    ],
    [
      "mixin of an import",
      '@import "lib"; @include load-css(red);',
      ["_lib.scss"],
      {
        files: { "_lib.scss": "@mixin load-css($c) { .y { color: $c; } }" },
      },
    ],
    [
      "sass:meta through another module",
      '@use "lib"; @include lib.load-css("dep");',
      ["_lib.scss", "_dep.scss"],
      {
        files: { "_lib.scss": '@forward "sass:meta";' },
      },
    ],
    [
      "in a comment",
      `${LOAD} // @include meta.load-css("dep");`,
      [],
      { files: ["_dep.scss"] },
    ],
    [
      "variable",
      `${LOAD} $a: "dep"; @include meta.load-css($a);`,
      ["_dep.scss"],
      { isUnknown: true },
    ],
    [
      "code",
      `${LOAD} @include meta.load-css("de" + "p");`,
      ["_dep.scss"],
      { isUnknown: true },
    ],
  ]);
});

/** The same in SCSS and Less. */
const ASSETS: Row[] = [
  ["plain", ".x { background: url(./a.svg); }", ["a.svg"]],
  ["quoted", '.x { background: url("./a.svg"); }', ["a.svg"]],
  ["no dot", ".x { background: url(a.svg); }", ["a.svg"]],
  [
    "quoted with a space",
    '.x { background: url("./my logo.svg"); }',
    ["my logo.svg"],
  ],
  [
    "single quotes and a space",
    ".x { background: url('./my logo.svg'); }",
    ["my logo.svg"],
  ],
  [
    "quoted with an escaped space",
    '.x { background: url("./my\\ logo.svg"); }',
    ["my logo.svg"],
  ],
  [
    "plain with an escaped space",
    ".x { background: url(./my\\ logo.svg); }",
    ["my logo.svg"],
  ],
  ["percent", ".x { background: url(./my%20logo.svg); }", ["my logo.svg"]],
  [
    "quoted percent",
    '.x { background: url("./my%20logo.svg"); }',
    ["my logo.svg"],
  ],
  [
    "percent that is no code",
    '.x { background: url("./100%.svg"); }',
    ["100%.svg"],
  ],
  ["quoted brackets", '.x { background: url("./a (1).svg"); }', ["a (1).svg"]],
  [
    "plain with escaped brackets",
    ".x { background: url(./a\\(1\\).svg); }",
    ["a(1).svg"],
  ],
  [
    "apostrophe in quotes",
    '.x { background: url("./it\'s.svg"); }',
    ["it's.svg"],
  ],
  [
    "space around the text",
    '.x { background: url( "./my logo.svg" ); }',
    ["my logo.svg"],
  ],
  ["fragment", '.x { background: url("./a.svg#b c"); }', ["a.svg"]],
  ["query", ".x { src: url(./a.woff2?#iefix); }", ["a.woff2"]],
  [
    "list",
    '.x { src: url("a b.woff2") format("woff2"), url(c.woff) format("woff"); }',
    ["a b.woff2", "c.woff"],
  ],
  [
    "font face",
    '@font-face { font-family: "A"; src: local("B C"), url("../fonts/a b.woff2"); }',
    ["../fonts/a b.woff2"],
  ],
  [
    "image-set",
    '.x { background: image-set("a 1.png" 1x, url("b 2.png") 2x); }',
    ["a 1.png", "b 2.png"],
  ],
  [
    "address",
    '.x { background: url("https://a.b/my logo.svg"), url(//a.b/c.svg), url(data:image/svg+xml;base64,AA==); }',
    [],
  ],
  ["element of the page", ".x { filter: url(#a); }", []],
  ["gone", '.x { background: url("./my gone.svg"); }', []],
  [
    "comment",
    '/* url("./a.svg") */ .x { color: red; }',
    [],
    { files: ["a.svg"] },
  ],
  // Vite looks for `url()` in every text.
  ["text", ".x { content: \"url('./a.svg')\"; }", ["a.svg"]],
  [
    "percent code of a bracket",
    ".x { background: url(./a%281%29.svg); }",
    ["a(1).svg"],
  ],
  ["custom property", '.x { --icon: url("./my logo.svg"); }', ["my logo.svg"]],
  [
    "argument of a function",
    '.x { background: cross-fade(url("a b.svg"), url(c.svg), 50%); }',
    ["a b.svg", "c.svg"],
  ],
  [
    "image-set with types",
    '.x { background: image-set("a.svg" type("image/png"), "b.svg" 2x); }',
    ["a.svg", "b.svg"],
    { files: ["image/png"] },
  ],
  [
    "other function",
    '.x { background: my-url("a.svg"); }',
    [],
    { files: ["a.svg"] },
  ],
];

describe("an image or a font in SCSS", () => {
  compareEach("a.scss", [
    ...ASSETS,
    ["code of a letter", '.x { background: url("./\\61 .svg"); }', ["a.svg"]],
    [
      "url in a variable",
      '$a: url("./my logo.svg"); .x { background: $a; }',
      ["my logo.svg"],
    ],
    [
      "url in the argument of a mixin",
      '@mixin m($a) { background: $a; } .x { @include m(url("my logo.svg")); }',
      ["my logo.svg"],
    ],
    [
      "text without quotes",
      '.x { background: unquote("url(./a.svg)"); }',
      ["a.svg"],
    ],
    [
      "partial of another folder",
      '@use "../lib/b";',
      ["../lib/_b.scss", "../lib/my logo.svg"],
      {
        files: { "../lib/_b.scss": '.x { background: url("./my logo.svg"); }' },
      },
    ],
    [
      "variable",
      '$a: "./a.svg"; .x { background: url($a); }',
      ["a.svg"],
      { unseen: ["a.svg"] },
    ],
    [
      "variable in a text",
      '$a: "./"; .x { background: url("#{$a}a.svg"); }',
      ["a.svg"],
      { unseen: ["a.svg"] },
    ],
    [
      "code",
      '$a: "./"; .x { background: url($a + "a.svg"); }',
      ["a.svg"],
      { unseen: ["a.svg"] },
    ],
  ]);
  compareEach("a.module.scss", [
    [
      "CSS module",
      '@use "dep"; .x { background: url("my logo.svg"); }',
      ["_dep.scss", "my logo.svg"],
    ],
  ]);
});

describe("Sass without braces", () => {
  compareEach("a.sass", [
    ["use", '@use "./dep"\n', ["_dep.scss"]],
    ["semicolon", '@use "./dep";\n', ["_dep.scss"]],
    ["use on two lines", '@use\n  "./dep"\n', ["_dep.scss"]],
    ["forward on two lines", '@forward\n  "./dep"\n', ["_dep.scss"]],
    ["import on two lines", "@import\n  dep\n", null],
    ["list on two lines", "@import dep,\n  other\n", null],
    ["import", "@import dep, other\n", ["_dep.scss", "other.sass"]],
    [
      "import with quotes",
      '@import "my dep", other\n',
      ["_my dep.scss", "other.sass"],
    ],
    [
      "import-only file",
      "@import dep\n",
      ["_dep.scss"],
      { counts: ["_dep.import.sass"] },
    ],
    [
      "use beside an import-only file",
      '@use "dep"\n',
      ["_dep.scss"],
      { files: ["_dep.import.sass"] },
    ],
    [
      "comment",
      '// a\n  @import "./dep"\n.y\n  color: red\n',
      [],
      { files: ["_dep.scss"] },
    ],
    [
      "block comment",
      '/* a\n  @import "./dep"\n.y\n  color: red\n',
      [],
      { files: ["_dep.scss"] },
    ],
    [
      "load-css",
      '@use "sass:meta"\n.x\n  +meta.load-css("./dep")\n',
      ["_dep.scss"],
    ],
    [
      "load-css without a name",
      '@use "sass:meta" as *\n.x\n  +load-css("./dep")\n',
      ["_dep.scss"],
    ],
    [
      "load-css with include",
      '@use "sass:meta" as m\n.x\n  @include m.load-css("./dep")\n',
      ["_dep.scss"],
    ],
    ["own load-css", "=load-css($c)\n  color: $c\n.x\n  +load-css(red)\n", []],
    [
      "own load-css with a text",
      '@mixin load-css($c)\n  content: $c\n.x\n  +load-css("dep")\n',
      [],
      { files: ["_dep.scss"] },
    ],
    ["quoted url", '.x\n  background: url("./my logo.svg")\n', ["my logo.svg"]],
    [
      "escaped url",
      ".x\n  background: url(./my\\ logo.svg)\n",
      ["my logo.svg"],
    ],
    [
      "brackets in a url",
      '.x\n  background: url("./a (1).svg")\n',
      ["a (1).svg"],
    ],
    [
      "variable in a url",
      '$a: "./a.svg"\n.x\n  background: url($a)\n',
      ["a.svg"],
      { unseen: ["a.svg"] },
    ],
  ]);
});

describe("Less", () => {
  compareEach("a.less", [
    ["root path", '@import "/deep/dep";', ["/deep/dep.less"]],
    ...ASSETS,
    [
      "url in a variable",
      '@a: url("./my logo.svg"); .x { background: @a; }',
      ["my logo.svg"],
    ],
    [
      "plain url with a space",
      ".x { background: url(./my logo.svg); }",
      ["my logo.svg"],
    ],
    [
      "text without a change",
      '.x { background: ~"url(./a.svg)", url(~"./b.svg"); }',
      ["a.svg", "b.svg"],
    ],
    ["extension", '@import "./dep.less";', ["dep.less"]],
    ["text without a change", '@import ~"./dep.less";', ["dep.less"]],
    ["no extension", '@import "dep";', ["dep.less"]],
    ["space in the name", '@import "my dep";', ["my dep.less"]],
    ["reference", '@import (reference) "dep";', ["dep.less"]],
    ["options", '@import (less, optional) "dep.css";', ["dep.css"]],
    ["optional and gone", '@import (optional) "gone"; .y { color: red }', []],
    ["css", '@import "dep.css";', ["dep.css"]],
    ["url", '@import url("my dep.less");', ["my dep.less"]],
    ["url plain", "@import url(dep.less);", ["dep.less"]],
    ["partial", '@import "dep";', null, { files: ["_dep.less"] }],
    ["index", '@import "dep";', null, { files: ["dep/index.less"] }],
    ["less and css", '@import "dep";', ["dep.less"], { files: ["dep.css"] }],
    ["media", '@import "dep.less" screen;', ["dep.less"]],
    ["in a rule", '.x { @import "dep"; }', ["dep.less"]],
    [
      "comment",
      '@import /* "gone" */ (reference) "dep"; // @import "other";',
      ["dep.less"],
      { files: ["other.less"] },
    ],
    [
      "import-only name",
      '@import "dep";',
      ["dep.less"],
      { files: ["dep.import.less"] },
    ],
    ["own load-css", ".load-css(@c) { color: @c } .x { .load-css(red); }", []],
    [
      "variable",
      '@a: "dep"; @import "@{a}";',
      ["dep.less"],
      { isUnknown: true },
    ],
    [
      "other folder",
      '@import "../lib/b";',
      ["../lib/b.less", "../lib/my logo.svg"],
      {
        files: { "../lib/b.less": '.x { background: url("./my logo.svg"); }' },
      },
    ],
    [
      "variable in a url",
      '@a: "./a.svg"; .x { background: url(@a); }',
      ["a.svg"],
      { unseen: ["a.svg"] },
    ],
    [
      "variable in a text",
      '@a: "."; .x { background: url("@{a}/a.svg"); }',
      ["a.svg"],
      { unseen: ["a.svg"] },
    ],
  ]);
  compareEach("a.module.less", [
    [
      "CSS module",
      '@import "dep"; .x { background: url("my logo.svg"); }',
      ["dep.less", "my logo.svg"],
    ],
  ]);
});

describe("an image that Less reads for its CSS", () => {
  // Less and Vite do not name such a file, so the CSS shows that Less read it.
  it.each([
    ["data-uri", 'data-uri("my logo.svg")'],
    ["data-uri with a type", 'data-uri("image/svg+xml", "my logo.svg")'],
    ["image-width", 'image-width("my logo.svg")'],
    ["image-size", 'image-size("my logo.svg")'],
  ])("%s", async (_, value) => {
    const text = `.x { background: ${value}; }`;
    const logo = (size: number) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="1"/>`;
    const root = writeApp({
      "/package.json": "{}",
      "/src/theme.css": "",
      "card.stories.tsx": 'import "./a.less";\n',
      ...{ "a.less": text, "my logo.svg": logo(3) },
    });
    const filename = join(root, UI, "a.less");
    const before = await less.render(text, { filename });
    writeFileSync(join(root, UI, "my logo.svg"), logo(4));
    const after = await less.render(text, { filename });
    expect(after.css).not.toBe(before.css);
    const { files } = await askDesignKit(root);
    expect(Object.keys(files)).toContain(`${UI}/my logo.svg`);
  });
});

describe("a package", () => {
  compareEach("a.scss", [
    [
      "main",
      '@use "kit";',
      [`${KIT}/s/_all.scss`],
      kit({ sass: "s/_all.scss", main: "x.js" }),
    ],
    [
      "index",
      '@use "kit";',
      [`${KIT}/index.scss`],
      kit({ main: "lib/x.js" }, { [`${KIT}/lib/x.js`]: "" }),
    ],
    ["path", '@use "kit/s/all";', [`${KIT}/s/_all.scss`], kit({})],
    [
      "exports",
      '@use "kit";',
      [`${KIT}/_i.scss`],
      kit({ exports: { ".": { sass: "./_i.scss", default: "./x.js" } } }),
    ],
    [
      "only a script",
      '@use "kit";',
      null,
      kit({ main: "x.js" }, { [`${KIT}/x.js`]: "" }),
    ],
    [
      "file before it",
      '@use "kit";',
      ["_kit.scss"],
      kit({ sass: "all.scss" }, { [`${KIT}/all.scss`]: RULE }),
    ],
    [
      "imports of package.json",
      '@use "#dep" as d;',
      null,
      {
        files: {
          "/package.json": '{"imports":{"#dep":{"sass":"./s/_dep.scss"}}}',
          "/s/_dep.scss": RULE,
        },
      },
    ],
  ]);
  compareEach("a.less", [
    ["path in Less", '@import "kit/all";', [`${KIT}/all.less`], kit({})],
    [
      "main in Less",
      '@import "kit";',
      [`${KIT}/all.less`],
      kit({ less: "all.less" }),
    ],
  ]);
});
