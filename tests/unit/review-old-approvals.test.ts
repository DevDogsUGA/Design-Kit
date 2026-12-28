import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDoctor } from "../../src/cli/doctor";
import { listFileChanges } from "../../src/review/file-changes";
import { createSourceReader } from "../../src/review/sources";
import { APPROVAL, CONFIG, STORY, writeOldApp } from "./old-approval-app";

/**
 * Design-Kit 0.5.0 counted the files behind `import type`. An approval from then
 * lists them, and the hashes of an index file, of a package.json and of the
 * theme depend on them too.
 */
let root: string;
let app: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "design-kit-old-"));
  app = writeOldApp(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const write = (path: string, content: string) =>
  writeFileSync(join(app, path), content);
const edit = (path: string, from: string, to: string) => {
  const text = readFileSync(join(app, path), "utf8");
  expect(text).toContain(from);
  write(path, text.replace(from, to));
};
const readNow = async () =>
  (
    await createSourceReader({ appDir: app, config: CONFIG }).read([
      { id: "ui-card", kind: "component", file: STORY },
    ])
  )["ui-card"]!;
const changes = async () =>
  listFileChanges(APPROVAL.files, await readNow()).map(
    ({ path, kind }) => `${path} ${kind}`,
  );

it("still counts after the upgrade", async () => {
  const now = await readNow();
  // Otherwise this test shows nothing.
  expect(Object.keys(now.files)).not.toContain("src/lib/types.ts");
  for (const path of ["src/lib/index.ts", "src/theme.css"] as const)
    expect(now.files[path]).not.toBe(APPROVAL.files[path]);
  expect(await changes()).toEqual([]);
});

it.each([
  ["src/lib/deep.ts", "Deep = 1", "Deep = 2"],
  ["src/lib/types.ts", '"text-rim" |', '"text-rim" | 5 |'],
  ["../../packages/sdk/src/types.ts", "Mark = 1", "Mark = 2"],
])("counts after an edit of a type in %s", async (path, from, to) => {
  edit(path, from, to);
  expect(await changes()).toEqual([]);
});

it("ends after an edit that takes an import out of a file with types", async () => {
  // Nothing says whether the card itself used the file, through an alias.
  write("src/lib/types.ts", 'export type Edge = "text-rim";\n');
  expect(await changes()).toEqual(["src/lib/deep.ts gone"]);
});

const doctor = async () => {
  const { diagnostics } = await runDoctor({
    ...{ cwd: app, json: true, dryRun: false, yes: true },
    ...{ strict: false, allowBaseline: false, skipStorybook: true },
    approvalsOnly: true,
  });
  return diagnostics.map(({ id, message }) => `${id}: ${message}`);
};

it("gets no warning from doctor until the code changes", async () => {
  expect(await doctor()).toEqual([]);
  edit("src/lib/types.ts", '"text-rim" |', '"text-rim" | 5 |');
  expect(await doctor()).toEqual([]);
  edit("tsconfig.json", "./src/lib/tone.ts", "./src/lib/size.ts");
  expect(await doctor()).toEqual([
    "approvals.outdated: Card is not the version that Ada approved: src/lib/tone.ts is not used any more.",
  ]);
});

describe("while a file that only gives types is not built", () => {
  const SDK = "../../packages/sdk";
  beforeEach(() =>
    rmSync(join(root, "packages/sdk/dist"), { recursive: true }),
  );

  // As in 0.5.0. A package.json can choose another file that the approval has
  // for its types, and until the build nothing shows that.
  it.each([
    ["nothing else changed", "./src/index.ts"],
    ["the package gives a file that has types", "./src/types.ts"],
  ])("asks for the build when %s", async (_, entry) => {
    edit(`${SDK}/package.json`, "./src/index.ts", entry);
    expect(await changes()).toEqual([]);
    expect(await doctor()).toEqual([
      "approvals.unbuilt: The approval of Card cannot be checked. packages/sdk/dist/built.ts is missing. Build @acme/sdk, and the approval counts again.",
    ]);
  });

  it("asks for no build when the approval is from now", async () => {
    const { files } = await readNow();
    write(
      "design-approvals/ui-card.json",
      JSON.stringify({ ...APPROVAL, files }),
    );
    expect(await doctor()).toEqual([]);
  });

  it("ends after an edit of code in the package", async () => {
    write(`${SDK}/src/index.ts`, "export const Logo = 2;\n");
    expect(await changes()).toEqual([`${SDK}/src/index.ts changed`]);
  });

  it("ends when the package gives another file", async () => {
    write(`${SDK}/src/new.ts`, "export const Logo = 2;\n");
    edit(`${SDK}/package.json`, "./src/index.ts", "./src/new.ts");
    expect(await changes()).toEqual([`${SDK}/src/new.ts new`]);
  });
});

describe("a change that a build has", () => {
  const TSCONFIG = "tsconfig.json";

  it.each<[string, () => void, string[]]>([
    [
      "in a component",
      () => edit("src/ui/card.tsx", "bg-card", "bg-spare"),
      ["src/theme.css changed", "src/ui/card.tsx changed"],
    ],
    [
      "in a file that it uses",
      () => write("src/lib/size.ts", "export const size = 2;\n"),
      ["src/lib/size.ts changed"],
    ],
    [
      "in a token",
      () => edit("src/theme.css", "white", "black"),
      ["src/theme.css changed"],
    ],
    [
      "that removes a file",
      () => {
        edit("src/lib/index.ts", 'export { size } from "./size";\n', "");
        rmSync(join(app, "src/lib/size.ts"));
      },
      ["src/lib/index.ts changed", "src/lib/size.ts gone"],
    ],
    [
      // The file stays, and nothing else says that the import leads away.
      "of an alias that leads to a file that the approval has too",
      () => edit(TSCONFIG, "./src/lib/tone.ts", "./src/lib/size.ts"),
      ["src/lib/tone.ts gone"],
    ],
    [
      "of an alias that leads to a package",
      () => edit(TSCONFIG, ', "tone": ["./src/lib/tone.ts"]', ""),
      ["src/lib/tone.ts gone"],
    ],
    [
      "of a file that takes over an import",
      () => write("src/lib/size.mjs", "export const size = 2;\n"),
      [
        "src/lib/index.ts changed",
        "src/lib/size.mjs new",
        "src/lib/size.ts gone",
      ],
    ],
    [
      "of an ignored file that takes over an import",
      () => {
        edit(TSCONFIG, "./src/lib/tone.ts", "./src/lib/tone.local.ts");
        write("src/lib/tone.local.ts", "export const tone = 2;\n");
      },
      ["src/lib/tone.ts gone"],
    ],
    [
      "of an index file that gives another file",
      () => edit("src/lib/index.ts", '"./size"', '"./tone"'),
      ["src/lib/index.ts changed"],
    ],
    [
      "of a package that gives another file",
      () =>
        edit(
          "../../packages/sdk/package.json",
          "./src/index.ts",
          "./src/types.ts",
        ),
      [
        "../../packages/sdk/package.json changed",
        "../../packages/sdk/src/index.ts gone",
      ],
    ],
  ])("ends it %s", async (_, change, expected) => {
    change();
    expect(await changes()).toEqual(expected);
  });
});
