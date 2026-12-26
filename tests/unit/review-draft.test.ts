/** Approves real drafts, while something else happens during the checks. */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DesignKitConfig } from "../../src/core/config";
import * as appFunctions from "../../src/review/approvals";
import {
  type AppFiles,
  createReviewBook,
  type ReviewBook,
} from "../../src/review/book";
import type { ReviewAction } from "../../src/review/contract";
import { createSourceReader } from "../../src/review/sources";
import { type Asked, withSource } from "./review-asked";

const reviewer = { role: "reviewer" } as const;
const config: DesignKitConfig = {
  schemaVersion: 1,
  kitVersion: "0.4.1",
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

let app: string;
let stories: string[];
let books: ReviewBook[];
/** Runs once, while ESLint checks the moved files. */
let duringChecks: () => unknown;

const write = (path: string, text: string | object) => {
  mkdirSync(dirname(join(app, path)), { recursive: true });
  writeFileSync(
    join(app, path),
    typeof text === "string" ? text : JSON.stringify(text),
  );
};
const exists = (path: string) => existsSync(join(app, path));

/** Writes a component with one story, and returns its item id. */
function component(path: string, code = ""): string {
  const name = path.split("/").at(-1) ?? "";
  const export_ = `${name[0]?.toUpperCase()}${name.slice(1)}`;
  write(`src/${path}.tsx`, `${code}\nexport const ${export_} = () => null;\n`);
  write(
    `src/${path}.stories.tsx`,
    `import { ${export_} } from "./${name}";\nexport default { component: ${export_}, tags: ["proposed"] };\nexport const Default = {};\n`,
  );
  stories.push(`src/${path}.stories.tsx`);
  return path.replaceAll("/", "-");
}
/** As Storybook, which makes an id from the folder of the story file. */
const readIndex = () => {
  const paths = stories.flatMap((path) =>
    [path, path.replace("src/draft/", "src/ui/")].filter(exists).slice(0, 1),
  );
  return Promise.resolve({
    entries: Object.fromEntries(
      paths.map((path) => {
        const id = `${path.replace(/^src\/|\.stories\.tsx$/g, "").replaceAll("/", "-")}--default`;
        const title = path.split("/").at(-1)?.split(".")[0] ?? "";
        return [
          id,
          {
            id,
            type: "story",
            title,
            name: "Default",
            importPath: `./${path}`,
            tags: ["proposed"],
          },
        ];
      }),
    ),
  });
};
const files: AppFiles = {
  ...appFunctions,
  createSourceReader,
  runApproval: (options) =>
    appFunctions.runApproval(options, {
      runCommand: async (command) => {
        if (command === "git")
          return { status: 0, signal: null, stdout: "Ada\n", stderr: "" };
        const change = duringChecks;
        duringChecks = () => {};
        await change();
        return { status: 0, signal: null, stdout: "", stderr: "" };
      },
    }),
};
function open(): ReviewBook {
  const book = createReviewBook({ appDir: app, config, readIndex, files });
  books.push(book);
  return book;
}
async function ask(book: ReviewBook, action: Asked<ReviewAction>) {
  const { items } = await book.readState();
  return book.act(
    withSource<ReviewAction>(action, (id) => items[id]?.source),
    reviewer,
  );
}
async function act(book: ReviewBook, action: Asked<ReviewAction>) {
  const result = await ask(book, action);
  if (!result.ok) throw new Error(result.error);
  return result;
}
/** Leaves only Approve. */
async function finish(book: ReviewBook, item: string) {
  const { items } = await book.readState();
  const variations = (items[item]?.variations ?? []).map(({ key }) => key);
  await act(book, {
    type: "mark-variations",
    item,
    variations,
    isApproved: true,
  });
  await act(book, {
    type: "report-checks",
    item,
    results: variations.map((variation) => ({ variation, issues: [] })),
  });
}
async function choose(book: ReviewBook, design: string) {
  await act(book, {
    type: "decide",
    decision: "color",
    choice: { keep: [design], as: null, split: {} },
  });
  await act(book, {
    type: "confirm-change",
    decision: "color",
    isDone: true,
  });
}
const designs = (
  items: string[],
  options = { one: "White", two: "Black" },
) => ({
  schemaVersion: 1,
  designs: [
    { id: "one", name: "One" },
    { id: "two", name: "Two" },
  ],
  items: [],
  decisions:
    items.length > 0 ? [{ id: "color", name: "Color", items, options }] : [],
});

beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), "design-kit-draft-"));
  stories = [];
  books = [];
  duringChecks = () => {};
  write("design-kit.json", config);
  write("package.json", "{}");
  write("tsconfig.json", "{}");
  write("src/app.css", "");
  write(
    "components.json",
    '{ "tailwind": { "css": "src/app.css" }, "aliases": { "ui": "~/components/ui" } }',
  );
  write(
    ".storybook/main.ts",
    'export default { addons: ["@storybook/addon-vitest"] };\n',
  );
  write(
    "vitest.config.ts",
    'import { createStorybookTestProject } from "@devdogsuga/design-kit/vitest";\nexport default { test: { projects: [createStorybookTestProject({ rootDir: "." })] } };\n',
  );
  execFileSync("git", ["init", "-q"], { cwd: app });
});
afterEach(async () => {
  await Promise.all(books.map((book) => book.close()));
  rmSync(app, { recursive: true, force: true, maxRetries: 5 });
});

