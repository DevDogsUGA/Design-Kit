import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_PATHS, DesignKitConfigError } from "../../src/core/config";
import {
  compareItems,
  readReviewHashes,
  type ReviewHash,
  type ReviewHashes,
} from "../../src/gate/hashes";
import { hashSource } from "../../src/review/approval-file";

type Files = Record<string, string>;

/** How a checkout differs from the default branch. */
interface Edit {
  /** Null removes a file. */
  files?: Record<string, string | null>;
  /** On the disk, and not in Git. */
  untracked?: Files;
  /** As Git writes them with `core.symlinks=false`: a file with the path. */
  links?: Files;
  /** Links on the disk. */
  realLinks?: Files;
  submodules?: string[];
}

/** Windows has no names with a line break or a backslash. */
const onUnix = it.skipIf(process.platform === "win32");

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

const WEB = {
  name: "web",
  dependencies: {
    "@acme/sdk": "workspace:*",
    react: "^19.0.0",
    tones: "catalog:",
    fades: "^1.0.0",
  },
};
const SDK = {
  name: "@acme/sdk",
  exports: { ".": "./dist/index.js", "./theme.css": "./dist/theme.css" },
  dependencies: { "@acme/shared": "workspace:*" },
};
const WORKSPACE = `packages:
  - "apps/*"
  - "packages/*"
catalog:
  tones: ^1.0.0
  other: ^1.0.0
`;
const THEME =
  "@theme { --color-brand: red; --color-card: white; --color-edge: blue; }\n";
const CARD =
  'import { memo } from "react";\nimport { tone } from "tones";\nexport const Card = memo(() => `bg-card ${tone}`);\n';
const BADGE =
  'import { Logo } from "@acme/sdk";\nexport const Badge = () => Logo;\n';
const PLAIN =
  'import { size } from "~/lib/size";\nexport const Plain = () => size;\n';
const story = (name: string, file: string) =>
  `import { ${name} } from "./${file}";\nexport default { component: ${name} };\n`;

const MAIN: Files = {
  ".gitignore": "dist\nnode_modules\n",
  "package.json": json({ name: "acme", private: true }),
  "pnpm-workspace.yaml": WORKSPACE,
  "apps/web/package.json": json(WEB),
  "apps/web/tsconfig.json": json({
    compilerOptions: { paths: { "~/*": ["./src/*"] } },
  }),
  "apps/web/design-kit.json": json({
    schemaVersion: 1,
    kitVersion: "0.5.0",
    framework: "vite",
    paths: { ...DEFAULT_PATHS, ui: "src/ui", theme: "src/theme.css" },
  }),
  "apps/web/src/theme.css": THEME,
  "apps/web/src/lib/size.ts": 'export const size = "p-1";\n',
  "apps/web/src/ui/card.tsx": CARD,
  "apps/web/src/ui/card.stories.tsx": story("Card", "card"),
  "apps/web/src/ui/badge.tsx": BADGE,
  "apps/web/src/ui/badge.stories.tsx": story("Badge", "badge"),
  "apps/web/src/ui/plain.tsx": PLAIN,
  "apps/web/src/ui/plain.stories.tsx": story("Plain", "plain"),
  "packages/sdk/package.json": json(SDK),
  "packages/sdk/README.md": "# SDK\n",
  "packages/sdk/src/index.ts":
    'import { mark } from "@acme/shared";\nexport const Logo = () => `text-edge ${mark}`;\n',
  "packages/sdk/src/unused.ts": "export const unused = 1;\n",
  "packages/shared/package.json": json({
    name: "@acme/shared",
    exports: "./src/index.ts",
  }),
  "packages/shared/src/index.ts": 'export const mark = "m-1";\n',
};

/** An install in the default branch. React is not there on purpose. */
const INSTALL: Edit = {
  untracked: {
    "apps/web/node_modules/tones/package.json": json({ name: "tones" }),
    "apps/web/node_modules/tones/index.js":
      'export const tone = "var(--color-brand)";\n',
    "apps/web/node_modules/@types/shapes/package.json": json({
      name: "@types/shapes",
    }),
  },
  realLinks: {
    "apps/web/node_modules/@acme/sdk": "../../../../packages/sdk",
    "packages/sdk/node_modules/@acme/shared": "../../../shared",
  },
};

let folder: string;
let trusted: string;
let base: ReviewHashes;

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "design-kit-gate-"));
  trusted = checkout(INSTALL);
  base = await read(checkout());
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
    ...(input !== undefined && { input }),
  }).trim();
}

