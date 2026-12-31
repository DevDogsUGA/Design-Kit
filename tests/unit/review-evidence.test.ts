/**
 * A mark, a check and an approval count only while the files behind the preview
 * are as they were when Storybook started. These tests read a real app.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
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
import type { DesignKitConfig } from "../../src/core/config";
import * as appFunctions from "../../src/review/approvals";
import {
  type AppFiles,
  createReviewBook,
  type ReviewBook,
} from "../../src/review/book";
import type { StudioAction } from "../../src/review/contract";
import { createItemFiles, type ItemFiles } from "../../src/review/item-files";
import {
  EMPTY_REPORT,
  type PreviewReport,
} from "../../src/review/preview-report";
import { createSourceReader } from "../../src/review/sources";
import { parseSaved } from "../../src/review/store";
import { type Asked, withPlan, withSeen } from "./review-asked";

/** The clock of the file system counts as 100 ms behind. */
const PAST_MS = 150;

const reviewer = { role: "reviewer" } as const;
const config: DesignKitConfig = {
  schemaVersion: 1,
  kitVersion: "0.6.0",
  framework: "vite",
  colorSchemes: ["light"],
  paths: {
    draft: "src/draft",
    ui: "src/ui",
    components: "src/components",
    routes: "src/routes",
    hooks: "src/hooks",
    theme: "src/app.css",
    foundations: "src/design",
  },
};

let root: string;
let app: string;
let stories: string[];
let books: ReviewBook[];
let itemFiles: ItemFiles;
/** What the addon says. */
let report: PreviewReport;
/** False while Storybook ends or starts. */
let isAnswering: boolean;
/** Runs once, before the approval moves a file. */
let beforeMove: () => unknown;
/** Runs once, while ESLint checks the moved files. */
let duringChecks: () => unknown;
/** Runs once, right after the server has looked at the files. */
let afterRead: () => unknown;
/** Runs once, after the pages have answered and before the walk begins. */
let beforeWalk: () => unknown;
/** Runs once, at the end of a walk of the packages, which waits for it. */
let afterWalk: () => unknown;
/** The items that the server wants another Storybook for. */
let restarts: string[];
/** Runs once, before the pages answer. The answer waits for it. */
let beforeAnswer: () => unknown;

const at = (path: string) => join(app, path);
function write(path: string, text: string | object): void {
  mkdirSync(dirname(at(path)), { recursive: true });
  writeFileSync(
    at(path),
    typeof text === "string" ? text : JSON.stringify(text),
  );
}
const read = (path: string) => readFileSync(at(path), "utf8");
const append = (path: string) => write(path, `${read(path)}\n`);
const saved = () => {
  const found = parseSaved(read(".design-kit/review.json"));
  if (!found) throw new Error("Nobody can read the saved review.");
  return found;
};

/** Writes a component with one story, and returns its item id. */
function component(path: string, code = ""): string {
  const name = path.split("/").at(-1) ?? "";
  const exported = `${name[0]?.toUpperCase()}${name.slice(1)}`;
  write(`src/${path}.tsx`, `${code}\nexport const ${exported} = () => null;\n`);
  write(
    `src/${path}.stories.tsx`,
    `import { ${exported} } from "./${name}";\nexport default { component: ${exported}, tags: ["proposed"] };\nexport const Default = {};\n`,
  );
  stories.push(`src/${path}.stories.tsx`);
  return path.replaceAll("/", "-");
}
/** As Storybook, which makes an id from the folder of the story file. */
function readIndex(): Promise<unknown> {
  const found = stories.flatMap((path) =>
    [path, path.replace("src/draft/", "src/ui/")]
      .filter((one) => existsSync(at(one)))
      .slice(0, 1),
  );
  return Promise.resolve({
    entries: Object.fromEntries(
      found.map((path) => {
        const item = path
          .replace(/^src\/|\.stories\.tsx$/g, "")
          .replaceAll("/", "-");
        const id = `${item}--default`;
        return [
          id,
          {
            ...{ id, type: "story", importPath: `./${path}` },
            ...{ tags: ["proposed"], title: item, name: "Default" },
          },
        ];
      }),
    ),
  });
}

const output = (stdout: string) => ({
  ...{ status: 0, signal: null, stdout, stderr: "" },
});
const files: AppFiles = {
  ...appFunctions,
  createSourceReader,
  planApproval: (options, item) =>
    appFunctions.planApproval(options, item, {
      runCommand: () => output("Ada\n"),
    }),
  runApproval: (options) =>
    appFunctions.runApproval(options, {
      runCommand: async (command) => {
        if (command === "git") {
          const change = beforeMove;
          beforeMove = () => {};
          await change();
          return output("Ada\n");
        }
        const change = duringChecks;
        duringChecks = () => {};
        await change();
        return output("");
      },
    }),
};

/** A review as `design-kit review` opens it, before Storybook starts. */
function open({ isFollowing = true } = {}): ReviewBook {
  itemFiles = createItemFiles({ appDir: app });
  const followed = itemFiles;
  const book = createReviewBook({
    ...{ appDir: app, config, readIndex, files },
    ...(isFollowing && {
      previews: {
        files: {
          ...followed,
          async look() {
            const edit = beforeWalk;
            beforeWalk = () => {};
            await edit();
            const found = await followed.look();
            const change = afterWalk;
            afterWalk = () => {};
            await change();
            return found;
          },
          async read(...given) {
            const lists = await followed.read(...given);
            const change = afterRead;
            afterRead = () => {};
            await change();
            return lists;
          },
        },
        async refresh() {
          const change = beforeAnswer;
          beforeAnswer = () => {};
          await change();
          if (isAnswering) followed.report(report);
          return isAnswering;
        },
        reportMs: 300,
        requestRestart: (item) => restarts.push(item),
      },
    }),
  });
  books.push(book);
  return book;
}
/** Storybook starts, for the first time or again. */
async function start(): Promise<void> {
  await sleep(PAST_MS);
  await itemFiles.takeSnapshot();
  itemFiles.start();
}
async function openStarted(): Promise<ReviewBook> {
  const book = open();
  await start();
  return book;
}

const page = (item: string, ...paths: string[]) =>
  paths.map((path) => ({ file: at(path), stories: [`${item}--default`] }));

