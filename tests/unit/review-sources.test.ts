import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PATHS, type DesignKitPaths } from "../../src/core/config";
import { sha256 } from "../../src/core/transaction";
import type { ReviewItem } from "../../src/review/items";
import { createSourceReader } from "../../src/review/sources";

/** Holds the app folder, and files outside the app. */
let parent: string;
let dir: string;
let reader: ReturnType<typeof createSourceReader>;

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), "design-kit-sources-"));
  dir = join(parent, "app");
  write("package.json", '{ "imports": { "#lib/*": "./src/lib/*.ts" } }');
  write(
    "tsconfig.json",
    '{ "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }',
  );
  write(
    "components.json",
    '{ "tailwind": { "css": "src/app.css" }, "aliases": { "ui": "~/ui" } }',
  );
  write("src/app.css", "");
  write(".storybook/preview.ts", 'import "../src/app.css";\n');
  reader = createReader();
});
afterEach(() => rmSync(parent, { recursive: true, force: true }));

const createReader = (paths: Partial<DesignKitPaths> = {}) =>
  createSourceReader({
    appDir: dir,
    config: {
      schemaVersion: 1,
      kitVersion: "0.4.1",
      framework: "vite",
      // Most tests have no theme file, so that they list only their own files.
      paths: {
        ...DEFAULT_PATHS,
        ui: "src/ui",
        theme: "src/theme.css",
        ...paths,
      },
    },
  });