function write(root: string, path: string, content: string) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** A new checkout of the default branch with an edit. */
function checkout({
  files = {},
  untracked = {},
  links = {},
  realLinks = {},
  submodules = [],
}: Edit = {}): string {
  const root = mkdtempSync(join(folder, "repo-"));
  git(root, ["init", "-q"]);
  for (const [path, content] of Object.entries({ ...MAIN, ...files }))
    if (content !== null) write(root, path, content);
  git(root, ["add", "--all", "--force"]);
  for (const [path, target] of Object.entries(links)) {
    write(root, path, target);
    const id = git(root, ["hash-object", "-w", "--stdin"], target);
    git(root, ["update-index", "--add", "--cacheinfo", `120000,${id},${path}`]);
  }
  for (const path of submodules) {
    mkdirSync(join(root, path), { recursive: true });
    const id = "1".repeat(40);
    git(root, ["update-index", "--add", "--cacheinfo", `160000,${id},${path}`]);
  }
  for (const [path, content] of Object.entries(untracked))
    write(root, path, content);
  for (const [path, target] of Object.entries(realLinks)) {
    rmSync(join(root, path), { recursive: true, force: true });
    mkdirSync(dirname(join(root, path)), { recursive: true });
    symlinkSync(target, join(root, path));
  }
  return root;
}

const read = (root: string, installed = trusted) =>
  readReviewHashes({ root, app: "apps/web", installed });

/** The items of a pull request, and those that are not the same as before. */
async function review(edit: Edit, installed = trusted) {
  const items = await read(checkout(edit), installed);
  const changes = Object.fromEntries(
    Object.entries(compareItems(base, items))
      .filter(([, change]) => change !== "unchanged")
      .map(([path, change]) => [
        path.replace("apps/web/src/", "").replace(".stories.tsx", ""),
        change,
      ]),
  );
  const item = (name: string): ReviewHash => {
    const found = items[`apps/web/src/ui/${name}.stories.tsx`];
    if (!found) throw new Error(`No item ${name}`);
    return found;
  };
  return { items, changes, item };
}

const reasonsOf = (item: ReviewHash) =>
  item.kind === "unknown" ? item.reasons : [];
const standInsOf = (item: ReviewHash) =>
  item.kind === "known" ? item.standIns : null;

describe("the review hash", () => {
  it("covers the files of an item by their paths from the root", () => {
    const item = base["apps/web/src/ui/plain.stories.tsx"];
    if (item?.kind !== "known") throw new Error("The item is unknown");
    // It names nothing of the theme, so the theme is not here.
    expect(item.files).toEqual(
      Object.fromEntries(
        [
          "apps/web/src/lib/size.ts",
          "apps/web/src/ui/plain.stories.tsx",
          "apps/web/src/ui/plain.tsx",
        ].map((path) => [path, hashSource(Buffer.from(MAIN[path]!))]),
      ),
    );
    const lines = Object.entries(item.files).map((entry) => entry.join(" "));
    const text = ["design-kit-review-hash 1", ...lines.sort()].join("\n");
    expect(item.hash).toBe(createHash("sha256").update(text).digest("hex"));
  });

  it("is the same in another folder, and with every item known", async () => {
    expect((await review({})).items).toEqual(base);
    expect(Object.values(base).map(({ kind }) => kind)).toEqual([
      "known",
      "known",
      "known",
    ]);
  });

  it("changes only for the items that use a file", async () => {
    const edits: [path: string, content: string, changes: string[]][] = [
      ["apps/web/src/ui/card.tsx", `${CARD}// New\n`, ["ui/card"]],
      ["apps/web/src/lib/size.ts", "export const size = 2;\n", ["ui/plain"]],
      ["apps/web/src/theme.css", THEME.replace("white", "gray"), ["ui/card"]],
      // The package `tones` reads this token.
      ["apps/web/src/theme.css", THEME.replace("red", "pink"), ["ui/card"]],
    ];
    for (const [path, content, expected] of edits) {
      const { changes } = await review({ files: { [path]: content } });
      expect(Object.keys(changes)).toEqual(expected);
      expect(new Set(Object.values(changes))).toEqual(new Set(["changed"]));
    }
  });
});