async function ask(
  book: ReviewBook,
  action: Asked<StudioAction>,
  isSameRun?: () => boolean,
) {
  const state = await book.readState();
  const asked = await withPlan(action, book);
  return book.act(withSeen<StudioAction>(asked, state), reviewer, isSameRun);
}
async function act(book: ReviewBook, action: Asked<StudioAction>) {
  const result = await ask(book, action);
  if (!result.ok) throw new Error(result.error);
  return result;
}
const keysOf = async (book: ReviewBook, item: string) =>
  ((await book.readState()).items[item]?.variations ?? []).map(
    ({ key }) => key,
  );
const markOf = async (book: ReviewBook, item: string) => ({
  ...{ type: "mark-variations" as const, item, isApproved: true },
  variations: await keysOf(book, item),
});
/** Leaves only Approve. */
async function finish(book: ReviewBook, item: string) {
  const mark = await markOf(book, item);
  await act(book, mark);
  await act(book, {
    ...{ type: "report-checks", item },
    results: mark.variations.map((variation) => ({ variation, issues: [] })),
  });
}
/** Whether every variation has its mark and its check. */
async function has(book: ReviewBook, item: string) {
  const all = (await book.readState()).items[item]?.variations ?? [];
  return {
    marks: all.length > 0 && all.every(({ isApproved }) => isApproved),
    checks: all.length > 0 && all.every(({ issues }) => issues !== null),
  };
}
const BOTH = { marks: true, checks: true };
const NONE = { marks: false, checks: false };

