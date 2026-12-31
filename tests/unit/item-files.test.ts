import { execFileSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PATHS, type DesignKitConfig } from "../../src/core/config";
import { PACKAGES_PATH } from "../../src/review/file-list";
import { createItemFiles, type ItemFiles } from "../../src/review/item-files";
import {
  EMPTY_REPORT,
  type PreviewReport,
} from "../../src/review/preview-report";
import type { ReviewItem } from "../../src/review/items";
import { createSourceReader } from "../../src/review/sources";

/** The clock of the file system counts as 100 ms behind. */
const PAST_MS = 150;

const config: DesignKitConfig = {
  schemaVersion: 1,
  kitVersion: "0.6.0",
  framework: "vite",
  paths: {
    ...DEFAULT_PATHS,
    ui: "src/ui",
    draft: "src/drafts",
    theme: "src/app.css",
  },
};

/** Holds the repository, and a package outside of it. */
let parent: string;
let root: string;
let app: string;
let files: ItemFiles;
let reader: ReturnType<typeof createSourceReader>;

const item = (id: string, file: string): ReviewItem => ({
  ...{ id, name: id, group: "Other", kind: "component", file, status: null },
  ...{ otherFiles: [], isBuilt: true, versions: [] },
  stories: [{ id: `${id}--default`, slug: "default", name: "Default" }],
});
const FORM = item("form", "src/ui/form.stories.tsx");
const TOOLTIP = item("tooltip", "src/ui/tooltip.stories.tsx");

/** A path from the folder of the app. */
const at = (path: string) => join(app, path);

function write(path: string, content: string): void {
  mkdirSync(dirname(at(path)), { recursive: true });
  writeFileSync(at(path), content);
}
const append = (path: string) =>
  write(path, `${readFileSync(at(path), "utf8")}\n`);

function component(name: string, code: string): void {
  const exported = name[0]!.toUpperCase() + name.slice(1);
  write(
    `src/ui/${name}.tsx`,
    `${code}\nexport const ${exported} = () => null;\n`,
  );
  write(
    `src/ui/${name}.stories.tsx`,
    `import { ${exported} } from "./${name}";\nexport default { component: ${exported} };\n`,
  );
}