describe("an import", () => {
  it("leads to the index file of a folder, with settings from another file", async () => {
    const { item } = await review({
      files: {
        "apps/web/tsconfig.json": json({ extends: "./base.json" }),
        "apps/web/base.json": json({
          compilerOptions: { paths: { "~/*": ["./src/*"] } },
        }),
        "apps/web/src/ui/plain.tsx":
          'import { a } from "~/parts";\nexport const Plain = () => a;\n',
        "apps/web/src/parts/index.ts": "export const a = 1;\n",
      },
    });
    expect(standInsOf(item("plain"))).toEqual([]);
    expect(Object.keys(item("plain").files ?? {})).toEqual([
      "apps/web/src/parts/index.ts",
      "apps/web/src/ui/plain.stories.tsx",
      "apps/web/src/ui/plain.tsx",
    ]);
  });
});

describe("the items", () => {
  it("are the stories of the app and the MDX files in its source", async () => {
    const { changes } = await review({
      files: {
        "apps/web/src/design/Colors.mdx": "# Colors\n",
        "apps/web/other/menu.stories.jsx": "export default {};\n",
        "apps/web/README.mdx": "# Web\n",
        "packages/sdk/src/logo.stories.tsx": "export default {};\n",
        "apps/web/src/ui/plain.stories.tsx": null,
      },
      untracked: { "apps/web/src/ui/new.stories.tsx": "export default {};\n" },
    });
    expect(changes).toEqual({
      "apps/web/other/menu.stories.jsx": "added",
      "design/Colors.mdx": "added",
      "ui/plain": "removed",
      // Every file of the package counts, so its new story does too.
      "ui/badge": "changed",
    });
  });
});

describe("packages", () => {
  it("come from the default branch and never from the pull request", async () => {
    const { items } = await review({
      untracked: {
        "apps/web/node_modules/tones/package.json": json({ name: "tones" }),
        "apps/web/node_modules/tones/index.js": "export const tone = 'new';\n",
        "apps/web/node_modules/@acme/sdk/package.json": json(SDK),
        "node_modules/tones/package.json": json({ name: "tones" }),
      },
    });
    expect(items).toEqual(base);
  });

  it("make an item unknown when the commit has its own copy", async () => {
    const { item, changes } = await review({
      files: { "apps/web/src/node_modules/tones/index.js": "" },
    });
    expect(item("card")).toEqual({
      kind: "unknown",
      reasons: [
        "The commit has its own copy of tones in node_modules, and apps/web/src/ui/card.tsx imports it",
      ],
      files: null,
    });
    expect(changes).toEqual({ "ui/card": "unknown" });
  });

  it("make an item unknown when the default branch lacks them", async () => {
    const { item, changes } = await review({
      files: { "apps/web/src/ui/plain.tsx": `import "fades";\n${PLAIN}` },
    });
    expect(reasonsOf(item("plain"))).toEqual([
      "fades is not installed on the default branch",
    ]);
    expect(changes).toEqual({ "ui/plain": "unknown" });
  });

  it("count for nothing when they only have types", async () => {
    const plain = `import type { Fade } from "fades";\nimport { type Shape } from "shapes";\n${PLAIN}`;
    const { item } = await review({
      files: { "apps/web/src/ui/plain.tsx": plain },
    });
    expect(item("plain").kind).toBe("known");
  });

  it("make an item unknown when the commit asks for another range", async () => {
    const tones = (range: string) =>
      json({ ...WEB, dependencies: { ...WEB.dependencies, tones: range } });
    const { item, changes } = await review({
      files: { "apps/web/package.json": tones("^2.0.0") },
    });
    expect(reasonsOf(item("card"))).toEqual([
      "The pull request asks for tones ^2.0.0, and the default branch asks for tones catalog:",
    ]);
    expect(item("plain").kind).toBe("known");
    // Its files are the same. The reason names the package for the reviewer.
    expect(changes).toEqual({});

    const both = await review({
      files: {
        "apps/web/package.json": tones("^2.0.0"),
        "apps/web/src/ui/card.tsx": `${CARD}// New\n`,
      },
    });
    expect(both.changes).toEqual({ "ui/card": "unknown" });
  });

  it("make an item unknown when a shared setting changes the range", async () => {
    const reasonFor = async (files: Files) =>
      reasonsOf((await review({ files })).item("card"));
    expect(
      await reasonFor({
        "pnpm-workspace.yaml": WORKSPACE.replace("tones: ^1", "tones: ^2"),
      }),
    ).toEqual([
      "pnpm-workspace.yaml can set another version of tones than on the default branch",
    ]);
    expect(
      await reasonFor({
        "package.json": json({
          name: "acme",
          pnpm: { overrides: { tones: "2.0.0" } },
        }),
      }),
    ).toEqual([
      "package.json can set another version of tones than on the default branch",
    ]);
    expect(
      await reasonFor({
        "pnpm-workspace.yaml": WORKSPACE.replace("other: ^1", "other: ^2"),
        "package.json": json({ name: "acme", scripts: { build: "x" } }),
      }),
    ).toEqual([]);
  });

  it("make an item unknown when a package of the repository is gone", async () => {
    const { item } = await review({
      files: Object.fromEntries(
        Object.keys(MAIN)
          .filter((path) => path.startsWith("packages/sdk/"))
          .map((path) => [path, null]),
      ),
    });
    expect(item("badge")).toMatchObject({ kind: "unknown", files: null });
    expect(reasonsOf(item("badge"))[0]).toContain(
      "packages/sdk has @acme/sdk on the default branch, and not in the pull request",
    );
  });
});