beforeEach(async () => {
  root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "design-kit-evidence-")),
  );
  app = join(root, "apps/web");
  stories = [];
  books = [];
  restarts = [];
  isAnswering = true;
  beforeMove = duringChecks = afterRead = () => {};
  beforeWalk = afterWalk = beforeAnswer = () => {};
  write("../../.gitignore", "node_modules\ndist\ngenerated\n.design-kit\n");
  write("../../package.json", { workspaces: ["apps/*", "packages/*"] });
  write("design-kit.json", config);
  write("package.json", {});
  write("tsconfig.json", {});
  write("components.json", {
    tailwind: { css: "src/app.css" },
    aliases: { ui: "~/components/ui" },
  });
  write(
    "vitest.config.ts",
    'import { createStorybookTestProject } from "@devdogsuga/design-kit/vitest";\nexport default { test: { projects: [createStorybookTestProject({ rootDir: "." })] } };\n',
  );
  write(
    ".storybook/main.ts",
    'export default { addons: ["@storybook/addon-vitest"] };\n',
  );
  write(
    ".storybook/preview.ts",
    'import "../src/app.css";\nimport "./decorators";\n',
  );
  write(".storybook/decorators.ts", "export const color = 1;\n");
  write("src/app.css", '@import "./tokens.css";\n');
  write("src/tokens.css", ":root { --gap: 1px; }\n");
  write("public/logo.svg", "<svg/>");
  write("src/generated/table.ts", "export const table = 1;\n");
  write("node_modules/react/index.js", "1");
  write("../../node_modules/loose/index.js", "1");
  write("../../packages/team/package.json", { name: "team" });
  write("../../packages/team/dist/index.js", "1");
  write("../../packages/team/dist/tokens.css", "");
  write("../../packages/alias/src/index.ts", 'import "dep";');
  write("../../packages/alias/node_modules/dep/index.js", "1");
  symlinkSync(
    join(root, "packages/team"),
    join(root, "node_modules/team"),
    "junction",
  );
  component("ui/button", 'import "./button.css";');
  write("src/ui/button.css", ".button { color: red; }\n");
  component("ui/tooltip", 'import "./tooltip.css";');
  write("src/ui/tooltip.css", ".tooltip { color: red; }\n");
  write("src/ui/other.tsx", "export const Other = 1;\n");
  write(
    "src/ui/index.ts",
    'export { Button } from "./button";\nexport { Tooltip } from "./tooltip";\n',
  );
  component("components/form", 'import { Button } from "../ui";');
  component("draft/chip", "// chip");
  component("components/panel", 'import { Chip } from "../draft/chip";');
  execFileSync("git", ["init", "-q"], { cwd: root });
  report = {
    ...EMPTY_REPORT,
    files: [
      ...page("components-form", "src/components/form.tsx"),
      ...page("ui-button", "src/ui/button.tsx"),
      ...page("ui-tooltip", "src/ui/tooltip.tsx"),
      ...page("draft-chip", "src/draft/chip.tsx"),
      ...page("components-panel", "src/components/panel.tsx"),
    ],
  };
});
afterEach(async () => {
  await Promise.all(books.map((book) => book.close()));
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe("a mark and a check after an edit", () => {
  it.each<[string, string, () => unknown]>([
    [
      "C1, a sheet after its script",
      "src/ui/button.css",
      async () => {
        append("src/ui/button.tsx");
        await sleep(20);
        write("src/ui/button.css", ".button { color: blue; }\n");
      },
    ],
    [
      "C2, a file that goes and comes back",
      "src/ui/button.tsx",
      async () => {
        rmSync(at("src/ui/button.tsx"));
        await sleep(20);
        write("src/ui/button.tsx", "export const Button = 2;\n");
      },
    ],
    ["C3, one edit", "src/ui/button.tsx", () => append("src/ui/button.tsx")],
    [
      "a Tailwind class whose sheet stays old",
      "src/ui/button.tsx",
      () => write("src/ui/button.tsx", 'export const Button = "bg-red-500";\n'),
    ],
    [
      "P1, a linked package that Vite prepares",
      "../../packages/team/dist",
      () => append("../../packages/team/dist/index.js"),
    ],
    [
      "P2, a package of a folder behind an alias",
      "../../packages/alias/node_modules/dep",
      () => append("../../packages/alias/node_modules/dep/index.js"),
    ],
    [
      "P3, a new package that a script changes",
      "node_modules/fresh",
      async () => {
        write("node_modules/fresh/index.js", "1");
        await sleep(20);
        append("node_modules/fresh/index.js");
      },
    ],
    [
      "P4, a package that no manifest names",
      "../../node_modules/loose",
      () => append("../../node_modules/loose/index.js"),
    ],
    [
      "P5, the settings while Storybook starts",
      ".storybook/main.ts",
      () => append(".storybook/main.ts"),
    ],
    [
      "N3, an ignored sheet of a linked package",
      "../../packages/team/dist",
      () => append("../../packages/team/dist/tokens.css"),
    ],
    [
      "N4, a file that joins the list after an edit",
      "src/generated/table.ts",
      () => {
        append("src/generated/table.ts");
        report.files.push(...page("ui-button", "src/generated/table.ts"));
      },
    ],
    [
      "an edit and its undo",
      "src/ui/button.tsx",
      async () => {
        const before = read("src/ui/button.tsx");
        write("src/ui/button.tsx", "export const Button = 3;\n");
        await sleep(20);
        write("src/ui/button.tsx", before);
      },
    ],
  ])("counts only after a restart: %s", async (_, file, edit) => {
    const book = await openStarted();
    await edit();
    const refused = await ask(book, await markOf(book, "ui-button"));
    expect(refused).toMatchObject({ ok: false, isStale: true });
    expect(!refused.ok && refused.error).toContain(`${file} changed`);
    expect(await has(book, "ui-button")).toEqual(NONE);
    await start();
    await finish(book, "ui-button");
    expect(await has(book, "ui-button")).toEqual(BOTH);
  });

  it.each([
    ["a sheet of the theme", "src/tokens.css", "src/tokens.css"],
    ["the config of TypeScript", "tsconfig.json", "tsconfig.json"],
    ["a public file", "public/logo.svg", "public/logo.svg"],
    ["the manifest", "package.json", "package.json"],
    [
      "an installed package",
      "node_modules/react/index.js",
      "node_modules/react",
    ],
  ])(
    "does not count when %s changes between the look and the save (F1)",
    async (_, path, name) => {
      const book = await openStarted();
      const mark = withSeen<StudioAction>(
        await markOf(book, "ui-button"),
        await book.readState(),
      );
      afterRead = async () => {
        append(path);
        // Another click walks the packages at this moment.
        await itemFiles.look();
      };
      const refused = await book.act(mark, reviewer);
      expect(refused).toMatchObject({ ok: false, isStale: true });
      expect(!refused.ok && refused.error).toContain(`${name} changed`);
      expect(await has(book, "ui-button")).toEqual(NONE);
      await start();
      expect(await has(book, "ui-button")).toEqual(NONE);
    },
  );

  it("refuses a mark when a package changes before the pages answer (B2)", async () => {
    const book = await openStarted();
    const mark = await markOf(book, "ui-button");
    beforeAnswer = async () => {
      // A walk that began with the click has ended by now.
      await sleep(200);
      append("node_modules/react/index.js");
    };
    const refused = await ask(book, mark);
    expect(refused).toMatchObject({ ok: false, isStale: true });
    expect(!refused.ok && refused.error).toContain("node_modules/react");
    expect(await has(book, "ui-button")).toEqual(NONE);
  });

  it("refuses a mark when a package changes between the answer and the walk (B2)", async () => {
    const book = await openStarted();
    const mark = await markOf(book, "ui-button");
    let hasAnswered = false;
    beforeAnswer = () => (hasAnswered = true);
    beforeWalk = () => {
      expect(hasAnswered).toBe(true);
      append("node_modules/react/index.js");
    };
    const refused = await ask(book, mark);
    expect(refused).toMatchObject({ ok: false, isStale: true });
    expect(!refused.ok && refused.error).toContain("node_modules/react");
    expect(await has(book, "ui-button")).toEqual(NONE);
  });

  it.each([
    ["the next walk", () => itemFiles.look()],
    ["a restart", start],
  ])(
    "drops a mark for a package that changed after the walk at %s (B2)",
    async (_, walk) => {
      const book = await openStarted();
      await finish(book, "ui-button");
      const mark = await markOf(book, "ui-button");
      await act(book, { ...mark, isApproved: false });
      afterWalk = () => append("node_modules/react/index.js");
      await act(book, mark);
      expect(await has(book, "ui-button")).toEqual(BOTH);
      await walk();
      expect(await has(book, "ui-button")).toEqual(NONE);
    },
  );

  it("approves nothing with a mark for a package that changed after the walk (B2)", async () => {
    const book = await openStarted();
    await finish(book, "draft-chip");
    const mark = await markOf(book, "draft-chip");
    await act(book, { ...mark, isApproved: false });
    afterWalk = () => append("node_modules/react/index.js");
    await act(book, mark);
    const approve = { type: "approve" as const, item: "draft-chip" };
    const refused = await ask(book, approve);
    expect(refused).toMatchObject({ ok: false, isStale: true });
    expect(!refused.ok && refused.error).toContain("node_modules/react");
    expect(existsSync(at("src/draft/chip.tsx"))).toBe(true);
    await start();
    expect(await ask(book, approve)).toMatchObject({ ok: false });
    expect(existsSync(at("src/draft/chip.tsx"))).toBe(true);
  });

  it("refuses a check too, and takes one back at any time", async () => {
    const book = await openStarted();
    await finish(book, "ui-button");
    const [variation] = await keysOf(book, "ui-button");
    if (!variation) throw new Error("The button has no variation.");
    append(".storybook/decorators.ts");
    const check = { type: "report-checks" as const, item: "ui-button" };
    expect(
      await ask(book, { ...check, results: [{ variation, issues: [] }] }),
    ).toMatchObject({ ok: false, isStale: true });
    const issues = [{ rule: "unchecked", text: "The code just changed." }];
    expect(
      await ask(book, { ...check, results: [{ variation, issues }] }),
    ).toMatchObject({ ok: true });
  });

  it("changes nothing for an item that does not have the file", async () => {
    const book = await openStarted();
    append("src/ui/other.tsx");
    append("src/ui/button.tsx");
    append("design-kit.json");
    write("src/ui/fresh.css", "");
    write("notes.md", "");
    await finish(book, "ui-tooltip");
    expect(await has(book, "ui-tooltip")).toEqual(BOTH);
  });

  it("asks which run the reviewer looked at right before it saves", async () => {
    const book = await openStarted();
    const mark = await markOf(book, "ui-button");
    expect(await ask(book, mark, () => false)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/^Storybook started again/),
    });
    expect(await has(book, "ui-button")).toEqual(NONE);
  });

  it("waits for the page, and then counts every loaded file that nobody knows", async () => {
    const book = await openStarted();
    append("src/generated/table.ts");
    const named = report.files;
    const table = page("components-form", "src/generated/table.ts");
    report = {
      ...report,
      files: [...page("other", "src/ui/other.tsx"), ...table],
    };
    const mark = await markOf(book, "ui-button");
    expect(await ask(book, mark)).toMatchObject({ isStale: true });
    const late = ask(book, mark);
    await sleep(100);
    report = { ...report, files: [...named, ...table] };
    expect(await late).toMatchObject({ ok: true });
  });
});