beforeEach(async () => {
  parent = realpathSync.native(
    mkdtempSync(join(tmpdir(), "design-kit-files-")),
  );
  root = join(parent, "repository");
  app = join(root, "apps/web");
  write("../../package.json", '{ "workspaces": ["apps/*", "packages/*"] }');
  write("../../package-lock.json", "{}");
  write(
    "../../.gitignore",
    "node_modules\ndist\n*.tsbuildinfo\ngenerated\n.env.local\n.design-kit\n",
  );
  write("../../tsconfig.base.json", "{}");
  write("package.json", '{ "name": "web" }');
  write(
    "tsconfig.json",
    '{ "extends": "./config/paths.json", "compilerOptions": {} }',
  );
  write("config/paths.json", "{}");
  write("README.md", "Read me");
  write(".env.local", "VITE_NAME=1");
  write("design-kit.json", "{}");
  write(
    "vite.config.ts",
    'import { plugin } from "./config/plugin";\nexport default { plugins: [plugin()], publicDir: "static" };\n',
  );
  write("config/plugin.ts", "export const plugin = () => ({});\n");
  write("static/logo.svg", "<svg/>");
  write("public/photo.svg", "<svg/>");
  write("assets/icon.svg", "<svg/>");
  write(
    ".storybook/main.ts",
    'export default { staticDirs: ["../assets"] };\n',
  );
  write(
    ".storybook/preview.ts",
    'import "../src/app.css";\nimport "./decorators";\n',
  );
  write(".storybook/decorators.ts", "export const color = 1;\n");
  write(".storybook/manager.ts", "");
  write(".storybook/preview-head.html", "");
  write(
    "src/app.css",
    '@import "./tokens.css";\n@plugin "./brand.js";\n@font-face { font-family: Brand; src: url("./brand.woff2"); }\n',
  );
  write("src/tokens.css", ":root { --gap: 1px; }\n");
  write("src/brand.js", "export default {};\n");
  write("src/brand.woff2", "font");
  write(
    "src/ui/index.ts",
    'export { Button } from "./button";\nexport { Tooltip } from "./tooltip";\n',
  );
  component(
    "button",
    'import "./button.css";\nimport labels from "../labels.json";',
  );
  write("src/ui/button.css", ".button { color: red; }\n");
  write("src/labels.json", "{}");
  component(
    "tooltip",
    'import "./tooltip.css";\nimport { place } from "../lib/place";',
  );
  write("src/ui/tooltip.css", '@import "./layer.css";\n');
  write("src/ui/layer.css", "body { margin: 0; }\n");
  write("src/lib/place.ts", "export const place = 1;\n");
  write("src/lib/utils.ts", "export const cn = 1;\n");
  component(
    "form",
    'import { Button } from ".";\nimport { cn } from "../lib/utils";',
  );
  write("src/ui/other.tsx", "export const Other = 1;\n");
  write("src/generated/table.ts", "export const table = 1;\n");
  // Packages: a normal one, one that nobody names, and two links.
  write("node_modules/react/index.js", "1");
  write("../../node_modules/loose/index.js", "1");
  write("../../packages/tokens/package.json", '{ "name": "tokens" }');
  write("../../packages/tokens/src/index.ts", "");
  write("../../packages/tokens/dist/tokens.css", "");
  symlinkSync(
    join(root, "packages/tokens"),
    join(root, "node_modules/tokens"),
    "junction",
  );
  mkdirSync(join(parent, "outside"));
  writeFileSync(join(parent, "outside/index.js"), "1");
  symlinkSync(
    join(parent, "outside"),
    join(root, "node_modules/outside"),
    "junction",
  );
  execFileSync("git", ["init", "--quiet"], { cwd: root });

  await sleep(PAST_MS);
  files = createItemFiles({ appDir: app });
  reader = createSourceReader({ appDir: app, config });
  await files.takeSnapshot();
  files.start();
});
afterEach(() => rmSync(parent, { recursive: true, force: true }));

async function read(items = [FORM, TOOLTIP]) {
  return files.read(items, await reader.read(items), reader, config);
}

/** The file that made the form stale, or null. */
async function changed(id = FORM.id): Promise<string | null> {
  await files.look();
  return (await read()).changed(id)?.file ?? null;
}

const loads = (...paths: string[]): PreviewReport => ({
  ...EMPTY_REPORT,
  files: paths.map((path) => ({ file: at(path), stories: ["form--default"] })),
});

/** The page of the form has loaded these files, and who imports each one. */
const imports = (graph: Record<string, string[]>): PreviewReport => ({
  ...EMPTY_REPORT,
  files: Object.entries(graph).map(([path, importers]) => ({
    ...{ file: at(path), stories: ["form--default"] },
    importers: importers.map(at),
    // Each one takes the button, which is what the reader finds too.
    names: Object.fromEntries(importers.map((one) => [at(one), ["Button"]])),
  })),
});