describe("a package that a build writes", () => {
  it("counts with every file that Git has of it", async () => {
    const item = base["apps/web/src/ui/badge.stories.tsx"]!;
    expect(standInsOf(item)).toEqual(["@acme/sdk"]);
    expect(Object.keys(item.files ?? {})).toEqual(
      expect.arrayContaining([
        "packages/sdk/README.md",
        "packages/sdk/package.json",
        "packages/sdk/src/index.ts",
        "packages/sdk/src/unused.ts",
        "packages/shared/src/index.ts",
      ]),
    );
    expect(standInsOf(base["apps/web/src/ui/card.stories.tsx"]!)).toEqual([]);
  });

  it("gives the same hash with and without the built files", async () => {
    const { items } = await review({
      untracked: {
        "packages/sdk/dist/index.js": "export const Logo = 'built';\n",
        "packages/sdk/dist/theme.css": ":root { --color-edge: green; }\n",
      },
    });
    expect(items).toEqual(base);
  });

  it("changes with its files, its packages and the tokens it names", async () => {
    const edits: Files[] = [
      { "packages/sdk/src/unused.ts": "export const unused = 2;\n" },
      { "packages/sdk/README.md": "# New\n" },
      { "packages/sdk/src/added.ts": "" },
      { "packages/shared/src/index.ts": 'export const mark = "m-2";\n' },
      { "apps/web/src/theme.css": THEME.replace("blue", "navy") },
    ];
    for (const files of edits)
      expect((await review({ files })).changes).toEqual({
        "ui/badge": "changed",
      });
  });

  it("counts for the theme with every token that it names", async () => {
    const theme = `@import "@acme/sdk/theme.css";\n${THEME}`;
    const files = {
      "apps/web/src/theme.css": theme,
      "packages/sdk/src/theme.css": ":root { --page: var(--color-edge); }\n",
    };
    const before = await read(checkout({ files }));
    const after = await read(
      checkout({
        files: {
          ...files,
          "apps/web/src/theme.css": theme.replace("blue", "navy"),
        },
      }),
    );
    expect(Object.values(compareItems(before, after))).toEqual([
      "changed",
      "changed",
      "changed",
    ]);
    expect(standInsOf(before["apps/web/src/ui/plain.stories.tsx"]!)).toEqual([
      "@acme/sdk",
    ]);
  });

  it("does not follow the settings of a linter or a test", async () => {
    const files = {
      "packages/sdk/eslint.config.js": 'import "lint-rules";\n',
      "packages/sdk/src/index.test.ts": 'import "test-tools";\n',
    };
    const { item, changes } = await review({ files });
    expect(item("badge").kind).toBe("known");
    expect(Object.keys(item("badge").files ?? {})).toEqual(
      expect.arrayContaining(Object.keys(files)),
    );
    expect(changes).toEqual({ "ui/badge": "changed" });
    // The settings of a build can decide what is in the built file.
    const build = await review({
      files: { "packages/sdk/tsdown.config.ts": 'import "build-tools";\n' },
    });
    expect(reasonsOf(build.item("badge"))).toEqual([
      "build-tools is not installed on the default branch",
    ]);
  });

  it("follows the package.json of the pull request", async () => {
    const { item, changes } = await review({
      files: {
        "packages/sdk/package.json": json({
          ...SDK,
          exports: { ".": "./src/index.ts" },
        }),
      },
    });
    expect(changes).toEqual({ "ui/badge": "changed" });
    expect(standInsOf(item("badge"))).toEqual([]);
  });

  it("is the app itself for a file that the app lacks", async () => {
    const files = {
      "apps/web/src/ui/plain.tsx": `import "~/made/icons";\n${PLAIN}`,
      "apps/web/design-approvals/ui/plain.json": "{}\n",
    };
    const { item } = await review({ files });
    expect(standInsOf(item("plain"))).toContain("web");
    const paths = Object.keys(item("plain").files ?? {});
    expect(paths).toContain("apps/web/src/ui/card.tsx");
    expect(paths.filter((path) => path.includes("design-approvals"))).toEqual(
      [],
    );
  });

  it("is not needed for the class table that Design-Kit writes", async () => {
    const { item } = await review({
      files: {
        "apps/web/src/ui/plain.tsx": `import "~/lib/cn-tables";\n${PLAIN}`,
      },
    });
    expect(standInsOf(item("plain"))).toEqual([]);
  });
});