it("counts again when the reader learns that a loaded file belongs to another item (H3)", async () => {
  const book = await openStarted();
  write("src/ui/fresh.tsx", "export const Fresh = () => null;\n");
  report.files.push({ file: at("src/ui/fresh.tsx"), stories: null });
  expect(await ask(book, await markOf(book, "ui-tooltip"))).toMatchObject({
    isStale: true,
  });
  component("ui/fresh", "// fresh");
  // No page has asked for it in the last seconds.
  report.asked = [];
  expect(await ask(book, await markOf(book, "ui-tooltip"))).toMatchObject({
    ok: true,
  });
});

describe("a path without a file (F6, F7)", () => {
  /** What the server would start Storybook again for. */
  async function changeOf(book: ReviewBook, item: string) {
    const seen: unknown[] = [];
    await itemFiles.look();
    await book.inspectPreviews([{ item, isAsked: true }], ([preview]) =>
      seen.push(preview?.change),
    );
    expect(seen).toHaveLength(1);
    return seen[0];
  }
  const link = (path: string, target: string) =>
    symlinkSync(join(root, target), at(path));

  it.each<[string, string | null, () => unknown]>([
    [
      "a file that got another ending without `git add`",
      null,
      () => {
        execFileSync("git", ["add", "-A"], { cwd: root });
        renameSync(at("src/ui/label.ts"), at("src/ui/label.tsx"));
      },
    ],
    [
      "a public link to nothing",
      "public/gone.svg",
      () => link("public/gone.svg", "later"),
    ],
    [
      "an `.env.local` that links to nothing",
      ".env.local",
      () => link(".env.local", "later"),
    ],
    ...(process.platform === "win32"
      ? []
      : ([
          [
            "an `.env` that is a named pipe",
            null,
            () => execFileSync("mkfifo", [at(".env")]),
          ],
          [
            "a `tsconfig.app.json` that is a named pipe",
            null,
            () => execFileSync("mkfifo", [at("tsconfig.app.json")]),
          ],
        ] satisfies [string, null, () => unknown][])),
  ])(
    "changes nothing, and counts when a file is there: %s",
    { timeout: 15_000 },
    async (_, path, prepare) => {
      write("later-source", "1");
      write("src/ui/label.ts", "export const Label = 1;\n");
      write(
        "src/ui/button.tsx",
        'import { Label } from "./label";\nexport const Button = () => Label;\n',
      );
      await prepare();
      const book = await openStarted();
      for (let run = 0; run < 2; run += 1) {
        expect(await changeOf(book, "ui-button")).toBeNull();
        await finish(book, "ui-button");
        expect(await has(book, "ui-button")).toEqual(BOTH);
        await start();
      }
      if (path === null) return;
      // The file behind the link is older than the start.
      linkSync(at("later-source"), join(root, "later"));
      expect(await changeOf(book, "ui-button")).toMatchObject({ file: path });
      expect(await ask(book, await markOf(book, "ui-button"))).toMatchObject({
        isStale: true,
      });
      await start();
      expect(await changeOf(book, "ui-button")).toBeNull();
    },
  );

  it("still counts a file that goes away after the start", async () => {
    execFileSync("git", ["add", "-A"], { cwd: root });
    const book = await openStarted();
    expect(await changeOf(book, "ui-button")).toBeNull();
    rmSync(at("src/ui/button.css"));
    expect(await changeOf(book, "ui-button")).toMatchObject({
      file: "src/ui/button.css",
    });
  });
});

describe("a type check (S1)", () => {
  const written = [
    ["in the app", "node_modules/.tmp/tsconfig.app.tsbuildinfo"],
    ["in the repository", "../../node_modules/.tmp/tsconfig.tsbuildinfo"],
    ["in an installed package", "node_modules/react/tsconfig.tsbuildinfo"],
    ["in a linked package", "../../packages/team/dist/tsconfig.tsbuildinfo"],
    ["next to the config of Storybook (B8)", ".storybook/tsconfig.tsbuildinfo"],
    [
      "in a new folder of a linked package",
      "../../packages/team/dist/.info/tsconfig.tsbuildinfo",
    ],
    [
      "in a workspace package",
      "../../packages/alias/node_modules/.tmp/tsconfig.tsbuildinfo",
    ],
    [
      "in a workspace package without other packages",
      "../../packages/team/node_modules/.tmp/tsconfig.tsbuildinfo",
    ],
  ] as const;

  it.each(written)("changes no mark when it writes %s", async (_, path) => {
    const book = await openStarted();
    await finish(book, "ui-button");
    write(path, "{}");
    await finish(book, "ui-tooltip");
    expect(await has(book, "ui-button")).toEqual(BOTH);
    write(path, "{ }");
    await start();
    expect(await has(book, "ui-button")).toEqual(BOTH);
    expect(await has(book, "ui-tooltip")).toEqual(BOTH);
  });

  it.each(written)("stops no approval when it writes %s", async (_, path) => {
    const book = await openStarted();
    await finish(book, "draft-chip");
    duringChecks = () => write(path, "{}");
    await act(book, { type: "approve", item: "draft-chip" });
  });
});

