import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PATHS } from "../../src/core/config";
import { sha256 } from "../../src/core/transaction";
import type { ReviewItem } from "../../src/review/items";
import {
  createSourceReader,
  type SourceReader,
} from "../../src/review/sources";

/** Holds the app folder, and files outside the app. */
let parent: string;
let dir: string;
let reader: SourceReader;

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
  reader = createSourceReader({
    appDir: dir,
    config: {
      schemaVersion: 1,
      kitVersion: "0.4.1",
      framework: "vite",
      // Most tests have no theme file, so that they list only their own files.
      paths: { ...DEFAULT_PATHS, ui: "src/ui", theme: "src/theme.css" },
    },
  });
});
afterEach(() => rmSync(parent, { recursive: true, force: true }));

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

describe("the theme", () => {
  it("belongs to every item, with the files that it imports", async () => {
    write(
      "src/theme.css",
      '@import "tailwindcss";\n@import "./tokens.css";\n@plugin "./plugin.js";\n@source "./ui/card.tsx";\n',
    );
    write("src/tokens.css", ":root { --brand: #123456; }\n");
    write("src/plugin.js", "");
    write("src/design/Foundations.mdx", "# Foundations\n");
    const theme = ["src/plugin.js", "src/theme.css", "src/tokens.css"];
    expect(
      await read(
        component("card"),
        component("tabs"),
        item("foundations", "src/design/Foundations.mdx", "docs"),
      ),
    ).toEqual({
      card: { files: [...theme, "src/ui/card.tsx"], uses: [] },
      tabs: { files: [...theme, "src/ui/tabs.tsx"], uses: [] },
      foundations: {
        files: ["src/design/Foundations.mdx", ...theme],
        uses: [],
      },
    });
  });

  it("changes the result when it changes, and counts only when Git has it", async () => {
    const card = component("card");
    const hash = async () =>
      (await reader.read([card])).card!.files["src/theme.css"];
    expect(await hash()).toBeUndefined();
    write("src/theme.css", ":root { --brand: #123456; }\n");
    expect(await hash()).toBe(sha256(":root { --brand: #123456; }\n"));
    write("src/theme.css", ":root { --brand: #654321; }\n");
    expect(await hash()).toBe(sha256(":root { --brand: #654321; }\n"));
    execFileSync("git", ["init", "-q"], { cwd: dir });
    write(".gitignore", "src/theme.css\n");
    expect(await hash()).toBeUndefined();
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