function write(path: string, content: string | Buffer): void {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function item(
  id: string,
  file: string,
  kind: ReviewItem["kind"] = "component",
): ReviewItem {
  return {
    id,
    name: id,
    group: "Other",
    kind,
    file,
    status: null,
    stories: [{ id: `${id}--default`, slug: "default", name: "Default" }],
    otherFiles: [],
    isBuilt: true,
    versions: [],
  };
}

/** Writes a component with a story beside it, and returns its item. */
function component(name: string, code = "", folder = "src/ui"): ReviewItem {
  const exported = name[0]!.toUpperCase() + name.slice(1);
  write(
    `${folder}/${name}.tsx`,
    `${code}\nexport interface ${exported}Props {}\nexport const ${exported} = () => null;\n`,
  );
  write(
    `${folder}/${name}.stories.tsx`,
    `import preview from "../../.storybook/preview";\nimport { ${exported} } from "./${name}";\nconst meta = preview.meta({ component: ${exported} });\nexport default meta;\n`,
  );
  return item(name, `${folder}/${name}.stories.tsx`);
}

/** Leaves out each component's own story file, which one test checks. */
async function read(...items: ReviewItem[]) {
  const sources = await reader.read(items);
  return Object.fromEntries(
    items.map(({ id, kind, file }) => {
      const { files, uses } = sources[id]!;
      const paths = Object.keys(files).filter(
        (path) => kind === "docs" || path !== file,
      );
      return [id, { files: paths, uses }];
    }),
  );
}

describe("files", () => {
  it("has the item's own story file, and not the one of an import", async () => {
    const card = component("card");
    const tabs = component("tabs", 'import "./card";');
    const { files } = (await reader.read([card, tabs])).tabs!;
    expect(files).toEqual({
      "src/ui/card.tsx": expect.any(String),
      "src/ui/tabs.stories.tsx": sha256(
        readFileSync(join(dir, "src/ui/tabs.stories.tsx")),
      ),
      "src/ui/tabs.tsx": expect.any(String),
    });
  });

  it("follows every kind of import inside the app", async () => {
    write("src/lib/a.ts", 'export * from "./b.js";\nexport const a = 1;\n');
    write("src/lib/b.ts", "export const b = 1;\n");
    write("src/lib/date.ts", "");
    write("src/lib/folder/index.tsx", "export const x = 1;\n");
    write("src/lib/lazy.tsx", "");
    write("src/ui/card.css", '@import "./base.css";\n');
    write("src/ui/base.css", "");
    write("src/ui/logo.png", Buffer.from([0x89, 0xff]));
    const card = component(
      "card",
      `import "react";
import { a } from "~/lib/a";
import "#lib/date";
import type { x } from "../lib/folder";
import "./card.css";
import logo from "./logo.png?url";
import "./missing";
const load = () => import("../lib/lazy");`,
    );
    expect((await read(card)).card).toEqual({
      files: [
        "package.json",
        "src/lib/a.ts",
        "src/lib/b.ts",
        "src/lib/date.ts",
        "src/lib/folder/index.tsx",
        "src/lib/lazy.tsx",
        "src/ui/base.css",
        "src/ui/card.css",
        "src/ui/card.tsx",
        "src/ui/logo.png",
      ],
      uses: [],
    });
  });

  it.each<[string, string, string]>([
    ["an index.js file", 'import "../lib";', "src/lib/index.js"],
    ["an index.jsx file", 'import "../lib";', "src/lib/index.jsx"],
    ["a file with .mjs", 'import "../lib/a";', "src/lib/a.mjs"],
    ["a file with .json", 'import data from "../lib/a";', "src/lib/a.json"],
    ["a path from the app folder", 'import "/src/lib/a";', "src/lib/a.ts"],
    ["a file as text", 'import a from "../lib/a.txt?raw";', "src/lib/a.txt"],
    [
      "a file behind new URL",
      'const a = new URL("../lib/a.png", import.meta.url).href;',
      "src/lib/a.png",
    ],
  ])("follows %s", async (_, code, path) => {
    write(path, "");
    expect((await read(component("card", code))).card!.files).toEqual(
      [path, "src/ui/card.tsx"].sort(),
    );
  });

  it.each([
    "url(./logo.png)",
    "url( logo.png )",
    'url("logo.png")',
    "url(~/ui/logo.png)",
    "url(/src/ui/logo.png)",
    "url(./logo.png#mark)",
    "url(./logo.png?inline)",
  ])("follows %s in a style sheet", async (value) => {
    write("src/ui/logo.png", "");
    write("src/ui/card.css", `.a { background: ${value} no-repeat; }\n`);
    expect(
      (await read(component("card", 'import "./card.css";'))).card!.files,
    ).toEqual(["src/ui/card.css", "src/ui/card.tsx", "src/ui/logo.png"]);
  });

  it.each([
    "@import url(./base.css) screen;",
    "@import url(base.css);",
    '@import "base.css";',
    '@import "./base";',
    '@import "~/ui/base.css" layer(base);',
  ])("follows %s", async (rule) => {
    write("src/ui/base.css", "");
    write(
      "src/ui/card.css",
      `@import "tailwindcss";\n@source "../ui";\n${rule}\n.a { mask: url(#a); background: url(data:image/png;base64,AA==) }\n`,
    );
    write("src/ui/index.ts", "export const other = 1;\n");
    expect(
      (await read(component("card", 'import "./card.css";'))).card!.files,
    ).toEqual(["src/ui/base.css", "src/ui/card.css", "src/ui/card.tsx"]);
  });

  describe("with an import through the app's package.json", () => {
    const setMap = (imports: object, more: object = {}) =>
      write("package.json", JSON.stringify({ ...more, imports }));
    const files = async (one: ReviewItem) =>
      (await reader.read([one]))[one.id]!.files;

    it("prefers it to an alias with the same name", async () => {
      setMap({ "#tone": "./src/live.js" });
      write(
        "tsconfig.json",
        '{ "compilerOptions": { "paths": { "#*": ["./src/*.d.ts"] } } }',
      );
      write("src/live.js", "export const tone = 1;\n");
      write("src/tone.d.ts", "export const tone: number;\n");
      write("src/size.d.ts", "export const size: number;\n");
      const card = component("card", 'import { tone } from "#tone";');
      const found = Object.keys(await files(card));
      expect(found).toContain("src/live.js");
      expect(found).not.toContain("src/tone.d.ts");
      // The alias still counts for what package.json does not have.
      const tabs = component("tabs", 'import type { size } from "#size";');
      expect(Object.keys(await files(tabs))).toContain("src/size.d.ts");
    });

    it("gives what a style sheet imports, and no element of the page", async () => {
      setMap({ "#sheet": "./src/styles/pal.css", "#photo": "./src/a.png" });
      write("src/styles/pal.css", ".demo { color: red; }\n");
      write("src/a.png", "image");
      write(
        "src/main.css",
        '@import "#sheet";\n.a { fill: url(#gradient); background: url("#photo"); }\n',
      );
      const found = await files(component("card", 'import "../main.css";'));
      expect(Object.keys(found)).toEqual([
        "package.json",
        "src/a.png",
        "src/main.css",
        "src/styles/pal.css",
        "src/ui/card.stories.tsx",
        "src/ui/card.tsx",
      ]);
    });

    it("notices when two targets change places, and no other edit", async () => {
      write("src/red.ts", "export const color = 'red';\n");
      write("src/blue.ts", "export const color = 'blue';\n");
      const card = component(
        "card",
        'import { color as text } from "#text";\nimport { color as fill } from "#fill";',
      );
      const map = { "#text": "./src/red.ts", "#fill": "./src/blue.ts" };
      setMap(map);
      const before = await files(card);
      setMap({ "#new": "./src/new.ts", ...map }, { version: "2.0.0" });
      expect(await files(card)).toEqual(before);
      setMap({ "#text": "./src/blue.ts", "#fill": "./src/red.ts" });
      const after = await files(card);
      expect(after).not.toEqual(before);
      expect({ ...after, "package.json": "" }).toEqual({
        ...before,
        "package.json": "",
      });
    });

    it("keeps its hash when a promotion moves the file and the import", async () => {
      const draft = `${DEFAULT_PATHS.draft}/card.tsx`;
      setMap({
        "#drafts/*": `./${DEFAULT_PATHS.draft}/*.tsx`,
        "#ui/*": "./src/ui/*.tsx",
      });
      write(draft, "export const Card = 1;\n");
      const usePage = (path: string) =>
        component("page", `import { Card } from "${path}";`, "src/routes");
      const before = await files(usePage("#drafts/card"));
      renameSync(join(dir, draft), join(dir, "src/card.tsx"));
      mkdirSync(join(dir, "src/ui"), { recursive: true });
      renameSync(join(dir, "src/card.tsx"), join(dir, "src/ui/card.tsx"));
      const after = await files(usePage("#ui/card"));
      expect(before["package.json"]).toMatch(/^[0-9a-f]{64}$/);
      expect(after["package.json"]).toBe(before["package.json"]);
    });

    it("covers every byte when the item imports package.json too", async () => {
      const map = { "#text": "./src/red.ts" };
      write("src/red.ts", "export const color = 'red';\n");
      const card = component(
        "card",
        'import "#text";\nimport { version } from "../../package.json";',
      );
      setMap(map, { version: "1.0.0" });
      const before = await files(card);
      setMap(map, { version: "2.0.0" });
      expect((await files(card))["package.json"]).not.toBe(
        before["package.json"],
      );
    });
  });

  it("takes the first target of an alias that has a file", async () => {
    write(
      "tsconfig.json",
      '{ "compilerOptions": { "paths": { "~/*": ["./custom/*", "./src/*"] } } }',
    );
    write("src/lib/color.ts", "");
    write("src/lib/folder/index.js", "");
    // A folder without an index file is no import.
    write("custom/lib/folder/other.ts", "");
    const card = component(
      "card",
      'import "~/lib/color";\nimport "~/lib/folder";',
    );
    expect((await read(card)).card!.files).toEqual([
      "src/lib/color.ts",
      "src/lib/folder/index.js",
      "src/ui/card.tsx",
    ]);
    write("custom/lib/color.ts", "");
    expect((await read(card)).card!.files).toContain("custom/lib/color.ts");
  });

  it("stops at packages and at files outside the app", async () => {
    write("node_modules/kit/index.js", "");
    write("../outside.ts", "");
    const card = component(
      "card",
      'import "../../node_modules/kit/index.js";\nimport "../../../outside";\nimport "../../package.json";',
    );
    expect((await read(card)).card?.files).toEqual([
      "package.json",
      "src/ui/card.tsx",
    ]);
  });

  it("ignores the line ends of a file, and no other byte", async () => {
    const card = component("card", 'import "./logo.png";');
    write("src/ui/card.tsx", 'import "./logo.png";\n// é\n');
    write("src/ui/logo.png", Buffer.from([0x89, 0x0a, 0xfe]));
    const before = (await reader.read([card])).card!.files;
    expect(before["src/ui/card.tsx"]).toBe(
      sha256('import "./logo.png";\n// é\n'),
    );
    write("src/ui/card.tsx", 'import "./logo.png";\r\n// é\r\n');
    write("src/ui/logo.png", Buffer.from([0x89, 0x0d, 0x0a, 0xff]));
    const after = (await reader.read([card])).card!.files;
    expect(after["src/ui/card.tsx"]).toBe(before["src/ui/card.tsx"]);
    expect(after["src/ui/logo.png"]).not.toBe(before["src/ui/logo.png"]);
  });

  it("leaves out a file that Git ignores, and what only it imports", async () => {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    write(".gitignore", "src/lib/tables.ts\n");
    write("src/lib/tables.ts", 'import "./behind";\n');
    write("src/lib/behind.ts", "");
    const card = component("card", 'import "../lib/tables";');
    expect((await read(card)).card?.files).toEqual(["src/ui/card.tsx"]);
    write(".gitignore", "# nothing\n");
    expect((await read(card)).card?.files).toEqual([
      "src/lib/behind.ts",
      "src/lib/tables.ts",
      "src/ui/card.tsx",
    ]);
  });

  it("holds an MDX page itself, and what it imports", async () => {
    write(
      "src/design/Foundations.mdx",
      'import css from "../app.css?raw";\n\n# Foundations\n',
    );
    const page = item(
      "foundations--docs",
      "src/design/Foundations.mdx",
      "docs",
    );
    expect((await read(page))["foundations--docs"]?.files).toEqual([
      "src/app.css",
      "src/design/Foundations.mdx",
    ]);
  });

  it("is empty for a story that is gone", async () => {
    expect(await read(item("card", "src/ui/card.stories.tsx"))).toEqual({
      card: { files: [], uses: [] },
    });
  });
});

describe("the items of a page", () => {
  it("are what it imports, through layouts and index files", async () => {
    const button = component("button");
    const card = component("card", 'import { Button } from "./button";');
    const nav = component("nav");
    const page = component(
      "home",
      'import { Card } from "../ui";',
      "src/routes",
    );
    const unused = component("unused");
    write(
      "src/ui/index.ts",
      'export * from "./card";\nexport * from "./unused";',
    );
    write("src/routes/about.tsx", 'import { helper } from "../lib/helper";');
    write("src/routes/__root.tsx", 'import { Nav } from "../ui/nav";');
    write("src/lib/helper.ts", "export const helper = 1;");
    const items = [button, card, nav, page, unused];
    const root = "src/routes/__root.tsx";
    expect(
      await reader.readPages(items, [
        ["src/routes/home.tsx", root],
        ["src/routes/about.tsx", root],
        ["src/routes/gone.tsx"],
      ]),
    ).toEqual([
      { item: "home", uses: ["button", "card", "nav"] },
      { item: null, uses: ["nav"] },
      { item: null, uses: [] },
    ]);
  });
});

describe("the theme", () => {
  const THEME = "src/theme.css";
  const hashes = async (...items: ReviewItem[]) => {
    const found = await reader.read(items);
    return items.map(({ id }) => found[id]!.files[THEME]);
  };
  /** The names of the items whose approval an edit of the theme ends. */
  const reopened = async (
    items: ReviewItem[],
    before: string,
    after: string,
  ): Promise<string[]> => {
    write(THEME, before);
    const old = await reader.read(items);
    write(THEME, after);
    const now = await reader.read(items);
    return items
      .map(({ id }) => id)
      .filter(
        (id) =>
          JSON.stringify(old[id]!.files) !== JSON.stringify(now[id]!.files),
      );
  };
  const page = () => {
    write("src/design/Foundations.mdx", "# Foundations\n");
    return item("foundations", "src/design/Foundations.mdx", "docs");
  };

  it("belongs to every item, with the files that it uses", async () => {
    write(
      THEME,
      '@import "tailwindcss";\n@import "./tokens.css";\n@plugin "./plugin.js";\n@source "./ui/card.tsx";\n@font-face { font-family: Brand; src: url(./brand.woff2); }\n',
    );
    write(
      "src/tokens.css",
      ':root { --brand: #123456; --logo: url("./logo.svg"); }\n',
    );
    write("src/plugin.js", 'import "./lib/plugin";');
    write("src/lib/plugin.js", "");
    write("src/brand.woff2", "");
    write("src/logo.svg", "");
    const all = [
      "src/brand.woff2",
      "src/lib/plugin.js",
      "src/plugin.js",
      "src/theme.css",
    ];
    expect(
      await read(
        component("card", 'const brand = "text-brand";'),
        component("tabs"),
        page(),
      ),
    ).toEqual({
      card: { files: [...all, "src/tokens.css", "src/ui/card.tsx"], uses: [] },
      tabs: { files: [...all, "src/ui/tabs.tsx"], uses: [] },
      foundations: {
        files: [
          "src/brand.woff2",
          "src/design/Foundations.mdx",
          "src/lib/plugin.js",
          "src/logo.svg",
          "src/plugin.js",
          "src/theme.css",
          "src/tokens.css",
        ],
        uses: [],
      },
    });
  });

  it("ends only the approvals of the items that an edit reaches", async () => {
    const items = [
      component("card", 'const box = "bg-card";'),
      component("page", 'import "./card";'),
      component("tabs", 'const tab = "bg-tab";'),
      page(),
    ];
    const css = (card: string) =>
      ":root { --base: " +
      card +
      "; --card: var(--base); --tab: red; }\n@theme inline { --color-card: var(--card); --color-tab: var(--tab); }\n";
    expect(await reopened(items, css("blue"), css("green"))).toEqual([
      "card",
      "page",
      "foundations",
    ]);
  });

  it("ends no approval for a comment, a space, or a token without a use", async () => {
    const items = [
      component("card", 'const box = "bg-card";'),
      component("tabs"),
    ];
    const before = ":root { --card: red; }\n";
    expect(
      await reopened(items, before, ":root {\n  /* New */ --card:   red;\n}\n"),
    ).toEqual([]);
    expect(
      await reopened(items, before, ":root { --card: red; --unused: 1px; }\n"),
    ).toEqual([]);
  });

  it("counts for every item where .storybook names it", async () => {
    write(".storybook/decorators.tsx", 'import "../src/lib/frame";\n');
    write("src/lib/frame.tsx", 'export const frame = "bg-frame";\n');
    expect(
      await reopened(
        [component("card"), component("tabs")],
        ":root { --frame: red; }\n",
        ":root { --frame: blue; }\n",
      ),
    ).toEqual(["card", "tabs"]);
  });

  it("counts where a package of the item reads it by name", async () => {
    write("node_modules/x/package.json", '{ "name": "x" }');
    write("node_modules/x/index.js", 'export const A = "var(--border)";');
    const items = [
      component("card", 'import { A } from "x";'),
      component("tabs"),
    ];
    const before = ":root { --border: red; --ring: red; }\n";
    expect(
      await reopened(items, before, ":root { --border: blue; --ring: red; }\n"),
    ).toEqual(["card"]);
    expect(
      await reopened(items, before, ":root { --border: red; --ring: blue; }\n"),
    ).toEqual([]);
    // An update of the package.
    const old = await hashes(...items);
    write("node_modules/x/index.js", 'export const A = "var(--ring)";');
    write("node_modules/x/package.json", '{ "name": "x", "version": "2.0.0" }');
    const now = await hashes(...items);
    expect(now[0]).not.toBe(old[0]);
    expect(now[1]).toBe(old[1]);
    expect(
      await reopened(items, before, ":root { --border: red; --ring: blue; }\n"),
    ).toEqual(["card"]);
  });

  it("counts for every item where a package of the theme reads it", async () => {
    write("node_modules/x/package.json", '{ "name": "x" }');
    write("node_modules/x/a.css", ".x { color: var(--border); }");
    const css = (color: string) =>
      '@import "x/a.css";\n:root { --border: ' + color + "; }\n";
    expect(
      await reopened([component("card")], css("red"), css("blue")),
    ).toEqual(["card"]);
  });

  it("counts as a whole when Tailwind searches a package", async () => {
    const css = (color: string) =>
      '@source "../node_modules/x/dist";\n:root { --other: ' + color + "; }\n";
    expect(
      await reopened([component("card")], css("red"), css("blue")),
    ).toEqual(["card"]);
  });

  it.each(['@reference "../theme.css";', '@import "~/theme.css";'])(
    "follows the same rule behind %s",
    async (rule) => {
      write("src/ui/card.css", rule + "\n.a { color: var(--card); }\n");
      const items = [component("card", 'import "./card.css";')];
      const css = (card: string, tab: string) =>
        ":root { --card: " + card + "; --tab: " + tab + "; }\n";
      expect(
        await reopened(items, css("red", "red"), css("red", "blue")),
      ).toEqual([]);
      expect(
        await reopened(items, css("red", "red"), css("blue", "red")),
      ).toEqual(["card"]);
    },
  );

  it("counts as a whole for a component that shows its text", async () => {
    expect(
      await reopened(
        [component("card", 'import css from "../theme.css?raw";')],
        ":root { --other: red; }\n",
        ":root { --other: blue; }\n",
      ),
    ).toEqual(["card"]);
  });

  it("keeps its hash when a story gets another status", async () => {
    const card = component("card");
    const tabs = component("tabs");
    const story = readFileSync(join(dir, card.file), "utf8");
    write(
      THEME,
      ".agreed { color: red; }\n.tags { color: red; }\n:root { --agreed: red; }\n",
    );
    const before = await hashes(card, tabs);
    write(
      card.file,
      story.replace("{ component", '{ tags: ["agreed"], component'),
    );
    expect(await hashes(card, tabs)).toEqual(before);
  });

  it("keeps its hash when a promotion changes the paths to a draft", async () => {
    const DRAFTS = DEFAULT_PATHS.draft;
    write(DRAFTS + "/logo.svg", "");
    write(DRAFTS + "/tag.tsx", "export const tag = 1;\n");
    // The words of the path are no names in the file.
    const css = (path: string) =>
      '@source "' +
      path +
      '/tag.tsx";\n.logo { mask: url(' +
      path +
      "/logo.svg) }\n:root { --draft: 1; --components: 1; }\n";
    write(THEME, css("../" + DRAFTS));
    const before = await hashes(
      component("page", 'import "~/../' + DRAFTS + '/tag";', "src/routes"),
    );
    mkdirSync(join(dir, "src/ui"), { recursive: true });
    for (const name of ["logo.svg", "tag.tsx"])
      renameSync(join(dir, DRAFTS, name), join(dir, "src/ui", name));
    write(THEME, css("./ui"));
    expect(
      await hashes(component("page", 'import "~/ui/tag";', "src/routes")),
    ).toEqual(before);
  });

  it("counts only when Git has it", async () => {
    const card = component("card", 'const box = "bg-brand";');
    expect(await hashes(card)).toEqual([undefined]);
    write(THEME, ":root { --brand: #123456; }\n");
    expect(await hashes(card)).toEqual([expect.any(String)]);
    execFileSync("git", ["init", "-q"], { cwd: dir });
    write(".gitignore", "src/theme.css\n");
    expect(await hashes(card)).toEqual([undefined]);
  });

  describe("with a page of the app", () => {
    const rule = (selector: string, color = "red") =>
      `${selector} { color: ${color}; }\n`;
    /** What an edit of the rule ends. */
    const edited = (items: ReviewItem[], selector: string) =>
      reopened(items, rule(selector), rule(selector, "blue"));
    const setPage = (code: string, file = "src/routes/index.tsx") =>
      write(file, `export const Page = () => ${code};\n`);
    const pair = () => [
      component("card", 'const box = "card-box";'),
      component("tabs"),
    ];

    it("ends no approval for a class that only the page names", async () => {
      setPage('<main className="hero btn-shadow" />');
      const items = pair();
      expect(await edited(items, ".hero")).toEqual([]);
      expect(await edited(items, ".card-box")).toEqual(["card"]);
      // Two words of the name can still be joined in the component.
      expect(await edited(items, ".btn-shadow")).toEqual([]);
      component("tabs", 'const tab = `btn-${"shadow"}`;');
      expect(await edited(items, ".btn-shadow")).toEqual(["tabs"]);
    });

    it.each([
      [".hero .card-box", ["card"]],
      [".hero:has(input:checked) > .card-box", ["card"]],
      ["html.hero .card-box", ["card"]],
      ['[data-kind="build"] .card-box', ["card"]],
      [".hero > *", ["card", "tabs"]],
      [".hero a", ["card", "tabs"]],
      [".hero :is(h1, h2)", ["card", "tabs"]],
      ["html.hero", ["card", "tabs"]],
      ["html.hero h1", []],
      [":is(html, body).hero", ["card", "tabs"]],
      [":where(:root).hero", ["card", "tabs"]],
      [".body.hero, .hero.html-page", []],
      [".hero:not(html, body)[data-kind=body]", []],
      // These style only an element of the page.
      [".card-box .hero", []],
      [".hero:has(.card-box)", []],
      [".hero[data-kind]:hover::before", []],
    ])("ends the approval of what can be inside %s", async (selector, ids) => {
      setPage('<main className="hero" data-kind="build" />');
      expect(await edited(pair(), selector)).toEqual(ids);
    });

    it("ends every approval for what a page sets in code", async () => {
      // It could be `body`, and the code can get that in any way.
      setPage('<main ref={(node) => { node.dataset.kind = "build"; }} />');
      expect(await edited(pair(), "[data-kind]")).toEqual(["card", "tabs"]);
    });

    it.each([
      ["the layout", '<html className="hero" data-kind="build" />'],
      [
        "a script",
        '(document.body.classList.add("hero"), (document.body.dataset.kind = "build"))',
      ],
      [
        "a ref",
        '<main ref={() => { document.body.dataset.kind = "build"; document.body.className = "hero"; }} />',
      ],
    ])(
      "ends every approval for a name that %s sets on the page",
      async (_, code) => {
        setPage(code);
        setPage(
          '<main className="hero" data-kind="build" />',
          "src/routes/b.tsx",
        );
        const items = [
          ...pair(),
          // A component that names it too makes no difference for an attribute.
          component("menu", '<i data-kind="build" />;'),
        ];
        const all = items.map(({ id }) => id);
        expect(await edited(items, ".hero")).toEqual(all);
        expect(await edited(items, "[data-kind]")).toEqual(all);
      },
    );

    it("ends every approval for an attribute that a component sets on the page", async () => {
      const items = [
        component(
          "card",
          'document.documentElement.setAttribute("data-kind", "a");',
        ),
        component("tabs"),
      ];
      expect(await edited(items, "[data-kind]")).toEqual(["card", "tabs"]);
    });

    it("ends every approval for a class that a theme switch sets on the page", async () => {
      const items = [
        component("card", 'document.body.classList.toggle("theme-b");'),
        // This one only stops the page from scrolling.
        component(
          "tabs",
          'const kind = "theme-c"; document.body.style.overflow = "hidden";',
        ),
      ];
      expect(await edited(items, "body.theme-b")).toEqual(["card", "tabs"]);
      expect(await edited(items, ".theme-b")).toEqual(["card", "tabs"]);
      expect(await edited(items, ".theme-c")).toEqual(["tabs"]);
      setPage('<html className="theme-c" />');
      expect(await edited(items, ".theme-c")).toEqual(["card", "tabs"]);
    });

    it("ends the approval of what can render a tag inside", async () => {
      setPage('<main className="hero" />');
      write("node_modules/x/package.json", '{ "name": "x" }');
      write("node_modules/x/index.js", 'export const X = () => jsx("h2");');
      write("node_modules/y/package.json", '{ "name": "y" }');
      write("node_modules/y/index.js", "export const Y = (n) => jsx(`h${n}`);");
      const items = [
        component("card", "const a = <h1>A</h1>;"),
        component("tabs", "const a = <b>The first</b>;"),
        component("menu", 'import { X } from "x";'),
        component("list", 'import { Y } from "y";'),
        component("html", "const a = <i dangerouslySetInnerHTML={b} />;"),
        component("level", "const Tag = `h${level}`;"),
        component("open", 'import { a } from "gone";'),
        component("as", 'const A = ({ as: Tag = "b" }) => <Tag />;'),
      ];
      expect(await edited(items, ".hero h1")).toEqual([
        ...["card", "list", "html", "level", "open", "as"],
      ]);
      expect(await edited(items, ".hero h2:hover")).toEqual([
        ...["menu", "list", "html", "level", "open", "as"],
      ]);
      // The page has no part in these.
      expect(await edited(items, "h1")).toEqual(items.map(({ id }) => id));
      expect(await edited(items, ".hero, h1")).toEqual(
        items.map(({ id }) => id),
      );
    });

    it.each([
      [".hero { .card-box { X } }", ["card"]],
      [".hero { & .card-box { X } }", ["card"]],
      [".hero { @media print { > h1 { X } } }", ["card", "tabs"]],
      ["@utility wrap { .card-box { X } }", ["card"]],
      ["@utility wrap { &:hover { & > .card-box { X } } }", ["card"]],
      [".card-box { .hero & { X } }", ["card"]],
      [".hero { &:hover { X } }", []],
      [".hero { .dark & { X } }", []],
      ["@utility wrap { &:hover { X } }", []],
      // The elements inside get the token too.
      [".hero { --card-box: X }", ["card"]],
      ["[data-kind] { --card-box: X }", ["card"]],
      ["@utility wrap { --card-box: X }", ["card"]],
      [".hero { --other: X }", []],
    ])("follows the same rule for %s", async (css, ids) => {
      setPage('<main className="hero wrap" data-kind="build" />');
      const items = [
        component("card", 'const box = "card-box var(--card-box)";'),
        component("tabs"),
      ];
      const before = css.replace("X", "top: 0;").replace(": top: 0;", ": 0;");
      expect(
        await reopened(items, before, before.replace("0;", "1px;")),
      ).toEqual(ids);
    });

    it("joins no name from a comment, a text or an import path", async () => {
      setPage('<main className="btn-shadow" data-kind="build" />');
      write(
        ".storybook/theme.tsx",
        'import "../src/lib/shadow";\n// The kind of shadow.\nexport const a = <p title="btn">A shadow of a kind</p>;\n',
      );
      write("src/lib/shadow.ts", "");
      expect(await edited(pair(), ".btn-shadow")).toEqual([]);
      expect(await edited(pair(), "[data-kind]")).toEqual([]);
      write(
        ".storybook/more.ts",
        'export const more = (tone = "shadow") => [`btn-${tone}`, (document.body.dataset.kind = tone)];',
      );
      expect(await edited(pair(), ".btn-shadow")).toEqual(["card", "tabs"]);
      expect(await edited(pair(), "[data-kind]")).toEqual(["card", "tabs"]);
    });

    it("ends every approval for a class that nothing names", async () => {
      setPage('<main className="hero" />');
      expect(await edited(pair(), ".banner")).toEqual(["card", "tabs"]);
      expect(await edited(pair(), ".hero-title")).toEqual(["card", "tabs"]);
    });

    it("ends no approval for a new class with the page that uses it", async () => {
      const items = pair();
      write(THEME, rule(".card-box"));
      const before = await hashes(...items);
      write(THEME, rule(".card-box") + rule(".hero"));
      expect(await hashes(...items)).not.toEqual(before);
      // The reader notices a page that is new, and an edit of one.
      setPage('<main className="hero" />');
      expect(await hashes(...items)).toEqual(before);
      setPage("<main />");
      expect(await hashes(...items)).not.toEqual(before);
      setPage('<main className="hero" />');
      expect(await hashes(...items)).toEqual(before);
      rmSync(join(dir, "src/routes/index.tsx"));
      expect(await hashes(...items)).not.toEqual(before);
    });

    it("follows the same rule for a utility and an animation", async () => {
      setPage(
        '<main className="wrap tab-4" style={{ animation: "wave 1s" }} />',
      );
      const items = pair();
      const utility = (name: string, width: number) =>
        `@utility ${name} { width: ${width}px; }\n`;
      const wave = (angle: number) =>
        `@keyframes wave { to { rotate: ${angle}deg; } }\n`;
      expect(
        await reopened(items, utility("wrap", 1), utility("wrap", 2)),
      ).toEqual([]);
      expect(
        await reopened(items, utility("tab-*", 1), utility("tab-*", 2)),
      ).toEqual([]);
      expect(await reopened(items, wave(1), wave(2))).toEqual([]);
      setPage("<main />");
      expect(
        await reopened(items, utility("wrap", 1), utility("wrap", 2)),
      ).toEqual(["card", "tabs"]);
      expect(await reopened(items, wave(1), wave(2))).toEqual(["card", "tabs"]);
    });

    it.each([
      ["a test", "src/routes/index.test.tsx"],
      ["a story outside the review", "src/routes/index.stories.tsx"],
      ["a folder of tests", "src/__tests__/page.tsx"],
      ["a test folder of the app", "tests/page.tsx"],
      ["a generated file", "src/routeTree.gen.ts"],
      ["a declaration file", "src/page.d.ts"],
      ["a setting", "tailwind.config.ts"],
      ["a package", "node_modules/x/index.tsx"],
      ["a build", "dist/page.tsx"],
    ])("does not take the names of %s", async (_, file) => {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      write(".gitignore", "dist/\nnode_modules/\n");
      write(file, 'export const page = "hero";\n');
      expect(await edited(pair(), ".hero")).toEqual(["card", "tabs"]);
    });

    it("does not take the names of a documentation page", async () => {
      write("src/design/swatches.tsx", 'export const all = ["hero"];\n');
      write("src/design/Classes.mdx", 'import { all } from "./swatches";\n');
      write("src/design/Foundations.mdx", "`hero`\n");
      const items = pair();
      expect(await edited(items, ".hero")).toEqual(["card", "tabs"]);
      const docs = item("classes", "src/design/Classes.mdx", "docs");
      expect(await edited([...items, docs], ".hero")).toEqual([
        "card",
        "tabs",
        "classes",
      ]);
    });

    it.each([
      ["text", "<p>Our hero</p>"],
      ["a comment", "<p>{/* hero */}</p>"],
      ["a variable", "hero"],
      ["a selector", 'document.querySelector(".hero")'],
      ["a rule of Tailwind", '<p className="[&_.hero]:p-2" />'],
    ])("does not take a name in %s for a class", async (_, code) => {
      setPage(code);
      expect(await edited(pair(), ".hero")).toEqual(["card", "tabs"]);
    });

    it("counts for a component whose package can set the class", async () => {
      write("node_modules/x/package.json", '{ "name": "x" }');
      write(
        "node_modules/x/index.js",
        'const name = "slide-track"; export const A = () => join(name);',
      );
      setPage('<main className="slide-track" />');
      const items = [
        component("card", 'import { A } from "x";'),
        component("tabs"),
      ];
      expect(await edited(items, ".slide-track")).toEqual(["card"]);
    });

    it.each([
      ["a file that Git ignores", 'import { a } from "../generated";'],
      ["a file that is not there", 'import { a } from "virtual:classes";'],
      ["a package that is not there", 'import { a } from "gone";'],
      ["a folder", 'const all = import.meta.glob("./parts/*.tsx");'],
      ["a path from a variable", "const load = (a: string) => import(a);"],
    ])("counts for a component that imports %s", async (_, code) => {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      write(".gitignore", "src/generated.ts\n");
      write("src/generated.ts", 'export const a = "hero data-kind";\n');
      setPage('<main className="hero" data-kind="build" />');
      const items = [component("card", code), component("tabs")];
      expect(await edited(items, ".hero")).toEqual(["card"]);
      expect(await edited(items, "[data-kind]")).toEqual(["card"]);
    });

    it.each([
      ["a file that Git ignores", 'export * from "../generated";'],
      ["a file that is not there", 'export * from "virtual:classes";'],
      ["a package that nobody read", 'export { a } from "motion";'],
      ["a package that sets it", 'export { a } from "x";'],
    ])("counts through an index file that exports %s", async (_, code) => {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      write(".gitignore", "src/generated.ts\nnode_modules\n");
      write("src/generated.ts", 'export const a = "hero data-kind";\n');
      write("node_modules/motion/package.json", '{ "name": "motion" }');
      write("node_modules/motion/index.js", 'export const a = "hero";');
      write("node_modules/x/package.json", '{ "name": "x" }');
      write("node_modules/x/index.js", 'export const a = "hero data-kind";');
      write("src/lib/index.ts", `${code}\nexport * from "./other";\n`);
      write("src/lib/other.ts", "export const other = 1;\n");
      setPage('<main className="hero" data-kind="build" />');
      const items = [
        component("card", 'import { a } from "../lib";'),
        component("tabs"),
        component("menu", 'import { other } from "../lib";'),
      ];
      const opened = await edited(items, "[data-kind]");
      expect(opened).toContain("card");
      expect(opened).not.toContain("tabs");
      // Motion is known to set attributes, and no class of an app.
      if (!code.includes("motion"))
        expect(await edited(items, ".hero")).toContain("card");
    });

    it("reads the names in a file that Git ignores", async () => {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      write(".gitignore", "src/tables.ts\n");
      write("src/tables.ts", 'export default ["flex", "btn-"];\n');
      write(".storybook/preview.ts", 'import "../src/lib/cn";\n');
      write("src/lib/cn.ts", 'import tables from "../tables";\n');
      setPage(
        '<main className="hero btn-shadow wrap" data-kind="build" data-wide />',
      );
      const items = [
        component("card", 'const tone = "shadow";'),
        component("tabs"),
      ];
      expect(await edited(items, ".hero")).toEqual([]);
      expect(await edited(items, "[data-kind]")).toEqual([]);
      // The component can join its own piece with one from that file.
      expect(await edited(items, ".btn-shadow")).toEqual(["card"]);
      const utility = (width: number) =>
        `@utility wrap { width: ${width}px; }\n`;
      expect(await reopened(items, utility(1), utility(2))).toEqual([]);

      // The reader notices an edit of the file, and it is in no approval.
      write("src/tables.ts", 'export default ["hero", "wrap", "data-kind"];\n');
      expect(await edited(items, ".hero")).toEqual(["card", "tabs"]);
      expect(await edited(items, "[data-kind]")).toEqual(["card", "tabs"]);
      expect(await edited(items, "[data-wide]")).toEqual([]);
      expect(await reopened(items, utility(1), utility(2))).toEqual([
        "card",
        "tabs",
      ]);
      const { card } = await reader.read(items);
      expect(Object.keys(card?.files ?? {})).not.toContain("src/tables.ts");
    });

    it("cannot tell when a file that Git ignores imports another", async () => {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      write(".gitignore", "src/tables.ts\n");
      write("src/tables.ts", 'export * from "./more";\n');
      write("src/more.ts", "export const more = 1;\n");
      setPage('<main className="hero" />');
      const items = [
        component("card", 'import { more } from "../tables";'),
        component("tabs"),
      ];
      expect(await edited(items, ".hero")).toEqual(["card"]);
    });

    it("counts for a class that TanStack Router sets", async () => {
      setPage('<main className="active" />');
      expect(await edited(pair(), ".active")).toEqual(["card", "tabs"]);
      // Another component names it too, as Tailwind's variant.
      const items = [
        component("card", "// The link to the active page."),
        component("tabs", 'const a = { activeOptions: "x" };'),
        component("menu", '<b className="active:top-1" />;'),
        component("list"),
      ];
      expect(await edited(items, ".active")).toEqual(["card", "tabs", "menu"]);
    });

    describe("and a rule for an attribute", () => {
      const KIND = '.dark [data-kind="build"]';
      const tokens = (color: string) => `${KIND} { --k3: ${color}; }\n`;

      it("counts only for a component that can set it", async () => {
        setPage('<main data-kind="build" />');
        const items = [
          component("card", 'const a = "text-k3";'),
          component("tabs", '<i data-kind="build" className="text-k3" />;'),
          component("list", 'const a = { [`data-${"kind"}`]: "text-k3" };'),
        ];
        expect(await edited(items, KIND)).toEqual(["tabs", "list"]);
        // The first one gets the token when it is inside such an element.
        expect(await reopened(items, tokens("red"), tokens("blue"))).toEqual([
          "card",
          "tabs",
          "list",
        ]);
      });

      it("counts for every component when code can set it on the page", async () => {
        setPage('<main data-kind="build" />');
        const menu = component(
          "menu",
          'set({ dataset: { kind: "text-k3" } });',
        );
        expect(await edited([component("card"), menu], KIND)).toEqual([
          "card",
          "menu",
        ]);
      });

      it("counts for a component whose story sets it", async () => {
        const card = component("card");
        const story = readFileSync(join(dir, card.file), "utf8");
        write(card.file, `${story}const args = { "data-kind": "build" };\n`);
        expect(await edited([card, component("tabs")], KIND)).toEqual(["card"]);
      });

      it("counts for every component where .storybook sets it", async () => {
        setPage('<main data-kind="build" />');
        write(".storybook/theme.ts", 'document.body.dataset.kind = "build";');
        expect(await edited(pair(), KIND)).toEqual(["card", "tabs"]);
      });

      it("counts for a component whose package can set it", async () => {
        write("node_modules/x/package.json", '{ "name": "x" }');
        write(
          "node_modules/x/index.js",
          "export const A = ({ kind }) => set(`data-${key({ kind })}`);",
        );
        write("node_modules/motion/package.json", '{ "name": "motion" }');
        write("node_modules/motion/index.js", "export const m = 1;");
        setPage('<main data-kind="build" />');
        const items = [
          component("card", 'import { A } from "x";'),
          component("tabs"),
          // The kit does not read this package, so it cannot tell.
          component("menu", 'import { m } from "motion";'),
        ];
        expect(await edited(items, KIND)).toEqual(["card", "menu"]);
      });

      it("counts for every component when the kit cannot tell", async () => {
        const items = pair();
        // Nothing names it.
        expect(await edited(items, KIND)).toEqual(["card", "tabs"]);
        component("card", "// Inside data-kind, the color changes.");
        expect(await edited(items, KIND)).toEqual(["card", "tabs"]);
        setPage('<main data-kind="build" aria-busy="true" hidden />');
        for (const selector of [
          "[aria-busy]",
          "[hidden]",
          ":is([data-kind])",
          "[data-kind], a",
          String.raw`[data-kind] .a\:b`,
        ])
          expect(await edited(items, selector)).toEqual(["card", "tabs"]);
      });
    });

    it("also gives the hashes by the rules of 0.5.0-rc.2", async () => {
      setPage('<main className="hero" data-kind="build" />');
      write("src/hero.png", "");
      const items = pair();
      write(
        THEME,
        ".hero { background: url(./hero.png); }\n[data-kind] { top: 0; }\n",
      );
      const read = await reader.read(items);
      expect(Object.keys(read.card!.files)).not.toContain("src/hero.png");
      expect(read.card!.files).not.toHaveProperty([THEME]);
      // Written by the build of 26a5137 for the same files.
      expect(read.card!.earlier).toEqual({
        ...read.card!.files,
        "src/hero.png": sha256(""),
        [THEME]:
          "8d9e69e21d7f69bc480baf8af6e47fdafbf450f924b885ebfa028c8cd4c7da37",
      });
      write(THEME, ".card-box { top: 0; }\n");
      expect((await reader.read(items)).card).not.toHaveProperty("earlier");
    });
  });
});

describe("a package of the same repository", () => {
  const PALETTE = "../packages/sdk/dist/palette.css";
  beforeEach(() => {
    execFileSync("git", ["init", "-q"], { cwd: parent });
    write("../.gitignore", "dist\n");
    write(
      "../packages/sdk/package.json",
      JSON.stringify({
        name: "@acme/sdk",
        exports: {
          ".": "./src/index.ts",
          "./palette.css": "./dist/palette.css",
          "./types": { types: "./types.d.ts" },
        },
      }),
    );
    write("../packages/sdk/src/index.ts", 'export * from "./logo.js";\n');
    write(
      "../packages/sdk/src/logo.tsx",
      'import "x";\nexport const Logo = 1;\n',
    );
    write("../node_modules/x/package.json", '{ "name": "x" }');
    write("../node_modules/x/index.js", "");
    write(PALETTE, ":root { --brand: red; --other: red; }\n");
    mkdirSync(join(dir, "node_modules/@acme"), { recursive: true });
    symlinkSync(
      join(parent, "packages/sdk"),
      join(dir, "node_modules/@acme/sdk"),
    );
  });
  const missing = async (...items: ReviewItem[]) => {
    const found = await reader.read(items);
    return items.map(({ id }) => found[id]!.missing);
  };
  const NO_PALETTE = [
    { file: "packages/sdk/dist/palette.css", package: "@acme/sdk" },
  ];

  it("gives its files, also those that Git ignores", async () => {
    const card = component(
      "card",
      'import { Logo } from "@acme/sdk";\nimport "@acme/sdk/palette.css";\nimport type { T } from "@acme/sdk/types";',
    );
    expect((await read(card)).card!.files).toEqual([
      "../packages/sdk/dist/palette.css",
      "../packages/sdk/package.json",
      "../packages/sdk/src/index.ts",
      "../packages/sdk/src/logo.tsx",
      "src/ui/card.tsx",
    ]);
    expect(await missing(card)).toEqual([undefined]);
  });

  it("gives its files for a relative path too", async () => {
    const card = component("card", 'import "../../../packages/sdk/src/logo";');
    expect((await read(card)).card!.files).toEqual([
      "../packages/sdk/src/logo.tsx",
      "src/ui/card.tsx",
    ]);
  });

  it("leaves out an ignored file of the app, as before", async () => {
    write("dist/a.ts", "");
    expect(
      (await read(component("card", 'import "../../dist/a";'))).card!.files,
    ).toEqual(["src/ui/card.tsx"]);
  });

  it("gives nothing outside a repository", async () => {
    rmSync(join(parent, ".git"), { recursive: true });
    expect(
      (await read(component("card", 'import "@acme/sdk/palette.css";'))).card!
        .files,
    ).toEqual(["src/ui/card.tsx"]);
  });

  it("notices when a file changes, goes, and comes back", async () => {
    const card = component("card", 'import "@acme/sdk/palette.css";');
    const hash = async () => (await reader.read([card])).card!.files[PALETTE];
    const before = await hash();
    expect(before).toBe(sha256(readFileSync(join(dir, PALETTE))));
    const text = readFileSync(join(dir, PALETTE), "utf8");
    rmSync(join(dir, PALETTE));
    expect(await hash()).toBeUndefined();
    expect(await missing(card)).toEqual([NO_PALETTE]);
    write(PALETTE, text);
    expect(await hash()).toBe(before);
    expect(await missing(card)).toEqual([undefined]);
  });

  it.each([
    [
      "an export without a target",
      'import "@acme/sdk/gone";',
      "@acme/sdk/gone",
    ],
    [
      "a relative path",
      'import "../../../packages/sdk/src/gone";',
      "packages/sdk/src/gone",
    ],
  ])("names the package for %s", async (_, code, file) => {
    expect(await missing(component("card", code))).toEqual([
      [{ file, package: "@acme/sdk" }],
    ]);
  });

  it("names a file that is missing behind another package file", async () => {
    write(
      "../packages/sdk/src/logo.tsx",
      'import "./gone";\nimport "@acme/icons";\nexport const Logo = 1;\n',
    );
    const card = component("card", 'import { Logo } from "@acme/sdk";');
    // No package in the repository has the name @acme/icons.
    expect(await missing(card)).toEqual([
      [{ file: "packages/sdk/src/gone", package: "@acme/sdk" }],
    ]);
  });

  describe("with an import through its package.json", () => {
    const TONE = "../packages/sdk/dist/tone.js";
    const card = () => component("card", 'import { Logo } from "@acme/sdk";');
    const useTone = (target: string) => {
      const file = join(parent, "packages/sdk/package.json");
      const manifest: object = JSON.parse(readFileSync(file, "utf8"));
      const imports = {
        "#tone": target,
        "#dist/*": "./dist/*.js",
        "#tones": "tones",
      };
      write(
        "../packages/sdk/package.json",
        JSON.stringify({ ...manifest, imports }),
      );
      write(
        "../packages/sdk/src/logo.tsx",
        'import { tone } from "#tone";\nexport const Logo = tone;\n',
      );
    };

    it("gives the file that Vite loads, and not its types", async () => {
      useTone("./dist/tone.js");
      write(TONE, "export const tone = 1;\n");
      write("../packages/sdk/dist/tone.d.ts", "export const tone: number;\n");
      const files = async () => (await read(card())).card!.files;
      const before = await files();
      expect(before).toContain(TONE);
      expect(before).not.toContain("../packages/sdk/dist/tone.d.ts");
      rmSync(join(dir, TONE));
      const gone = [
        { file: "packages/sdk/dist/tone.js", package: "@acme/sdk" },
      ];
      expect(await missing(card())).toEqual([gone]);
      rmSync(join(dir, "../packages/sdk/dist/tone.d.ts"));
      expect(await missing(card())).toEqual([gone]);
    });

    it("follows it to another package", async () => {
      useTone("@acme/tones");
      write("../packages/tones/package.json", '{ "name": "@acme/tones" }');
      write("../packages/tones/index.js", "export const tone = 1;\n");
      mkdirSync(join(parent, "packages/sdk/node_modules/@acme"), {
        recursive: true,
      });
      symlinkSync(
        join(parent, "packages/tones"),
        join(parent, "packages/sdk/node_modules/@acme/tones"),
      );
      expect((await read(card())).card!.files).toContain(
        "../packages/tones/index.js",
      );
    });

    it("follows it to another entry, and from there to another package", async () => {
      useTone("#dist/tone");
      write(TONE, "export const tone = 1;\n");
      expect((await read(card())).card!.files).toContain(TONE);
      write("../packages/tones/package.json", '{ "name": "@acme/tones" }');
      write("../packages/tones/index.js", "export const tone = 1;\n");
      mkdirSync(join(parent, "packages/sdk/node_modules"));
      symlinkSync(
        join(parent, "packages/tones"),
        join(parent, "packages/sdk/node_modules/tones"),
      );
      useTone("#tones");
      expect((await read(card())).card!.files).toContain(
        "../packages/tones/index.js",
      );
      useTone("#tone");
      expect((await read(card())).card!.files).not.toContain(TONE);
    });

    it("finds a file behind a star", async () => {
      useTone("./dist/tone.js");
      write(TONE, "");
      write("../packages/sdk/dist/size.js", "");
      write("../packages/sdk/src/logo.tsx", 'import "#dist/size";\n');
      expect((await read(card())).card!.files).toContain(
        "../packages/sdk/dist/size.js",
      );
    });
  });

  it("notices when two exports change places", async () => {
    write("../packages/sdk/src/red.ts", "export const color = 'red';\n");
    write("../packages/sdk/src/blue.ts", "export const color = 'blue';\n");
    const card = component(
      "card",
      'import { color as text } from "@acme/sdk/text";\nimport { color as fill } from "@acme/sdk/fill";',
    );
    const filesWith = async (text: string, fill: string) => {
      const exports = { "./text": text, "./fill": fill };
      write(
        "../packages/sdk/package.json",
        JSON.stringify({ name: "@acme/sdk", exports }),
      );
      return (await reader.read([card])).card!.files;
    };
    const before = await filesWith("./src/red.ts", "./src/blue.ts");
    expect(await filesWith("./src/blue.ts", "./src/red.ts")).not.toEqual(
      before,
    );
    expect(await filesWith("./src/red.ts", "./src/blue.ts")).toEqual(before);
  });

  it("gives theme files that follow the rules of the theme", async () => {
    write("src/theme.css", '@import "@acme/sdk/palette.css";\n');
    const items = [
      component("card", 'const box = "text-brand";'),
      component("tabs"),
    ];
    const keys = async () =>
      Object.values(await reader.read(items)).map(
        ({ files }) => files[PALETTE],
      );
    const before = await keys();
    expect(before).toEqual([expect.any(String), undefined]);
    write(PALETTE, ":root { --brand: red; --other: blue; }\n");
    expect(await keys()).toEqual(before);
    write(PALETTE, ":root { --brand: blue; --other: blue; }\n");
    expect((await keys())[0]).not.toBe(before[0]);
  });

  it("is missing for every item when the theme or .storybook needs it", async () => {
    const items = [component("card"), component("tabs")];
    rmSync(join(dir, PALETTE));
    write("src/theme.css", '@import "@acme/sdk/palette.css";\n');
    expect(await missing(...items)).toEqual([NO_PALETTE, NO_PALETTE]);
    write("src/theme.css", "");
    expect(await missing(...items)).toEqual([undefined, undefined]);
    write(".storybook/preview.ts", 'import "@acme/sdk/palette.css";\n');
    expect(await missing(...items)).toEqual([NO_PALETTE, NO_PALETTE]);
  });

  it("can have the theme itself", async () => {
    reader = createReader({ theme: PALETTE });
    const [card, tabs] = [
      component("card", 'const box = "text-brand";'),
      component("tabs"),
    ];
    const found = await read(card, tabs);
    expect(found.card!.files).toEqual([PALETTE, "src/ui/card.tsx"]);
    expect(found.tabs!.files).toEqual(["src/ui/tabs.tsx"]);
  });
});

describe("uses", () => {
  it("names the nearest items, also behind a shared file", async () => {
    write("src/lib/row.tsx", 'import "../ui/icon";\n');
    const icon = component("icon");
    const button = component("button", 'import "./icon";');
    const page = component(
      "page",
      'import "~/ui/button";\nimport "../lib/row";',
      "src/routes",
    );
    const dialog = component("dialog", 'import "./button";');
    const found = await read(icon, button, page, dialog);
    expect(found.page?.uses).toEqual(["button", "icon"]);
    expect(found.dialog?.uses).toEqual(["button"]);
    expect(found.dialog?.files).toContain("src/ui/icon.tsx");
    expect(found.icon?.uses).toEqual([]);
  });

  it("handles items that import each other", async () => {
    const a = component("a", 'import "./b";');
    const b = component("b", 'import "./a";');
    const files = ["src/ui/a.tsx", "src/ui/b.tsx"];
    expect(await read(a, b)).toEqual({
      a: { files, uses: ["b"] },
      b: { files, uses: ["a"] },
    });
  });

  it("gives a file beside a story to the longest matching name", async () => {
    write("src/ui/card.parts.tsx", "");
    write("src/ui/card.small.css", "");
    const card = component("card", 'import "./card.parts";');
    const small = component("card-small");
    const page = component(
      "page",
      'import "~/ui/card.parts";\nimport "~/ui/card-small";',
      "src/routes",
    );
    const found = await read(card, small, page);
    expect(found.card?.uses).toEqual([]);
    expect(found.page?.uses).toEqual(["card", "card-small"]);
  });

  it("finds the component of a story in another folder", async () => {
    write("src/ui/tabs.tsx", "export default () => null;\n");
    write(
      "src/stories/all-tabs.stories.tsx",
      'import Tabs from "~/ui/tabs";\nexport default { component: Tabs };\n',
    );
    const tabs = item("tabs", "src/stories/all-tabs.stories.tsx");
    const card = component("card");
    // The story beside the component is the item of `card.tsx`.
    write(
      "src/stories/sizes.stories.tsx",
      'import { Card as Box } from "~/ui/card";\nexport default { component: Box };\n',
    );
    const sizes = item("sizes", "src/stories/sizes.stories.tsx");
    const page = component(
      "page",
      'import "~/ui/tabs";\nimport "~/ui/card";',
      "src/routes",
    );
    const found = await read(tabs, card, sizes, page);
    expect(found.page?.uses).toEqual(["card", "tabs"]);
    expect(found.tabs).toEqual({ files: ["src/ui/tabs.tsx"], uses: [] });
    expect(found.sizes).toEqual({ files: ["src/ui/card.tsx"], uses: ["card"] });
  });
});

describe("index files", () => {
  const setUp = () => {
    write(
      "src/ui/index.ts",
      '"use client";\nexport * from "./card";\nexport * from "./tabs";\nexport { Dialog as Modal } from "./dialog";\n',
    );
    return [component("card"), component("tabs"), component("dialog")];
  };

  it("lead only to the names that a file imports", async () => {
    const items = setUp();
    const page = component(
      "page",
      'import { Modal, type CardProps } from "~/ui";',
      "src/routes",
    );
    expect((await read(...items, page)).page).toEqual({
      files: [
        "src/routes/page.tsx",
        "src/ui/card.tsx",
        "src/ui/dialog.tsx",
        "src/ui/index.ts",
      ],
      uses: ["card", "dialog"],
    });
  });

  describe("the hash of the used names", () => {
    const INDEX = "src/lib/index.ts";
    const hashWith = async (
      text: string,
      code = 'import { Color } from "~/lib";',
    ) => {
      write(INDEX, text);
      const page = component("page", code, "src/routes");
      return (await reader.read([page])).page!.files[INDEX];
    };
    beforeEach(() => {
      write(
        "src/lib/colors.ts",
        "export const Red = 1, Blue = 2, Color = 3;\n",
      );
      write("src/lib/a/value.ts", "export const n = 1;\n");
      write("src/lib/b/value.ts", "export const n = 1;\n");
      write("src/lib/logo.svg", "<svg/>");
      write("src/ui/value.ts", "export const n = 1;\n");
      write(`${DEFAULT_PATHS.draft}/value.ts`, "export const n = 1;\n");
    });

    it.each([
      [
        "another export of the same file",
        'export { Red as Color } from "./colors";',
        'export { Blue as Color } from "./colors";',
        true,
      ],
      [
        "a file with the same name in another folder",
        'export { n as Color } from "./a/value";\nexport { n } from "./b/value";',
        'export { n as Color } from "./b/value";\nexport { n } from "./a/value";',
        true,
      ],
      [
        "another package",
        'export { Color } from "red";',
        'export { Color } from "blue";',
        true,
      ],
      [
        "another query of the same file",
        'export { default as Color } from "./logo.svg?raw";',
        'export { default as Color } from "./logo.svg?url";',
        true,
      ],
      [
        "a draft and the component with the same name",
        `export { n as Color } from "../../${DEFAULT_PATHS.draft}/value";\nexport { n as Bg } from "../ui/value";`,
        `export { n as Color } from "../ui/value";\nexport { n as Bg } from "../../${DEFAULT_PATHS.draft}/value";`,
        true,
      ],
      [
        "a name that is gone",
        'export * from "./colors";',
        'export {} from "./colors";',
        true,
      ],
      [
        "a new name that nobody uses",
        'export { Red as Color } from "./colors";',
        '// New\nexport { Blue } from "./colors";\nexport { Red as Color } from "./colors";',
        false,
      ],
      [
        "a new file that nobody uses",
        'export * from "./colors";',
        'export * from "./a/value";\nexport * from "./colors";',
        false,
      ],
      [
        "an explicit name for the same export",
        'export * from "./colors";',
        'export { Color } from "./colors";',
        false,
      ],
    ])("compares %s", async (_name, before, after, changes) => {
      const old = await hashWith(before);
      expect(old).toMatch(/^[0-9a-f]{64}$/);
      expect((await hashWith(after)) !== old).toBe(changes);
    });

    it("covers an index file behind another one", async () => {
      write(INDEX, 'export * from "./more";\n');
      write(
        "src/lib/more/index.ts",
        'export { Red as Color } from "../colors";\n',
      );
      const page = component(
        "page",
        'import { Color } from "~/lib";',
        "src/routes",
      );
      const files = async () => (await reader.read([page])).page!.files;
      const before = await files();
      write(
        "src/lib/more/index.ts",
        'export { Blue as Color } from "../colors";\n',
      );
      const after = await files();
      expect(after[INDEX]).toBe(before[INDEX]);
      expect(after["src/lib/more/index.ts"]).not.toBe(
        before["src/lib/more/index.ts"],
      );
    });

    describe("of a draft", () => {
      const DRAFT = `${DEFAULT_PATHS.draft}/card.tsx`;
      const hashDraft = () => hashWith(`export * from "../../${DRAFT}";`);
      beforeEach(() => write(DRAFT, "export const Color = 1;\n"));

      it("stays when the draft moves to the ui folder", async () => {
        const before = await hashDraft();
        renameSync(join(dir, DRAFT), join(dir, "src/ui/card.tsx"));
        expect(await hashWith('export * from "../ui/card";')).toBe(before);
      });

      it("changes when a component gets the same name later", async () => {
        const before = await hashDraft();
        // `promote` would move the draft to `card.tsx`, so this is no conflict.
        write("src/ui/card.ts", "export const Color = 2;\n");
        expect(await hashDraft()).toBe(before);
        write("src/ui/card.tsx", "export const Color = 2;\n");
        expect(await hashDraft()).not.toBe(before);
      });
    });
  });

  it.each(['import * as UI from "~/ui";', 'const ui = import("~/ui");'])(
    "lead to every file for %s",
    async (code) => {
      const items = setUp();
      const page = component("page", code, "src/routes");
      expect((await read(...items, page)).page?.uses).toEqual([
        "card",
        "dialog",
        "tabs",
      ]);
    },
  );

  it("may export from each other", async () => {
    write("src/ui/index.ts", 'export * from "./more";\n');
    write(
      "src/ui/more/index.ts",
      'export * from "..";\nexport * from "../card";\n',
    );
    const card = component("card");
    const page = component(
      "page",
      'import { Card } from "~/ui";',
      "src/routes",
    );
    expect((await read(card, page)).page?.uses).toEqual(["card"]);
  });
});

describe("the cache", () => {
  it("returns the same result while nothing changes", async () => {
    const card = component("card", 'import "../lib/a";');
    write("src/lib/a.ts", "// 1\n");
    // The first read asks Git about new files.
    await reader.read([card]);
    const before = await reader.read([card]);
    expect(await reader.read([card])).toBe(before);
  });

  it("notices an edit that keeps the size and the modification time", async () => {
    const card = component("card", 'import "../lib/a";');
    const time = new Date(1_700_000_000_000);
    write("src/lib/a.ts", "// 1\n");
    utimesSync(join(dir, "src/lib/a.ts"), time, time);
    const before = await reader.read([card]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    write("src/lib/a.ts", "// 2\n");
    utimesSync(join(dir, "src/lib/a.ts"), time, time);
    const after = await reader.read([card]);
    expect(after.card!.files["src/lib/a.ts"]).toBe(sha256("// 2\n"));
    expect(after.card!.files["src/ui/card.tsx"]).toBe(
      before.card!.files["src/ui/card.tsx"],
    );
  });

  it("notices a file that appears, moves, or goes", async () => {
    const card = component("card", 'import "../lib/a";');
    const files = async () => (await read(card)).card?.files;
    expect(await files()).toEqual(["src/ui/card.tsx"]);
    write("src/lib/a/index.ts", "");
    expect(await files()).toEqual(["src/lib/a/index.ts", "src/ui/card.tsx"]);
    write("src/lib/a.ts", "");
    expect(await files()).toEqual(["src/lib/a.ts", "src/ui/card.tsx"]);
    rmSync(join(dir, "src/lib"), { recursive: true });
    expect(await files()).toEqual(["src/ui/card.tsx"]);
  });

  it("notices a new alias", async () => {
    write("src/lib/a.ts", "");
    const card = component("card", 'import "@lib/a";');
    expect((await read(card)).card?.files).toEqual(["src/ui/card.tsx"]);
    write(
      "tsconfig.json",
      '{ "compilerOptions": { "paths": { "@lib/*": ["./src/lib/*"] } } }',
    );
    expect((await read(card)).card?.files).toEqual([
      "src/lib/a.ts",
      "src/ui/card.tsx",
    ]);
  });
});