describe("while a walk of the packages takes long (S2)", () => {
  /** The next walk takes this long. Resolves when that wait begins. */
  const slowWalk = (ms: number) =>
    new Promise<void>((resolve) => {
      afterWalk = () => {
        resolve();
        return sleep(ms);
      };
    });

  it.each(["a mark", "an approval"])(
    "answers another read during %s",
    async (name) => {
      const book = await openStarted();
      await finish(book, "draft-chip");
      const action =
        name === "a mark"
          ? await markOf(book, "ui-button")
          : { type: "approve" as const, item: "draft-chip" };
      const walking = slowWalk(3000);
      let hasEnded = false;
      const clicked = ask(book, action).finally(() => (hasEnded = true));
      await walking;
      const start = performance.now();
      await book.readState();
      expect(performance.now() - start).toBeLessThan(200);
      expect(hasEnded).toBe(false);
      expect(await clicked).toMatchObject({ ok: true });
    },
    15_000,
  );

  it("saves the actions in the order in which they came", async () => {
    const book = await openStarted();
    const mark = await markOf(book, "ui-button");
    const walking = slowWalk(300);
    const marked = ask(book, mark);
    await walking;
    const undone = ask(book, { ...mark, isApproved: false });
    expect(await marked).toMatchObject({ ok: true });
    expect(await undone).toMatchObject({ ok: true });
    expect((await has(book, "ui-button")).marks).toBe(false);
  });

  it("goes on after a walk that failed, still in that order", async () => {
    const book = await openStarted();
    const mark = await markOf(book, "ui-button");
    const walking = slowWalk(300);
    const marked = ask(book, mark);
    await walking;
    afterWalk = () => {
      throw new Error("The disk is full.");
    };
    const failed = ask(book, mark);
    await expect(failed).rejects.toThrow("The disk is full.");
    const undone = ask(book, { ...mark, isApproved: false });
    expect(await marked).toMatchObject({ ok: true });
    expect(await undone).toMatchObject({ ok: true });
    expect((await has(book, "ui-button")).marks).toBe(false);
  });

  it.each([
    ["a mark", true],
    ["a check", true],
    ["an approval", true],
    ["a mark, when Storybook is still the same", false],
  ])(
    "says that the preview is old when Storybook ends during %s",
    async (name, isRestart) => {
      const book = await openStarted();
      await finish(book, "draft-chip");
      const mark = await markOf(book, "ui-button");
      const results = mark.variations.map((variation) => ({
        ...{ variation, issues: [] },
      }));
      const action: Asked<StudioAction> =
        name === "an approval"
          ? { type: "approve", item: "draft-chip" }
          : name === "a check"
            ? { type: "report-checks", item: "ui-button", results }
            : mark;
      let isSame = true;
      // No page says anything, so the click asks again and again.
      report = { ...EMPTY_REPORT };
      // The walk comes after the last answer.
      const waiting = isRestart
        ? slowWalk(200)
        : new Promise<void>((resolve) => (beforeAnswer = resolve));
      const clicked = ask(book, action, () => isSame);
      await waiting;
      isAnswering = false;
      isSame = !isRestart;
      const refused = await clicked;
      expect(refused).toMatchObject({ ok: false });
      expect("isFromOldPreview" in refused).toBe(isRestart);
      expect(!refused.ok && refused.error).toMatch(
        isRestart ? /^Storybook started again/ : /^Storybook did not say/,
      );
      expect(await has(book, "ui-button")).toEqual(NONE);
    },
  );

  it("does not use a walk from before the click", async () => {
    const book = await openStarted();
    const mark = await markOf(book, "ui-button");
    const walking = slowWalk(300);
    const first = ask(book, await markOf(book, "ui-tooltip"));
    await walking;
    append("node_modules/react/index.js");
    expect(await ask(book, mark)).toMatchObject({ ok: false, isStale: true });
    await first;
    expect(await has(book, "ui-tooltip")).toEqual(NONE);
    expect(await has(book, "ui-button")).toEqual(NONE);
  });

  it("counts no mark whose package changes while it waits for its turn", async () => {
    const book = await openStarted();
    const waiting = await markOf(book, "ui-button");
    const walking = slowWalk(600);
    const first = ask(book, await markOf(book, "ui-tooltip"));
    await walking;
    const second = ask(book, waiting);
    await sleep(300);
    append("node_modules/react/index.js");
    await Promise.all([first, second]);
    // The next click walks again, and finds the package.
    await ask(book, waiting);
    expect(await has(book, "ui-button")).toEqual(NONE);
    await start();
    expect(await has(book, "ui-button")).toEqual(NONE);
  });
});

describe("an image that Less puts into a sheet (B9)", () => {
  const LOGO = "src/art/brand.svg";
  /** Less finds the path in `globalVars`, and Vite does not name the image. */
  const openWithLogo = async (sheet: string) => {
    write(LOGO, "<svg/>");
    write("src/ui/logo.less", ".logo { background: data-uri(@asset); }\n");
    write("src/ui/button.less", sheet);
    write(
      "src/ui/button.tsx",
      'import "./button.less";\nexport const Button = () => null;\n',
    );
    report.files.push(...page("ui-button", "src/ui/button.less"));
    const book = await openStarted();
    await finish(book, "ui-button");
    await finish(book, "ui-tooltip");
    return book;
  };

  it.each<[string, string, () => unknown]>([
    [
      "an edit, with the function in the sheet",
      ".button { background: data-uri(@asset); }\n",
      () => write(LOGO, "<svg><circle/></svg>"),
    ],
    [
      "an edit, with the function in a sheet behind it",
      '@import "./logo.less";\n',
      () => write(LOGO, "<svg><circle/></svg>"),
    ],
    [
      "a new image",
      ".button { background: data-uri(@asset); }\n",
      () => write("src/art/new.svg", "<svg/>"),
    ],
    ...["image-size", "image-width", "image-height"].map(
      (name): [string, string, () => unknown] => [
        `an edit, with \`${name}()\` in the sheet (S2)`,
        `.button { margin: ${name}(@asset); }\n`,
        () => write(LOGO, "<svg><circle/></svg>"),
      ],
    ),
  ])("drops the marks of the item after %s", async (_, sheet, edit) => {
    const book = await openWithLogo(sheet);
    await edit();
    await itemFiles.look();
    expect(await has(book, "ui-button")).toEqual(NONE);
    const mark = await markOf(book, "ui-button");
    expect(await ask(book, mark)).toMatchObject({ ok: false, isStale: true });
    expect(await has(book, "ui-tooltip")).toEqual(BOTH);
    await start();
    expect(await has(book, "ui-button")).toEqual(NONE);
    expect(await has(book, "ui-tooltip")).toEqual(BOTH);
    await finish(book, "ui-button");
    expect(await has(book, "ui-button")).toEqual(BOTH);
  });

  it.each(["src/ui/other.tsx", "docs/guide.md"])(
    "keeps them after an edit of %s",
    async (path) => {
      write("docs/guide.md", "# Guide\n");
      const book = await openWithLogo("a { b: data-uri(@asset); }\n");
      append(path);
      await start();
      expect(await has(book, "ui-button")).toEqual(BOTH);
    },
  );
});