describe("a file on the list of the item", () => {
  it.each([
    ["its story", "src/ui/form.stories.tsx"],
    ["its script", "src/ui/form.tsx"],
    ["a script that it imports", "src/lib/utils.ts"],
    ["a script behind an index file whose name it uses", "src/ui/button.tsx"],
    ["a sheet of its own", "src/ui/button.css"],
    ["a JSON file that it imports", "src/labels.json"],
    ["a sheet behind an index file", "src/ui/tooltip.css"],
    ["a sheet that this one imports", "src/ui/layer.css"],
    ["the preview of Storybook", ".storybook/preview.ts"],
    ["the HTML of the preview", ".storybook/preview-head.html"],
    ["the main file of Storybook", ".storybook/main.ts"],
    ["a script that the preview imports", ".storybook/decorators.ts"],
    ["the theme", "src/app.css"],
    ["a sheet of the theme", "src/tokens.css"],
    ["a plugin that the theme names", "src/brand.js"],
    ["a font that the theme names", "src/brand.woff2"],
    ["the manifest of the app", "package.json"],
    ["the manifest of the repository", "../../package.json"],
    ["the lockfile", "../../package-lock.json"],
    ["the config of Vite", "vite.config.ts"],
    ["a script that this config imports", "config/plugin.ts"],
    ["the config of TypeScript", "tsconfig.json"],
    ["a config that this one extends", "config/paths.json"],
    ["a config above the app", "../../tsconfig.base.json"],
    ["a file with variables that Git ignores", ".env.local"],
    ["a public file", "public/photo.svg"],
    ["a file of `publicDir`", "static/logo.svg"],
    ["a file of `staticDirs`", "assets/icon.svg"],
  ])("counts: %s", async (_, path) => {
    expect(await changed()).toBeNull();
    append(path);
    expect(await changed()).toBe(path);
  });

  it.each([
    ["an installed package", "node_modules/react/index.js"],
    ["a package that no manifest names", "../../node_modules/loose/index.js"],
    [
      "a built file of a linked package",
      "../../packages/tokens/dist/tokens.css",
    ],
    ["a linked package outside the repository", "../../../outside/index.js"],
  ])("counts: %s", async (_, path) => {
    expect(await changed()).toBeNull();
    append(path);
    expect(await changed()).toBe(dirname(path));
  });

  it("counts a new package, also when it goes again", async () => {
    write("node_modules/fresh/index.js", "1");
    expect(await changed()).toMatch(/node_modules/);
    rmSync(at("node_modules/fresh"), { recursive: true });
    expect(await changed()).toMatch(/node_modules/);
  });

  it("counts an index file of the preview by the names that it takes", async () => {
    write(".storybook/preview.ts", 'import { Tooltip } from "../src/ui";\n');
    await files.takeSnapshot();
    files.start();
    expect(await changed()).toBeNull();
    const before = readFileSync(at("src/ui/index.ts"), "utf8");
    write("src/ui/index.ts", `${before}export { Other } from "./other";\n`);
    expect(await changed()).toBeNull();
    append("src/ui/tooltip.tsx");
    expect(await changed()).toBe("src/ui/tooltip.tsx");
  });

  it("counts a file that only the preview has loaded", async () => {
    files.report(loads("src/generated/table.ts"));
    expect(await changed()).toBeNull();
    append("src/generated/table.ts");
    expect(await changed()).toBe("src/generated/table.ts");
    expect(await changed("tooltip")).toBeNull();
  });

  it("counts what the page of the item loaded for another story, unless it belongs to another item", async () => {
    const near = {
      stories: ["form--default"],
      nearStories: ["tooltip--default"],
    };
    files.report({
      ...EMPTY_REPORT,
      files: [
        { file: at("src/generated/table.ts"), ...near },
        { file: at("src/ui/form.tsx"), ...near },
        { file: at("src/ui/tooltip.tsx"), stories: ["tooltip--default"] },
      ],
    });
    append("src/ui/form.tsx");
    expect(await changed("tooltip")).toBeNull();
    append("src/generated/table.ts");
    expect(await changed("tooltip")).toBe("src/generated/table.ts");
  });

  it("counts a loaded file for every item when no page has named it", async () => {
    append("src/generated/table.ts");
    files.report({
      ...EMPTY_REPORT,
      files: [{ file: at("src/generated/table.ts"), stories: null }],
    });
    expect(await changed()).toBe("src/generated/table.ts");
    expect(await changed("tooltip")).toBe("src/generated/table.ts");
  });

  it("counts a file that joins the list late when it changed after the start", async () => {
    write("src/generated/late.ts", "1");
    files.report(loads("src/generated/late.ts"));
    expect(await changed()).toBe("src/generated/late.ts");
  });

  it("counts an edit and its undo", async () => {
    const before = readFileSync(at("src/ui/form.tsx"), "utf8");
    write("src/ui/form.tsx", "broken");
    write("src/ui/form.tsx", before);
    expect(await changed()).toBe("src/ui/form.tsx");
  });

  it("counts a file that is gone, a new public file, and a save through a rename", async () => {
    rmSync(at("public/photo.svg"));
    expect(await changed()).toBe("public/photo.svg");
    await files.takeSnapshot();
    files.start();
    write("public/new.svg", "");
    expect(await changed()).toBe("public/new.svg");
    await files.takeSnapshot();
    files.start();
    write("src/ui/form.tsx.tmp", readFileSync(at("src/ui/form.tsx"), "utf8"));
    renameSync(at("src/ui/form.tsx.tmp"), at("src/ui/form.tsx"));
    expect(await changed()).toBe("src/ui/form.tsx");
  });

  it("counts an event of the watcher", async () => {
    files.report({
      ...EMPTY_REPORT,
      events: [{ kind: "change", file: at("src/ui/form.tsx") }],
    });
    expect(await changed()).toBe("src/ui/form.tsx");
    expect(await changed("tooltip")).toBeNull();
  });

  it("counts a new import of the item, also after the index file goes back", async () => {
    expect(await changed()).toBeNull();
    const before = readFileSync(at("src/ui/index.ts"), "utf8");
    write("src/ui/index.ts", before.replace("./button", "./other"));
    expect(await changed()).toBe("src/ui/index.ts");
    write("src/ui/index.ts", before);
    expect(await changed()).toBe("src/ui/index.ts");
  });

  it("counts a file that takes over an import, also when it came and went", async () => {
    write("src/lib/utils.tsx", "export const cn = 2;\n");
    expect(await changed()).toBe("src/lib/utils.tsx");
    rmSync(at("src/lib/utils.tsx"));
    expect(await changed()).toBe("src/lib/utils.tsx");
    await files.takeSnapshot();
    files.start();
    expect(await changed()).toBeNull();
    files.report({
      ...EMPTY_REPORT,
      events: [
        { kind: "add", file: at("src/lib/utils.tsx") },
        { kind: "unlink", file: at("src/lib/utils.tsx") },
      ],
    });
    expect(await changed()).toBe("src/lib/utils.tsx");
  });

  it("counts everything again as unchanged after the next start", async () => {
    append("src/ui/form.tsx");
    append("node_modules/react/index.js");
    expect(await changed()).not.toBeNull();
    await files.takeSnapshot();
    files.start();
    expect(await changed()).toBeNull();
  });
});