describe("an approval of a draft", () => {
  it("reads the app again after the checks", async () => {
    component("draft/chip");
    write("design-review.json", designs(["draft-chip"]));
    const book = open();
    await choose(book, "one");
    await finish(book, "draft-chip");
    const { state, item } = await act(book, {
      type: "approve",
      item: "draft-chip",
    });
    expect(item).toBe("ui-chip");
    expect(state.items["ui-chip"]).toMatchObject({
      status: "approved",
      decisions: ["color"],
      missing: [],
    });
  });
  it.each<[string, () => void, string]>([
    [
      "an option says something else",
      () =>
        write(
          "design-review.json",
          designs(["draft-chip"], { one: "Orange", two: "Green" }),
        ),
      "Choose a design for Color.",
    ],
    [
      "its decision is gone",
      () => write("design-review.json", designs([])),
      "changed during the approval",
    ],
    [
      "design-review.json is broken",
      () => write("design-review.json", "{"),
      "design-review.json",
    ],
    [
      "the app gets a dark theme",
      () =>
        write("design-kit.json", {
          ...config,
          colorSchemes: ["light", "dark"],
        }),
      "Approve 3 more variations.",
    ],
    [
      "a phone gets another size",
      () =>
        write("design-kit.json", {
          ...config,
          review: { breakpoints: { phone: { width: 420, height: 812 } } },
        }),
      "Approve 1 more variation.",
    ],
    [
      "a file that it imports becomes an item",
      () => {
        write(
          "src/helper.stories.tsx",
          'import "./helper";\nexport default {};\n',
        );
        stories.push("src/helper.stories.tsx");
      },
      "helper is not approved.",
    ],
  ])("stops when %s during the checks", async (_, change, error) => {
    write("src/helper.ts", "export const gap = 4;\n");
    component("draft/chip", 'import "../helper";');
    write("design-review.json", designs(["draft-chip"]));
    const book = open();
    await choose(book, "one");
    await finish(book, "draft-chip");
    duringChecks = change;
    const result = await ask(book, { type: "approve", item: "draft-chip" });
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(error),
    });
    expect(exists("src/draft/chip.tsx")).toBe(true);
    expect(exists("src/ui/chip.tsx")).toBe(false);
    expect(exists("design-approvals/ui-chip.json")).toBe(false);
  });
  it("stops when someone deletes its lock during the checks", async () => {
    component("draft/chip");
    const book = open();
    await finish(book, "draft-chip");
    duringChecks = () =>
      rmSync(join(app, ".design-kit/approval-lock"), { recursive: true });
    const result = await ask(book, { type: "approve", item: "draft-chip" });
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(".design-kit/approval-lock"),
    });
    expect(exists("src/draft/chip.tsx")).toBe(true);
    expect(exists("src/ui/chip.tsx")).toBe(false);
    expect(exists("design-approvals/ui-chip.json")).toBe(false);
  });
  it("stops when a decision waits for it under its new id", async () => {
    component("draft/chip");
    write("design-review.json", designs(["ui-chip"]));
    const book = open();
    await finish(book, "draft-chip");
    expect(
      await ask(book, { type: "approve", item: "draft-chip" }),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("Choose a design for Color."),
    });
    expect(exists("src/draft/chip.tsx")).toBe(true);
  });
  it("never approves a planned item that shows the same story file", async () => {
    component("draft/chip");
    write("design-review.json", {
      ...designs([]),
      items: [{ id: "other", name: "Other", versions: { one: "ui-chip" } }],
    });
    const book = open();
    await finish(book, "draft-chip");
    expect(
      await ask(book, { type: "approve", item: "draft-chip" }),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        'does not show src/ui/chip.stories.tsx as "ui-chip"',
      ),
    });
    expect(exists("design-approvals/other.json")).toBe(false);
    expect(exists("src/draft/chip.tsx")).toBe(true);
  });
});