describe("a file of another item that a page has asked for (S3)", () => {
  const TOOLTIP = "src/ui/tooltip.tsx";
  /** A page asks now, and the reader does not know that a button uses it. */
  const asks = () => {
    report = {
      ...report,
      asked: [{ file: at(TOOLTIP), at: Date.now() }],
    };
  };
  /** The page of this item says that it was the one. */
  const names = (item: string) => {
    report = {
      ...report,
      files: [...report.files, ...page(item, TOOLTIP)],
      asked: [],
    };
  };

  it("counts while no page has named it", async () => {
    const book = await openStarted();
    append(TOOLTIP);
    asks();
    const refused = await ask(book, await markOf(book, "ui-button"));
    expect(refused).toMatchObject({ ok: false, isStale: true });
    expect(!refused.ok && refused.error).toContain(`${TOOLTIP} changed`);
    expect(await has(book, "ui-button")).toEqual(NONE);
    const changes: unknown[] = [];
    await book.inspectPreviews(
      [
        { item: "ui-button", isAsked: true },
        { item: "ui-button", isAsked: false },
      ],
      (previews) => changes.push(...previews.map(({ change }) => change?.file)),
    );
    expect(changes).toEqual([TOOLTIP, undefined]);
  });

  it("counts too when the addon does not say when a page asked", async () => {
    const book = await openStarted();
    append(TOOLTIP);
    report.files.push({ file: at(TOOLTIP), stories: null });
    expect(await ask(book, await markOf(book, "ui-button"))).toMatchObject({
      ok: false,
      isStale: true,
    });
  });

  it.each([
    ["counts when the page of the item names it after the click", "ui-button"],
    ["does not count when the page of the other item names it", "ui-tooltip"],
  ])("%s", async (_, item) => {
    const book = await openStarted();
    append(TOOLTIP);
    asks();
    const clicked = ask(book, await markOf(book, "ui-button"));
    await sleep(100);
    names(item);
    expect((await clicked).ok).toBe(item === "ui-tooltip");
  });

  it("is a refusal for the moment, and asks for a restart (B6)", async () => {
    const book = await openStarted();
    const results = (await keysOf(book, "ui-button")).map((variation) => ({
      ...{ variation, issues: [] },
    }));
    const check = {
      type: "report-checks" as const,
      item: "ui-button",
      results,
    };
    append(TOOLTIP);
    asks();
    expect(await ask(book, check)).toMatchObject({
      ...{ ok: false, isStale: true, isForNow: true },
    });
    expect(restarts).toEqual(["ui-button"]);
    names("ui-tooltip");
    expect(await ask(book, check)).toMatchObject({ ok: true });
    append("src/ui/button.tsx");
    const refused = await ask(book, check);
    expect(refused).toMatchObject({ ok: false, isStale: true });
    expect(refused).not.toHaveProperty("isForNow");
    expect(restarts).toEqual(["ui-button", "ui-button"]);
  });

  it("belongs to a mark while its request is still open (B5)", async () => {
    const book = await openStarted();
    // The request is older than the click, and the pages do not name it in time.
    report.asked = [{ file: at(TOOLTIP), at: Date.now() - 60_000 }];
    await act(book, await markOf(book, "ui-button"));
    expect((await has(book, "ui-button")).marks).toBe(true);
    report.asked = [];
    append(TOOLTIP);
    await start();
    expect((await has(book, "ui-button")).marks).toBe(false);
  });

  it.each<[string, string, string[], boolean]>([
    [
      "has an import that Vite does not follow",
      "export const load = (path) => import(path);\n",
      [],
      false,
    ],
    ["imports it, as Vite says", "", ["src/ui/button.tsx"], false],
    ["does not use it", "", ["src/ui/other.tsx"], true],
  ])(
    "belongs to a mark when the page loaded it before for another item, and this one %s",
    async (_, code, importers, stays) => {
      write("src/ui/button.tsx", `${read("src/ui/button.tsx")}${code}`);
      report.files.push({
        ...{ file: at(TOOLTIP), stories: ["ui-tooltip--default"] },
        nearStories: ["ui-button--default"],
        importers: importers.map(at),
      });
      report.asked = [];
      const book = await openStarted();
      await finish(book, "ui-button");
      expect(await has(book, "ui-button")).toEqual(BOTH);
      append(TOOLTIP);
      await start();
      expect(await has(book, "ui-button")).toEqual(stays ? BOTH : NONE);
    },
  );

  it("refuses a mark and a check while a request from before is open (S1)", async () => {
    const book = await openStarted();
    const mark = await markOf(book, "ui-button");
    const check = {
      type: "report-checks" as const,
      item: "ui-button",
      results: (await keysOf(book, "ui-button")).map((variation) => ({
        ...{ variation, issues: [] },
      })),
    };
    const request = { file: at(TOOLTIP), at: Date.now() - 60_000 };
    Object.assign(report, { asked: [request], open: [request] });
    for (const action of [mark, check]) {
      const refused = await ask(book, action);
      expect(refused).toMatchObject({
        ...{ ok: false, isStale: true, isForNow: true },
      });
      expect(!refused.ok && refused.error).toContain(
        `A preview still loads ${TOOLTIP}`,
      );
    }
    expect(await has(book, "ui-button")).toEqual(NONE);
    // No file changed, so a new start would not help.
    expect(restarts).toEqual([]);
    // The page has left, and nobody names the file.
    report.open = [];
    expect(await ask(book, mark)).toMatchObject({ ok: true });
    expect(await ask(book, check)).toMatchObject({ ok: true });
  });

  it("saves a mark while a request from after the click is open (S1)", async () => {
    const book = await openStarted();
    const request = { file: at(TOOLTIP), at: Date.now() + 60_000 };
    Object.assign(report, { asked: [request], open: [request] });
    await act(book, await markOf(book, "ui-button"));
    expect((await has(book, "ui-button")).marks).toBe(true);
  });

  it("does not hold up a click when a page asks after it", async () => {
    const book = await openStarted();
    const mark = await markOf(book, "ui-button");
    report.asked = [{ file: at(TOOLTIP), at: Date.now() + 60_000 }];
    const start = performance.now();
    expect(await ask(book, mark)).toMatchObject({ ok: true });
    // The pages have 300 ms to answer in these tests.
    expect(performance.now() - start).toBeLessThan(250);
  });

  it("belongs to a mark whose page names it after the click", async () => {
    const book = await openStarted();
    asks();
    const clicked = ask(book, await markOf(book, "ui-button"));
    await sleep(100);
    names("ui-button");
    expect(await clicked).toMatchObject({ ok: true });
    expect((await has(book, "ui-button")).marks).toBe(true);
    append(TOOLTIP);
    await start();
    expect((await has(book, "ui-button")).marks).toBe(false);
  });
});