describe("a file on no list", () => {
  it.each([
    ["another component", "src/ui/tooltip.tsx"],
    ["a script behind another component", "src/lib/place.ts"],
    ["a script that nothing uses", "src/ui/other.tsx"],
    ["a README", "README.md"],
    ["the settings of Design-Kit", "design-kit.json"],
    ["the manager of Storybook", ".storybook/manager.ts"],
    ["the source of a linked package", "../../packages/tokens/src/index.ts"],
  ])("does nothing: %s", async (_, path) => {
    expect(await changed()).toBeNull();
    append(path);
    expect(await changed()).toBeNull();
  });

  it.each([
    ["a new component", "src/ui/card.tsx"],
    ["a new sheet", "src/ui/card.css"],
    ["a new JSON file", "src/data.json"],
    ["a new test", "src/ui/form.test.tsx"],
    ["a new `utils.ts` of another folder", "src/cards/utils.ts"],
    ["the record of a type check", "tsconfig.tsbuildinfo"],
    [
      "the record of a type check in a package",
      "../../packages/tokens/dist/tsconfig.tsbuildinfo",
    ],
    ["a generated file that no preview loads", "src/generated/new.ts"],
    ["a cache of Vite", "node_modules/.vite/deps/react.js"],
    ["a config that Vite reads", "node_modules/.vite-temp/vite.config.mjs"],
    ["the cache of Vitest", "node_modules/.vitest-cache/_metadata.json"],
    ["a cache of a tool", "node_modules/.cache/storybook/a.json"],
    ["a cache of Vitest", "node_modules/.vitest/results.json"],
    ["the record of a package manager", "node_modules/.modules.yaml"],
    ["the saved review", ".design-kit/review.json"],
  ])("does nothing: %s", async (_, path) => {
    expect(await changed()).toBeNull();
    write(path, "1");
    files.report({
      ...EMPTY_REPORT,
      events: [{ kind: "add", file: at(path) }],
    });
    expect(await changed()).toBeNull();
  });

  it("does nothing for a new export of an index file", async () => {
    expect(await changed()).toBeNull();
    write(
      "src/ui/index.ts",
      `${readFileSync(at("src/ui/index.ts"), "utf8")}export { Other } from "./other";\n`,
    );
    expect(await changed()).toBeNull();
  });

  it("does nothing for a script behind an index file that the preview loads too", async () => {
    files.report(
      imports({
        "src/ui/index.ts": ["src/ui/form.tsx"],
        "src/ui/tooltip.tsx": ["src/ui/index.ts"],
        "src/lib/place.ts": ["src/ui/tooltip.tsx"],
      }),
    );
    append("src/ui/tooltip.tsx");
    append("src/lib/place.ts");
    expect(await changed()).toBeNull();
  });

  /** The form as it is when Storybook starts. The page also loads the tooltip. */
  async function startForm(
    code: string,
    /** Who imports the tooltip, as the builder says. */
    importers: string[] | null = ["src/ui/index.ts"],
    more: Record<string, string[]> = {},
  ): Promise<void> {
    component("form", code);
    await sleep(PAST_MS);
    await files.takeSnapshot();
    files.start();
    files.report(
      importers === null
        ? loads("src/ui/tooltip.tsx", "src/ui/index.ts")
        : imports({
            "src/ui/form.tsx": ["src/ui/form.stories.tsx"],
            "src/ui/index.ts": ["src/ui/form.tsx"],
            "src/ui/tooltip.tsx": importers,
            ...more,
          }),
    );
    expect(await changed()).toBeNull();
  }
  const INDEX = 'import { Button } from ".";';
  const DIRECT = 'import { Button } from "./button";';

  const FROM_FORM = ["src/ui/index.ts", "src/ui/form.tsx"];
  it.each<[string, string, string[] | null]>([
    ["a glob", 'const all = import.meta.glob("./t*.tsx");', FROM_FORM],
    [
      "`require.context`, and nobody knows who imports it",
      'const all = require.context("./", true);',
      null,
    ],
    [
      "a computed path",
      "const load = (name) => import(`./${name}.tsx`);",
      FROM_FORM,
    ],
    [
      "an alias whose name comes from another file",
      'import { Tooltip } from "@parts/tooltip";',
      FROM_FORM,
    ],
    [
      "a file that Git ignores, which imports it",
      'import "../generated/parts";',
      ["src/ui/index.ts", "src/generated/parts.ts"],
    ],
  ])(
    "counts a script behind an index file when the item uses %s (F3)",
    async (_, use, importers) => {
      write("src/generated/parts.ts", 'export * from "../ui/tooltip";\n');
      for (const start of [INDEX, DIRECT]) {
        await startForm(`${start}\n${use}`, importers);
        append("src/ui/tooltip.tsx");
        expect(await changed()).toBe("src/ui/tooltip.tsx");
      }
    },
  );

  it("counts it when an alias in place of a package leads to it (B3)", async () => {
    write("node_modules/widgets/package.json", '{ "name": "widgets" }');
    write("node_modules/widgets/tooltip.js", "export const Tooltip = 0;\n");
    await startForm(
      `${INDEX}\nimport { Tooltip } from "widgets/tooltip";`,
      FROM_FORM,
    );
    append("src/ui/tooltip.tsx");
    expect(await changed()).toBe("src/ui/tooltip.tsx");
  });

  it.each([
    ["`@vite-ignore`", "(path) => import(/* @vite-ignore */ path)"],
    ["a path in a variable", "() => import(where)"],
    ["a sum of texts", '(name) => import("./" + name + ".tsx")'],
    ["an open start", "(folder) => import(`${folder}/tooltip.tsx`)"],
  ])(
    "counts it when the item has an import that Vite does not follow: %s",
    async (_, load) => {
      await startForm(`${INDEX}\nconst load = ${load};`);
      append("src/ui/tooltip.tsx");
      expect(await changed()).toBe("src/ui/tooltip.tsx");
    },
  );

  it("counts it when a file that Git ignores has such an import", async () => {
    write(
      "src/generated/parts.ts",
      "export const load = (path) => import(path);\n",
    );
    await startForm(INDEX, ["src/ui/index.ts"], {
      "src/generated/parts.ts": ["src/ui/form.tsx"],
    });
    append("src/ui/tooltip.tsx");
    expect(await changed()).toBe("src/ui/tooltip.tsx");
  });

  it.each<[string, Record<string, string[]>, string | null]>([
    [
      "another script behind the index file",
      { "src/lib/place.ts": ["src/ui/tooltip.tsx"] },
      null,
    ],
    [
      "two scripts that import each other",
      {
        "src/lib/place.ts": ["src/ui/tooltip.tsx"],
        "src/ui/tooltip.tsx": ["src/ui/index.ts", "src/lib/place.ts"],
      },
      null,
    ],
    [
      "such a script and the item",
      { "src/lib/place.ts": ["src/ui/tooltip.tsx", "src/ui/form.tsx"] },
      "src/lib/place.ts",
    ],
    [
      "a module without a file of the app",
      { "src/lib/place.ts": ["src/ui/tooltip.tsx", "\0virtual:parts"] },
      "src/lib/place.ts",
    ],
    ["nobody", { "src/lib/place.ts": [] }, "src/lib/place.ts"],
  ])("follows who imports a script: %s (B3, B4)", async (_, more, expected) => {
    await startForm(INDEX, ["src/ui/index.ts"], more);
    append("src/lib/place.ts");
    expect(await changed()).toBe(expected);
  });

  it("does nothing for it when only the page of another item imports it too", async () => {
    await startForm(INDEX);
    const { files: loaded, ...rest } = imports({
      "src/ui/index.ts": ["src/ui/form.tsx"],
      "src/ui/tooltip.tsx": ["src/ui/index.ts", "src/ui/tooltip.stories.tsx"],
    });
    files.report({
      ...rest,
      files: [
        ...loaded,
        {
          ...{ file: at("src/ui/tooltip.stories.tsx"), importers: [] },
          stories: ["tooltip--default"],
        },
      ],
    });
    append("src/ui/tooltip.tsx");
    expect(await changed()).toBeNull();
  });

  it("counts it when a file for all items has a glob (F3)", async () => {
    write(
      ".storybook/decorators.ts",
      'export const all = import.meta.glob("../src/ui/*.tsx");\n',
    );
    await startForm(INDEX, ["src/ui/index.ts", ".storybook/decorators.ts"]);
    append("src/ui/tooltip.tsx");
    expect(await changed()).toBe("src/ui/tooltip.tsx");
  });

  it.each([
    ["a package that is not installed", 'import { x } from "absent/part";'],
    ["a module of Node", 'import { join } from "path";'],
    ["a file that Git ignores", 'import { table } from "../generated/table";'],
    ["a folder", 'const folder = new URL("../lib", import.meta.url);'],
    ["a type of no file", 'import type { T } from "@parts/types";'],
    ["a comment about `import.meta.glob`", "// import.meta.glob('./*')"],
    ["a glob over other files (B4)", 'import.meta.glob("../locales/*.ts");'],
    [
      "an import that only a plugin finds (B4)",
      'import Link from "next/link";',
    ],
  ])("does nothing for it when the item has %s (F3)", async (_, use) => {
    write("package.json", '{ "dependencies": { "absent": "1.0.0" } }');
    await startForm(`${INDEX}\n${use}`);
    append("src/ui/tooltip.tsx");
    expect(await changed()).toBeNull();
  });

  it("does nothing when another project links the same package file", async () => {
    linkSync(at("node_modules/react/index.js"), join(parent, "first.js"));
    await files.takeSnapshot();
    files.start();
    await sleep(20);
    linkSync(at("node_modules/react/index.js"), join(parent, "second.js"));
    expect(await changed()).toBeNull();
    append("node_modules/react/index.js");
    expect(await changed()).toBe("node_modules/react");
  });
});

