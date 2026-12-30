/**
 * Compares the files that the review counts for an item with the files that the
 * installed Vite loads for it.
 */
import { writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type AppFiles,
  filesInBuild,
  filesInReview,
  removeApps,
  writeApp,
} from "./vite-app";

afterAll(removeApps);

/** What an import takes from the file that it names. */
type Takes =
  /** Only types, each with a `type` of its own, or nothing at all. */
  | "types"
  | "nothing"
  /** The value `value`. */
  | "value"
  /** Every name. */
  | "all"
  /** Vite 8 leaves the import out with every setting. */
  | "left out";

/** `X` stands for the path of the target. Each value that it takes is in use. */
const FORMS: [name: string, code: string, takes: Takes][] = [
  [
    "import { type T }",
    'import { type T } from "X";\nexport let a: T;',
    "types",
  ],
  [
    "import { type T, value }",
    'import { type T, value } from "X";\nexport const a: T = value;',
    "value",
  ],
  ["import type", 'import type { T } from "X";\nexport let a: T;', "left out"],
  ["import {}", 'import {} from "X";\nexport const a = 1;', "nothing"],
  [
    "export { type T } from",
    'export { type T } from "X";\nexport const a = 1;',
    "left out",
  ],
  [
    "export type { T } from",
    'export type { T } from "X";\nexport const a = 1;',
    "left out",
  ],
  ["export * from", 'export * from "X";\nexport const a = 1;', "all"],
  [
    "export type * from",
    'export type * from "X";\nexport const a = 1;',
    "left out",
  ],
  // Without a type, to compare with.
  [
    "import { value }",
    'import { value } from "X";\nexport const a = value;',
    "value",
  ],
  ["import *", 'import * as x from "X";\nexport const a = x;', "all"],
  ['import "x"', 'import "X";\nexport const a = 1;', "all"],
];

const LIB: AppFiles = {
  "effect.ts": 'globalThis.name = "effect";\n',
  "behind.ts": 'globalThis.name = "behind";\n',
  "value.ts": 'import "./effect";\nexport const value = 1;\n',
  "types.ts": 'import "./behind";\nexport type T = number;\n',
  "init.ts": 'import "./deep";\nexport const config = { color: "red" };\n',
  "deep.ts": 'globalThis.name = "deep";\n',
};
const MORE: AppFiles = {
  "more/index.ts":
    'export { more } from "./a";\nexport { other } from "./b";\n',
  "more/a.ts": "export const more = 1;\n",
  "more/b.ts": "export const other = 1;\n",
};

interface TargetApp {
  name: string;
  /** Each one has `T` and `value`. */
  files: AppFiles;
  /**
   * An index file leads an import only to the files of the names that it takes.
   * Otherwise each new component would open every item that uses the index file.
   * These are the files that a build loads, and that only other names need.
   */
  unused: { value: string[]; all: string[] };
}

const index = (
  name: string,
  unused: Partial<TargetApp["unused"]>,
  code: string,
  more: AppFiles = {},
): TargetApp => ({
  name,
  files: { ...LIB, ...more, "index.ts": code },
  unused: { value: [], all: [], ...unused },
});

const TARGETS = [
  index(
    "a file",
    {},
    'import "./effect";\nexport const value = 1;\nexport type T = number;\n',
  ),
  index(
    "a file that takes one name from an index file",
    { value: ["more/b.ts"], all: ["more/b.ts"] },
    'import { more } from "./more";\nexport const value = more;\nexport type T = number;\n',
    MORE,
  ),
  index(
    "an index file",
    { value: ["init.ts", "deep.ts"] },
    'export type { T } from "./types";\nexport { value } from "./value";\nexport { config } from "./init";\n',
  ),
  index(
    "an index file with export *",
    { value: ["init.ts", "deep.ts"] },
    'export type * from "./types";\nexport * from "./value";\nexport * from "./init";\n',
  ),
  index(
    "an index file with an inline type",
    { value: ["init.ts", "deep.ts"] },
    'export { type T } from "./types";\nexport { value } from "./value";\nexport { config } from "./init";\n',
  ),
  index(
    "an index file that also runs a file",
    {},
    'import "./init";\nexport type { T } from "./types";\nexport { value } from "./value";\n',
  ),
  index(
    "an index file behind an index file",
    { value: ["more/index.ts", "more/a.ts", "more/b.ts"] },
    'export type { T } from "./types";\nexport { value } from "./value";\nexport { more } from "./more";\n',
    MORE,
  ),
  index(
    "an index file that gets the type from an index file",
    {},
    'export { type T } from "./more";\nexport { value } from "./value";\n',
    {
      "more/index.ts":
        'export type { T } from "../types";\nexport { config } from "../init";\n',
    },
  ),
];

const itemOf = (form: number, target: number) =>
  `src/ui/form-${form}-${target}.ts`;

