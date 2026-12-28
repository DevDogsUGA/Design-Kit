/**
 * Compares the files that the review counts for an item with the files that the
 * installed Vite loads for it.
 */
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
  /** True when the file only exports from other files. */
  isIndex: boolean;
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
  isIndex: !/^(import|export (const|type T))\b/m.test(code),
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
    {
      value: ["more/index.ts", "more/a.ts", "more/b.ts"],
      all: ["more/b.ts"],
    },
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
            return [];
          case "nothing":
            // Vite keeps `import {}` without the setting too, unlike TypeScript.
            if (keeps) return [];
            return target.isIndex ? null : target.unused.all;
          case "value":
          case "all":
            return target.unused[takes];
        }
      })();
      expect(missing).toEqual(
        expected?.map((file) => `${folder}/${file}`).sort() ?? loaded,
      );
      // With the setting, other tools also keep `export { type T } from`.
      if (!keeps) expect(more).toEqual([]);
    },
  );
});
