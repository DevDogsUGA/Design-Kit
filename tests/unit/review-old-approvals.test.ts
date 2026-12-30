import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runDoctor } from "../../src/cli/doctor";
import { sha256 } from "../../src/core/transaction";
import { hashSource } from "../../src/review/approval-file";
import { createReviewBook } from "../../src/review/book";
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

describe("with Sass, whose imports 0.5.0 did not follow", () => {
  /** What 0.5.0 wrote: the sheet that the card imports, and nothing behind it. */
  function approve() {
    const paths = ["src/ui/card.tsx", "src/ui/card.scss"];
    const files = {
      ...APPROVAL.files,
      ...Object.fromEntries(
        paths.map((path) => [path, hashSource(readFileSync(join(app, path)))]),
      ),
    };
    write(
      "design-approvals/ui-card.json",
      JSON.stringify({ ...APPROVAL, files }),
    );
    return files;
  }
  const withSheet = (text: string) => {
    // After the others, because the hash of a package.json has their places.
    edit("src/ui/card.tsx", "export", 'import "./card.scss";\nexport');
    write("src/ui/card.scss", text);
    return approve();
  };

  it("needs a new review for the files behind it, and for no type", async () => {
    const files = withSheet('@use "tones";\n');
    write("src/ui/_tones.scss", ".a { color: red }\n");
    const now = await readNow();
    // The card also has types, so both rules are at work here.
    expect(now.withTypes?.files).toHaveProperty(["src/ui/_tones.scss"]);
    expect(listFileChanges(files, now)).toEqual([
      { path: "src/ui/_tones.scss", kind: "new" },
    ]);
    expect(await doctor()).toEqual([
      "approvals.outdated: Card is not the version that Ada approved: src/ui/_tones.scss is new.",
    ]);
  });

  it("still counts when the Sass imports nothing", async () => {
    withSheet(".card { color: red }\n");
    expect(await doctor()).toEqual([]);
  });

  it("cannot be checked while an import leads nowhere", async () => {
    withSheet('@use "tones";\n');
    expect(await doctor()).toEqual([
      expect.stringMatching(
        /^approvals\.unreadable: The approval of Card cannot be checked\. src\/ui\/card\.scss imports "tones", and Design-Kit finds no file for it\. Write .+ in the Vite config\.$/,
      ),
    ]);
    write("src/ui/card.scss", ".card { color: blue }\n");
    expect(await doctor()).toEqual([
      "approvals.outdated: Card is not the version that Ada approved: src/ui/card.scss changed.",
    ]);
  });

  it("does not count in the studio while an import leads nowhere", async () => {
    withSheet('@use "tones";\n');
    await withStudio(async (reasons) => {
      expect(await reasons()).toEqual([
        expect.stringMatching(/^src\/ui\/card\.scss imports "tones", and /),
      ]);
      write("src/ui/_tones.scss", ".a { color: red }\n");
      expect(await reasons()).toEqual(["src/ui/_tones.scss is new"]);
    });
  });
});

describe("with an import that only runs its file", () => {
  const INDEX = "src/lib/index.ts";
  /** 0.5.0 followed the name `Edge`, so the hash of the index file stays. */
  const setUp = (verbatimModuleSyntax: boolean) => {
    edit(
      "src/ui/card.tsx",
      'import { size, type Edge as Border } from "~/lib";',
      'import { size } from "~/lib";\nimport { type Edge as Border } from "~/lib";',
    );
    edit(
      "tsconfig.json",
      '"paths"',
      `"verbatimModuleSyntax": ${verbatimModuleSyntax}, "paths"`,
    );
    const card = "src/ui/card.tsx";
    return {
      ...APPROVAL.files,
      [card]: hashSource(readFileSync(join(app, card))),
    };
  };
  const addExport = () => {
    write("src/lib/init.ts", 'export const config = "red";\n');
    const text = readFileSync(join(app, INDEX), "utf8");
    write(INDEX, `${text}export { config } from "./init";\n`);
  };

  it.each([true, false])(
    "still counts when it has every file that runs, with the setting %s",
    async (keeps) => {
      const files = setUp(keeps);
      expect(listFileChanges(files, await readNow())).toEqual([]);
    },
  );

  it("ends for a file that runs and that nobody approved", async () => {
    const files = setUp(true);
    addExport();
    expect(listFileChanges(files, await readNow())).toEqual([
      { path: "src/lib/init.ts", kind: "new" },
    ]);
  });

  it("still counts when the build leaves the import out", async () => {
    const files = setUp(false);
    addExport();
    expect(listFileChanges(files, await readNow())).toEqual([]);
  });
});