describe("the files of .storybook", () => {
  const files = {
    "apps/web/.storybook/preview.ts":
      'import "../src/theme.css";\nimport { frame } from "../src/frame";\nexport default { decorators: [frame] };\n',
    "apps/web/.storybook/preview-head.html": "<style></style>\n",
    "apps/web/.storybook/logo.svg": "<svg />\n",
    "apps/web/.storybook/storybook.lock": "{}\n",
    "apps/web/src/frame.ts": "export const frame = 1;\n",
  };
  const changesOf = async (edit: Files) =>
    new Set(
      Object.values(
        compareItems(
          await read(checkout({ files })),
          await read(checkout({ files: { ...files, ...edit } })),
        ),
      ),
    );

  it("count for every item, with what they import", async () => {
    for (const path of Object.keys(files))
      expect([path, await changesOf({ [path]: "// New\n" })]).toEqual([
        path,
        new Set([path.endsWith(".lock") ? "unchanged" : "changed"]),
      ]);
  });

  it("make every item unknown when one is a link", async () => {
    const { items } = await review({
      links: { "apps/web/.storybook/preview.ts": "../src/frame.ts" },
    });
    for (const item of Object.values(items))
      expect(item).toEqual({
        kind: "unknown",
        reasons: ["apps/web/.storybook/preview.ts is a link"],
        files: null,
      });
  });
});

describe("the files of the commit", () => {
  it("count when .gitignore names them", async () => {
    const ignore = { ".gitignore": "dist\nnode_modules\nsize.ts\n*.tsx\n" };
    expect((await review({ files: ignore })).items).toEqual(base);
    const { changes } = await review({
      files: {
        ...ignore,
        "apps/web/src/lib/size.ts": "export const size = 2;\n",
      },
    });
    expect(changes).toEqual({ "ui/plain": "changed" });
  });

  it("are only those in the index of Git", async () => {
    const { item } = await review({
      files: { "apps/web/src/lib/size.ts": null },
      untracked: {
        "apps/web/src/lib/size.ts": MAIN["apps/web/src/lib/size.ts"]!,
      },
    });
    expect(standInsOf(item("plain"))).toContain("web");
  });

  it("make an item unknown when an import leads to a link", async () => {
    const size = "apps/web/src/lib/size.ts";
    const edits: [edit: Edit, reason: string][] = [
      [{ links: { [size]: "../../../../README.md" } }, `${size} is a link`],
      [{ realLinks: { [size]: "../theme.css" } }, `${size} is a link`],
      [
        { files: { [size]: null }, links: { "apps/web/src/lib": "ui" } },
        "apps/web/src/lib is a link",
      ],
      [
        { files: { [size]: null }, submodules: ["apps/web/src/lib"] },
        "apps/web/src/lib is a submodule",
      ],
    ];
    for (const [edit, reason] of edits) {
      const { item, changes } = await review(edit);
      expect(item("plain")).toEqual({
        kind: "unknown",
        reasons: [`${reason}, and apps/web/src/ui/plain.tsx imports it`],
        files: null,
      });
      expect(changes).toEqual({ "ui/plain": "unknown" });
    }
  });

  it("make an item unknown when its story is a link", async () => {
    const { item } = await review({
      links: { "apps/web/src/ui/plain.stories.tsx": "card.stories.tsx" },
    });
    expect(item("plain")).toEqual({
      kind: "unknown",
      reasons: ["apps/web/src/ui/plain.stories.tsx is a link"],
      files: null,
    });
  });

  it("make an item unknown when the package.json of a package is a link", async () => {
    const { item } = await review({
      links: { "packages/sdk/package.json": "../shared/package.json" },
    });
    expect(item("badge")).toEqual({
      kind: "unknown",
      reasons: [
        "packages/sdk/package.json is a link, and apps/web/src/ui/badge.tsx imports it",
      ],
      files: null,
    });
  });

  it("never take settings from a package.json that is a link", async () => {
    write(folder, "outside.json", json({ imports: { "#x": "./src/x.ts" } }));
    const { item } = await review({
      files: {
        "apps/web/src/ui/plain.tsx":
          'import "../../../../packages/shared/src/index";\n',
        "packages/shared/src/index.ts": 'import "#x";\n',
        "packages/shared/src/x.ts": "",
      },
      realLinks: { "packages/shared/package.json": "../../../outside.json" },
    });
    expect(item("plain")).toMatchObject({ kind: "unknown", files: null });
    expect(reasonsOf(item("plain"))).toContain(
      "packages/shared/package.json is a link that leads out of the repository",
    );
  });

  it("make an item unknown when a built package has a link out of it", async () => {
    const { item } = await review({
      links: { "packages/sdk/src/secret.ts": "../../../../secret.ts" },
    });
    expect(item("badge")).toEqual({
      kind: "unknown",
      reasons: [
        "packages/sdk/src/secret.ts is a link that leads out of the repository",
      ],
      files: null,
    });
  });

  it("never include a file outside the repository", async () => {
    write(folder, "outside.ts", "export {};\n");
    const { item } = await review({
      files: {
        "apps/web/src/ui/plain.tsx": 'import "../../../../../outside";\n',
        "packages/sdk/package.json": json({
          ...SDK,
          exports: { ".": "./../../../outside.ts" },
        }),
      },
    });
    for (const name of ["plain", "badge"]) {
      expect(item(name)).toMatchObject({ kind: "unknown", files: null });
      expect(reasonsOf(item(name))[0]).toMatch(/outside the repository/);
    }
  });

  onUnix("make an item unknown when a name has a line break", async () => {
    const path = "apps/web/src/ui/a\nb.stories.tsx";
    const { items } = await review({
      files: { [path]: "export default {};\n" },
    });
    expect(items[path]).toEqual({
      kind: "unknown",
      reasons: [`${JSON.stringify(path)} has a line break in its name`],
      files: null,
    });
  });
});