/** Every form with every target, in one app. */
async function compare(compilerOptions: object) {
  const files: AppFiles = {
    "package.json": "{}",
    "tsconfig.json": JSON.stringify({ compilerOptions }),
  };
  const items: string[] = [];
  for (const [place, target] of TARGETS.entries()) {
    for (const [path, text] of Object.entries(target.files))
      files[`src/lib-${place}/${path}`] = text;
    for (const [form, [, code]] of FORMS.entries()) {
      const item = itemOf(form, place);
      items.push(item);
      files[item] = `${code.replace("X", `../lib-${place}`)}\n`;
    }
  }
  const dir = writeApp(files);
  return {
    loaded: await filesInBuild(dir, items),
    counted: await filesInReview(dir, items),
  };
}

describe.each([
  { name: "with verbatimModuleSyntax", keeps: true },
  { name: "without verbatimModuleSyntax", keeps: false },
])("$name, the files of an item", ({ keeps }) => {
  let answers: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    answers = await compare(keeps ? { verbatimModuleSyntax: true } : {});
  });

  it("come from a build that has the setting", () => {
    const form = FORMS.findIndex(([, , takes]) => takes === "types");
    const place = TARGETS.findIndex(({ name }) => name === "an index file");
    const loaded = answers.loaded[itemOf(form, place)];
    expect(loaded?.includes(`src/lib-${place}/init.ts`)).toBe(keeps);
  });

  const cases = TARGETS.flatMap((target, place) =>
    FORMS.map(([name, , takes], form) => ({
      ...{ form: name, name: target.name, target, takes },
      ...{ item: itemOf(form, place), folder: `src/lib-${place}` },
    })),
  );

  it.each(cases)(
    "are what the build loads for $form of $name",
    ({ target, takes, item, folder }) => {
      const loaded = answers.loaded[item]!;
      const counted = answers.counted[item]!;
      const missing = loaded.filter((file) => !counted.includes(file));
      const more = counted.filter((file) => !loaded.includes(file));
      const expected = (() => {
        switch (takes) {
          case "left out":
            return [];
          case "types":
          case "nothing":
            return [];
          case "value":
          case "all":
            return target.unused[takes];
        }
      })();
      expect(missing).toEqual(
        expected.map((file) => `${folder}/${file}`).sort(),
      );
      // With the setting, other tools also keep `export { type T } from`.
      if (!keeps) expect(more).toEqual([]);
    },
  );
});

describe("a file that a script imports by its address, its text or as a worker", () => {
  const css: AppFiles = {
    "src/ui/a.css": '@import "./b.css";\n.a { color: red }\n',
    "src/ui/b.css": '.b { content: "one" }\n',
  };
  const scss: AppFiles = {
    "src/ui/a.scss": '@use "./b";\n.a { color: red }\n',
    "src/ui/b.scss": '.b { content: "one" }\n',
  };
  const worker: AppFiles = {
    "src/ui/w.ts": 'import { far } from "./far";\nself.postMessage(far);\n',
    "src/ui/far.ts": 'export const far = "one";\n',
  };
  const used = (from: string) => `import x from "${from}"; console.log(x);\n`;
  const address = 'new URL("./w.ts", import.meta.url)';

  it.each<[code: string, files: AppFiles, behind: string, isBuilt: boolean]>([
    [used("./a.css?url"), css, "b.css", true],
    [used("./a.css?inline"), css, "b.css", true],
    [used("./a.css?raw"), css, "b.css", false],
    [used("./a.scss?url"), scss, "b.scss", true],
    [used("./w.ts?url"), worker, "far.ts", false],
    [used("./w.ts?raw"), worker, "far.ts", false],
    [used("./w.ts?worker"), worker, "far.ts", true],
    [used("./w.ts?worker&url"), worker, "far.ts", true],
    [`console.log(${address}.href);\n`, worker, "far.ts", false],
    [`new Worker(${address});\n`, worker, "far.ts", true],
    [`new Worker(${address}, { type: "module" });\n`, worker, "far.ts", true],
    [`new SharedWorker(${address});\n`, worker, "far.ts", true],
    [`new window.Worker(${address});\n`, worker, "far.ts", false],
  ])("%s", async (code, files, behind, isBuilt) => {
    const item = "src/ui/item.ts";
    const all: AppFiles = { "package.json": "{}", [item]: code, ...files };
    /** The code and the files that a build writes. */
    const outputOf = async (dir: string) => {
      const result = await build({
        ...{ root: dir, configFile: false, logLevel: "silent" },
        build: {
          ...{ write: false, minify: false, assetsInlineLimit: 0 },
          rolldownOptions: { input: `${dir}/${item}` },
        },
      });
      if (!Array.isArray(result) && !("output" in result))
        throw new Error("The build watches its files");
      return [result]
        .flat()
        .flatMap(({ output }) => output)
        .map((one) =>
          one.type === "chunk" ? one.code : Buffer.from(one.source).toString(),
        );
    };
    const path = `src/ui/${behind}`;
    const dir = writeApp(all);
    const before = await outputOf(dir);
    const counted = await filesInReview(dir, [item]);
    // The output has comments with the path of the app, so this is the same app.
    writeFileSync(`${dir}/${path}`, all[path]!.replace("one", "two"));
    const after = await outputOf(dir);
    expect(isDeepStrictEqual(before, after)).toBe(!isBuilt);
    expect(counted[item]?.includes(path)).toBe(isBuilt);
  });
});