describe("a saved mark", () => {
  it.each<[string, () => unknown]>([
    [
      "E1, a script that only the preview of Storybook imports",
      () => append(".storybook/decorators.ts"),
    ],
    [
      "E3 and B2, a sheet behind an index file",
      () => append("src/ui/tooltip.css"),
    ],
    ["N1, a sheet of the theme", () => append("src/tokens.css")],
    ["N2, a public file", () => append("public/logo.svg")],
  ])("goes when another file changes: %s", async (_, edit) => {
    const book = await openStarted();
    await finish(book, "components-form");
    expect(await has(book, "components-form")).toEqual(BOTH);
    await edit();
    expect(await has(book, "components-form")).toEqual(NONE);
    await start();
    expect(await has(book, "components-form")).toEqual(NONE);
  });

  it.each([
    ".env.local",
    "postcss.config.mjs",
    "vite.config.ts",
    ".storybook/preview-head.html",
    // A story can have asked for it, and shown what it shows without it (B7).
    "public/brand.svg",
  ])("goes when %s is new, also after a restart (F4)", async (path) => {
    const book = await openStarted();
    await finish(book, "ui-button");
    write(path, "");
    expect(await has(book, "ui-button")).toEqual(NONE);
    await start();
    expect(await has(book, "ui-button")).toEqual(NONE);
    const approve = { type: "approve" as const, item: "ui-button" };
    expect(await ask(book, approve)).toMatchObject({ ok: false });
    await finish(book, "ui-button");
    expect(await has(book, "ui-button")).toEqual(BOTH);
  });

  it("goes when a package changed while no review ran (E2)", async () => {
    const book = await openStarted();
    await finish(book, "components-form");
    await book.close();
    const same = await openStarted();
    expect(await has(same, "components-form")).toEqual(BOTH);
    await same.close();
    append("node_modules/react/index.js");
    const next = await openStarted();
    expect(await has(next, "components-form")).toEqual(NONE);
  });

  it("stays when another item opens, a file is new, or the review starts again (B1)", async () => {
    const book = await openStarted();
    await finish(book, "components-form");
    report.files.push(...page("ui-tooltip", "src/generated/table.ts"));
    component("components/late");
    write("src/ui/late.css", "");
    write("src/late.json", "{}");
    const before = read("src/ui/index.ts");
    write("src/ui/index.ts", `${before}export { Other } from "./other";\n`);
    await finish(book, "ui-tooltip");
    expect(await has(book, "components-form")).toEqual(BOTH);
    await book.close();
    report = { ...EMPTY_REPORT };
    const next = await openStarted();
    expect(await has(next, "components-form")).toEqual(BOTH);
    expect(await has(next, "ui-tooltip")).toEqual(BOTH);
  });

  it("counts again after an undo and a restart, because it is about these files", async () => {
    const book = await openStarted();
    await finish(book, "components-form");
    const before = read("src/tokens.css");
    append("src/tokens.css");
    expect(await has(book, "components-form")).toEqual(NONE);
    write("src/tokens.css", before);
    expect(await has(book, "components-form")).toEqual(BOTH);
    expect(
      await ask(book, await markOf(book, "components-form")),
    ).toMatchObject({ isStale: true });
  });

  it("does not count without a list, and an approval stays", async () => {
    const old = open({ isFollowing: false });
    await finish(old, "ui-button");
    await finish(old, "ui-tooltip");
    await act(old, { type: "approve", item: "ui-tooltip" });
    await old.close();
    const book = await openStarted();
    expect(await has(book, "ui-button")).toEqual(NONE);
    const { items } = await book.readState();
    expect(items["ui-tooltip"]?.status).toBe("approved");
  });

  it("keeps the other marks when one is taken back", async () => {
    const book = await openStarted();
    await finish(book, "ui-button");
    const [first, ...others] = await keysOf(book, "ui-button");
    if (!first) throw new Error("The button has no variation.");
    await act(book, {
      ...{ type: "mark-variations", item: "ui-button", isApproved: false },
      variations: [first],
    });
    const { items } = await book.readState();
    expect(
      items["ui-button"]?.variations
        .filter(({ isApproved }) => isApproved)
        .map(({ key }) => key),
    ).toEqual(others);
  });

  it("shares its lists with other marks, and leaves no unused one", async () => {
    const book = await openStarted();
    await finish(book, "ui-button");
    const first = saved();
    await finish(book, "ui-tooltip");
    // Both items have the same shared files, settings, public files and packages.
    expect(saved().lists).toEqual(first.lists);
    append("src/tokens.css");
    await start();
    await finish(book, "ui-button");
    await finish(book, "ui-tooltip");
    expect(Object.keys(saved().lists)).toHaveLength(
      Object.keys(first.lists).length,
    );
    expect(saved().lists).not.toEqual(first.lists);
  });
});