describe("with an import of a whole index file", () => {
  const INDEX = "src/lib/index.ts";

  it.each([
    'import { size } from "~/lib";\nimport "~/lib";',
    'import * as all from "~/lib";\nimport { size } from "~/lib";',
    'import { size } from "~/lib";\nexport * from "~/lib";',
  ])("still counts, and later sees the order there: %s", async (code) => {
    const card = "src/ui/card.tsx";
    edit(card, 'import { size, type Edge as Border } from "~/lib";', code);
    // The hash of 0.5.0 for the index file is the same for each of these.
    const files = {
      ...APPROVAL.files,
      [card]: hashSource(readFileSync(join(app, card))),
    };
    const now = await readNow();
    expect(now.files[INDEX]).not.toBe(APPROVAL.files[INDEX]);
    expect(listFileChanges(files, now)).toEqual([]);

    const lines = readFileSync(join(app, INDEX), "utf8").trimEnd().split("\n");
    write(INDEX, `${lines.reverse().join("\n")}\n`);
    expect(listFileChanges(now.files, await readNow())).toEqual([
      { path: INDEX, kind: "changed" },
    ]);
  });
});

describe("with an index file behind a whole index file", () => {
  /** The hash that 0.5.0 gave an index file, from its lines. */
  const hashOf = (...lines: string[]) => sha256(lines.sort().join("\n"));
  const setUp = (): Record<string, string> => {
    const card = "src/ui/card.tsx";
    edit(card, "export", 'import "~/more";\nexport');
    mkdirSync(join(app, "src/more"));
    write("src/more/index.ts", 'export { one } from "./inner";\n');
    write(
      "src/more/inner.ts",
      'export { one } from "./state";\nexport { two } from "./other";\n',
    );
    write("src/more/state.ts", "export const one = 1;\n");
    write("src/more/other.ts", "export const two = 2;\n");
    const own = ["src/more/state.ts", "src/more/other.ts", card].map(
      (path) => [path, hashSource(readFileSync(join(app, path)))] as const,
    );
    return {
      ...APPROVAL.files,
      ...Object.fromEntries(own),
      "src/more/index.ts": hashOf("one one src/more/inner.ts"),
      "src/more/inner.ts": hashOf("one one src/more/state.ts"),
    };
  };

  it("still counts when the approval has every file that runs", async () => {
    expect(listFileChanges(setUp(), await readNow())).toEqual([]);
  });

  it("ends for a file that runs and that nobody approved", async () => {
    const { "src/more/other.ts": _, ...files } = setUp();
    expect(listFileChanges(files, await readNow())).toEqual([
      { path: "src/more/other.ts", kind: "new" },
    ]);
  });
});

describe("with an entry in package.json for a build", () => {
  const imports = (entry: unknown) =>
    write("package.json", JSON.stringify({ imports: { "#tone": entry } }));
  const TONE = "./src/lib/tone.ts";
  /** 0.5.0 read only the entry of the dev server, as for one path. */
  const approve = async () => {
    edit("src/ui/card.tsx", "export", 'import "#tone";\nexport');
    write("src/lib/live.ts", "export const tone = 2;\n");
    imports(TONE);
    return (await readNow()).files;
  };

  it("ends for the file that only a build loads", async () => {
    const files = await approve();
    imports({ production: "./src/lib/live.ts", default: TONE });
    expect(listFileChanges(files, await readNow())).toEqual([
      { path: "package.json", kind: "changed" },
      { path: "src/lib/live.ts", kind: "new" },
    ]);
  });

  it.each([
    { production: TONE, default: TONE },
    { default: TONE, production: "./src/lib/live.ts" },
    { production: "./src/lib/gone.ts", default: TONE },
  ])("still counts when a build has no other file: %j", async (entry) => {
    const files = await approve();
    imports(entry);
    expect(listFileChanges(files, await readNow())).toEqual([]);
  });
});

/** Calls `check` with the reasons of the studio that name a file. */
async function withStudio(
  check: (reasons: () => Promise<string[] | undefined>) => Promise<void>,
) {
  const book = createReviewBook({
    appDir: app,
    config: { ...CONFIG, colorSchemes: ["light"] },
    readIndex: () =>
      Promise.resolve({
        entries: {
          "ui-card--default": {
            ...{ id: "ui-card--default", type: "story", title: "UI/Card" },
            ...{ name: "Default", importPath: `./${STORY}`, tags: ["agreed"] },
          },
        },
      }),
  });
  const reasons = async () =>
    (await book.readState()).items["ui-card"]?.approval?.outdated.filter(
      // The approval of this test has one variation.
      (text) => text.startsWith("src/") || text.startsWith("../"),
    );
  try {
    await check(reasons);
  } finally {
    await book.close();
  }
}

it("counts in the studio until the code changes", async () => {
  await withStudio(async (reasons) => {
    expect(await reasons()).toEqual([]);
    edit("src/lib/types.ts", '"text-rim" |', '"text-rim" | 5 |');
    expect(await reasons()).toEqual([]);
    edit("tsconfig.json", "./src/lib/tone.ts", "./src/lib/size.ts");
    expect(await reasons()).toEqual(["src/lib/tone.ts is gone"]);
  });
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