describe("a checkout that nobody can read", () => {
  it("throws without the index of Git", async () => {
    const root = checkout();
    rmSync(join(root, ".git"), { recursive: true });
    await expect(read(root)).rejects.toThrow("not the top folder of a Git");
  });

  it("throws when the settings of the app are a link", async () => {
    const root = checkout({
      links: { "apps/web/tsconfig.json": "other.json" },
    });
    await expect(read(root)).rejects.toThrow(
      "Nobody can read the settings. apps/web/tsconfig.json is a link.",
    );
  });

  it("throws for an app outside the repository", async () => {
    const root = checkout();
    await expect(
      readReviewHashes({ root, app: "../other", installed: trusted }),
    ).rejects.toThrow("outside the repository");
  });

  it("throws without a valid design-kit.json", async () => {
    const root = checkout({ files: { "apps/web/design-kit.json": "{}" } });
    await expect(read(root)).rejects.toThrow(DesignKitConfigError);
  });
});

describe("compareItems", () => {
  const known = (hash: string): ReviewHash => ({
    kind: "known",
    hash,
    files: { "a.tsx": hash },
    standIns: [],
  });
  const unknown = (files: Files | null): ReviewHash => ({
    kind: "unknown",
    reasons: ["Reason"],
    files,
  });

  it.each<[string, ReviewHash | null, ReviewHash | null, string]>([
    ["the same files", known("1"), known("1"), "unchanged"],
    ["another file", known("1"), known("2"), "changed"],
    ["no item before", null, known("1"), "added"],
    ["no item after", known("1"), null, "removed"],
    ["no hash and no item before", null, unknown(null), "unknown"],
    ["no hash and another file", known("1"), unknown({}), "unknown"],
    ["no hash and hidden files", unknown(null), unknown(null), "unknown"],
    [
      "another version and the same files",
      known("1"),
      unknown({ "a.tsx": "1" }),
      "unchanged",
    ],
    ["a hash for the first time", unknown(null), known("1"), "changed"],
  ])("answers for %s", (_, before, after, expected) => {
    expect(
      compareItems(
        before ? { constructor: before } : {},
        after ? { constructor: after } : {},
      ),
    ).toEqual({ constructor: expected });
  });
});