describe("a look at the packages", () => {
  it("leaves the hash of the start in the list of a mark", async () => {
    const packagesOf = async () => {
      const { lists } = await (await read()).describe(FORM.id, Date.now());
      return lists.find((list) => Object.hasOwn(list, PACKAGES_PATH));
    };
    const before = await packagesOf();
    append("node_modules/react/index.js");
    await files.look();
    expect(await packagesOf()).toEqual(before);
    expect(await (await read()).isCurrent(before ?? {})).toBe(false);
  });

  it("starts after the call, and is one for all calls that wait", async () => {
    const first = files.look();
    append("node_modules/react/index.js");
    const [second, third] = [files.look(), files.look()];
    expect(third).toBe(second);
    expect(second).not.toBe(first);
    await second;
    expect((await read()).changed(FORM.id)?.file).toBe("node_modules/react");
  });
});

describe("the saved list", () => {
  const save = async () =>
    (await (await read()).describe(FORM.id, Date.now())).lists;
  const isCurrent = async (lists: Awaited<ReturnType<typeof save>>) => {
    await files.look();
    const now = await read();
    const answers = await Promise.all(lists.map((list) => now.isCurrent(list)));
    return answers.every(Boolean);
  };

  it("holds the content of each file, and one hash for the packages", async () => {
    files.report(loads("src/generated/table.ts"));
    const lists = await save();
    const paths = lists.flatMap((list) => Object.keys(list));
    expect(paths).toEqual(
      expect.arrayContaining([
        "src/ui/tooltip.css",
        "src/generated/table.ts",
        ".storybook/decorators.ts",
        "src/app.css",
        "../../package-lock.json",
        "static/logo.svg",
        "node_modules",
      ]),
    );
    expect(paths).not.toContain("node_modules/react/index.js");
    expect(await isCurrent(lists)).toBe(true);
  });

  it.each([
    "src/ui/tooltip.css",
    ".storybook/decorators.ts",
    ".storybook/preview-head.html",
    "src/tokens.css",
    "static/logo.svg",
    "package.json",
    "node_modules/react/index.js",
  ])("is another one after an edit of %s", async (path) => {
    const lists = await save();
    append(path);
    expect(await isCurrent(lists)).toBe(false);
  });

  it.each([
    ["a file with variables", ".env"],
    ["a config of PostCSS", "postcss.config.mjs"],
    ["a second config of TypeScript", "tsconfig.app.json"],
    ["a setting above the app", "../../.browserslistrc"],
    ["the HTML after the preview", ".storybook/preview-body.html"],
    ["another file of Storybook", ".storybook/theme/colors.ts"],
    ["a public file that takes the address of another one", "public/icon.svg"],
    ["a public file (B7)", "public/new.svg"],
    ["a public file in a folder of `staticDirs` (B7)", "assets/a/icon.svg"],
  ])("is another one after a new file: %s (F4)", async (_, path) => {
    const lists = await save();
    write(path, "");
    expect(await isCurrent(lists)).toBe(false);
    rmSync(at(path));
    expect(await isCurrent(lists)).toBe(true);
  });

  it.each([
    ["the manager of Storybook", ".storybook/manager.tsx"],
    ["the HTML of the manager", ".storybook/manager-head.html"],
    ["the record of Storybook", ".storybook/storybook.lock"],
    ["the record of a type check (B8)", ".storybook/tsconfig.tsbuildinfo"],
    ["a cache", ".storybook/.cache/last.json"],
    ["a story", "src/ui/new.stories.tsx"],
    ["a component", "src/ui/new.tsx"],
    ["a script", "src/lib/new.ts"],
    ["a test", "src/ui/form.test.tsx"],
    ["a sheet", "src/new.css"],
  ])("stays after a new file: %s (F4)", async (_, path) => {
    const lists = await save();
    write(path, "");
    expect(await isCurrent(lists)).toBe(true);
  });

  it("stays after an edit and its undo, a new file, and another loaded file", async () => {
    const lists = await save();
    const before = readFileSync(at("src/tokens.css"), "utf8");
    append("src/tokens.css");
    write("src/tokens.css", before);
    write("src/new.svg", "");
    append("src/ui/other.tsx");
    files.report(loads("src/generated/table.ts"));
    expect(await isCurrent(lists)).toBe(true);
  });
});