describe("Approve", () => {
  it("moves a draft, and keeps the marks of an item that imports it", async () => {
    const book = await openStarted();
    await finish(book, "components-panel");
    await finish(book, "ui-tooltip");
    await finish(book, "draft-chip");
    const result = await act(book, { type: "approve", item: "draft-chip" });
    expect(result.item).toBe("ui-chip");
    expect(read("src/components/panel.tsx")).toContain("../ui/chip");
    expect(await has(book, "components-panel")).toEqual(BOTH);
    expect(await has(book, "ui-tooltip")).toEqual(BOTH);
    // Only the item with the moved file waits for the next start.
    expect(
      await ask(book, await markOf(book, "components-panel")),
    ).toMatchObject({ ok: false, isStale: true });
    expect(await ask(book, await markOf(book, "ui-tooltip"))).toMatchObject({
      ok: true,
    });
    await start();
    expect(await has(book, "components-panel")).toEqual(BOTH);
  });

  it("keeps every mark when it moves a file that .storybook imports", async () => {
    write(".storybook/decorators.ts", 'import "../src/draft/chip";\n');
    const book = await openStarted();
    await finish(book, "ui-tooltip");
    await finish(book, "draft-chip");
    await act(book, { type: "approve", item: "draft-chip" });
    expect(read(".storybook/decorators.ts")).toContain("../src/ui/chip");
    expect(await has(book, "ui-tooltip")).toEqual(BOTH);
    await start();
    expect(await has(book, "ui-tooltip")).toEqual(BOTH);
  });

  it("needs no restart for the next item that uses none of its files", async () => {
    component("draft/tag", "// tag");
    report.files.push(...page("draft-tag", "src/draft/tag.tsx"));
    const book = await openStarted();
    await finish(book, "draft-chip");
    await finish(book, "draft-tag");
    await act(book, { type: "approve", item: "draft-chip" });
    const next = await act(book, { type: "approve", item: "draft-tag" });
    expect(next.item).toBe("ui-tag");
  });

  it.each([
    ["has said what it loaded", true],
    ["has not said it yet", false],
  ])(
    "needs no restart for an item whose page %s, when Vite asks for the moved draft again (H3)",
    async (_, isNamed) => {
      const book = await openStarted();
      await finish(book, "ui-tooltip");
      await finish(book, "draft-chip");
      await act(book, { type: "approve", item: "draft-chip" });
      const tooltip = at("src/ui/tooltip.tsx");
      report = {
        ...report,
        files: [
          ...report.files.filter(({ file }) => isNamed || file !== tooltip),
          { file: at("src/draft/chip.tsx"), stories: null },
        ],
      };
      expect(await ask(book, await markOf(book, "ui-tooltip"))).toMatchObject({
        ok: true,
      });
      const changes: unknown[] = [];
      await book.inspectPreviews(
        [{ item: "ui-tooltip", isAsked: true }],
        ([preview]) => changes.push(preview?.change),
      );
      expect(changes).toEqual([null]);
    },
  );

  it("refuses an item that is stale before it moves anything", async () => {
    const book = await openStarted();
    await finish(book, "draft-chip");
    const before = read("src/tokens.css");
    append("src/tokens.css");
    write("src/tokens.css", before);
    const asked = { type: "approve" as const, item: "draft-chip" };
    expect(await ask(book, asked)).toMatchObject({ ok: false, isStale: true });
    expect(existsSync(at("src/draft/chip.tsx"))).toBe(true);
  });

  it("looks again right before the first file moves", async () => {
    const book = await openStarted();
    await finish(book, "draft-chip");
    let isMoved = false;
    beforeMove = () => append("node_modules/react/index.js");
    duringChecks = () => (isMoved = true);
    expect(
      await ask(book, { type: "approve", item: "draft-chip" }),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("node_modules/react changed after"),
    });
    expect(isMoved).toBe(false);
    expect(existsSync(at("src/draft/chip.tsx"))).toBe(true);
  });

  it.each([
    ["a package", "node_modules/react/index.js", "node_modules/react"],
    ["a setting", "tsconfig.json", "tsconfig.json"],
    ["a script of .storybook", ".storybook/decorators.ts", ""],
    ["a public file", "public/logo.svg", "public/logo.svg"],
    ["a new public file", "public/new.svg", "public/new.svg"],
  ])("stops when %s changes during the checks (H4)", async (_, path, name) => {
    const book = await openStarted();
    await finish(book, "draft-chip");
    duringChecks = () => write(path, "changed");
    expect(
      await ask(book, { type: "approve", item: "draft-chip" }),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        `${name || path} changed during the approval`,
      ),
    });
    expect(existsSync(at("src/draft/chip.tsx"))).toBe(true);
    expect(existsSync(at("design-approvals/ui-chip.json"))).toBe(false);
  });

  it("goes on when a file of no list changes during the checks", async () => {
    const book = await openStarted();
    await finish(book, "draft-chip");
    duringChecks = () => {
      append("src/ui/other.tsx");
      append("src/ui/button.css");
      write("src/ui/new.css", "");
    };
    await act(book, { type: "approve", item: "draft-chip" });
  });

  it("lets no restart come while its files are half moved", async () => {
    const book = await openStarted();
    await finish(book, "draft-chip");
    const button = [{ item: "ui-button", isAsked: true }];
    const seen: unknown[] = [];
    const inspect = () =>
      book.inspectPreviews(button, ([preview]) => seen.push(preview?.change));
    let isMoved = false;
    duringChecks = async () => {
      isMoved = existsSync(at("src/ui/chip.tsx"));
      append("src/ui/button.css");
      await inspect();
      expect(seen).toEqual([]);
    };
    await act(book, { type: "approve", item: "draft-chip" });
    expect(isMoved).toBe(true);
    await inspect();
    expect(seen).toMatchObject([{ file: "src/ui/button.css" }]);
  });

  it("counts the end of an approval as the last change, so the reviewer can go to the next item first (H3)", async () => {
    const book = await openStarted();
    await finish(book, "draft-chip");
    let edited = 0;
    duringChecks = async () => {
      append("src/ui/button.css");
      await new Promise((resolve) => setTimeout(resolve, 50));
      edited = Date.now();
    };
    await act(book, { type: "approve", item: "draft-chip" });
    const times: (number | undefined)[] = [];
    await book.inspectPreviews(
      [{ item: "ui-button", isAsked: true }],
      ([preview]) => times.push(preview?.change?.at),
    );
    expect(times).toHaveLength(1);
    expect(times[0]).toBeGreaterThanOrEqual(edited);
  });

  it("gives the marks back when somebody withdraws it in a fresh clone", async () => {
    const book = await openStarted();
    await finish(book, "ui-button");
    await act(book, { type: "approve", item: "ui-button" });
    await book.close();
    rmSync(at(".design-kit"), { recursive: true });
    const clone = await openStarted();
    await act(clone, { type: "withdraw", item: "ui-button" });
    expect(await has(clone, "ui-button")).toEqual({
      ...{ marks: true, checks: false },
    });
    append("src/tokens.css");
    expect(await has(clone, "ui-button")).toEqual(NONE);
  });
});
