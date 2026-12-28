/** Approves real drafts, while something else happens during the checks. */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { build } from "vite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { withFilesLock } from "../../src/cli/recover";
import type * as Recover from "../../src/cli/recover";
import type { Diagnostic } from "../../src/core/cli-types";
import type { DesignKitConfig } from "../../src/core/config";
import * as appFunctions from "../../src/review/approvals";
import {
  type AppFiles,
  createReviewBook,
  type ReviewBook,
} from "../../src/review/book";
import type { StudioAction } from "../../src/review/contract";
import { readSettings } from "../../src/review/settings";
import type { SettingsChanges } from "../../src/review/settings-form";
import { createSourceReader } from "../../src/review/sources";
import { type Asked, withPlan, withSeen } from "./review-asked";

/** What the next recoveries say in place of the real one. */
const recovery = vi.hoisted(() => ({ result: null as Diagnostic[] | null }));
vi.mock("../../src/cli/recover", async (load) => {
  const real = await load<typeof Recover>();
  return {
    ...real,
    recoverProject: (folder: string) =>
      recovery.result ?? real.recoverProject(folder),
  };
});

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
/** Runs before each answer of Storybook. It can change the story files. */
let onIndex: () => unknown;
/** By story id. Storybook finds these stories in another file. */
let storyFiles: Record<string, string>;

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
const readIndex = async () => {
  await onIndex();
  const paths = stories.flatMap((path) =>
    [path, path.replace("src/draft/", "src/ui/")].filter(exists).slice(0, 1),
  );
  const found = Object.fromEntries(
    paths.map((path) => [
      `${path.replace(/^src\/|\.stories\.tsx$/g, "").replaceAll("/", "-")}--default`,
      path,
    ]),
  );
  return {
    entries: Object.fromEntries(
      Object.entries({ ...found, ...storyFiles }).map(([id, path]) => [
        id,
        {
          ...{ id, type: "story", importPath: `./${path}`, tags: ["proposed"] },
          title: id.split("--")[0]?.split("-").at(-1) ?? "",
          name: "Default",
        },
      ]),
    ),
  };
};
const files: AppFiles = {
  ...appFunctions,
  createSourceReader,
  planApproval: (options, item) =>
    appFunctions.planApproval(options, item, {
      runCommand: () => ({
        ...{ status: 0, signal: null, stdout: "Ada\n", stderr: "" },
      }),
    }),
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
async function ask(book: ReviewBook, action: Asked<StudioAction>) {
  const state = await book.readState();
  const asked = await withPlan(action, book);
  return book.act(withSeen<StudioAction>(asked, state), reviewer);
}
async function act(book: ReviewBook, action: Asked<StudioAction>) {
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
  onIndex = () => {};
  storyFiles = {};
  recovery.result = null;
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

describe("the events of a damaged approval file", () => {
  it("withdraw no change that only this file has", async () => {
    const item = component("ui/chip");
    write("design-review.json", designs([item]));
    const book = open();
    await choose(book, "one");
    await finish(book, item);
    await act(book, { type: "approve", item });
    await book.close();
    // As in a fresh clone.
    rmSync(join(app, ".design-kit"), { recursive: true });
    const clone = open();
    const { cursor } = await clone.waitForEvents({
      ...{ after: null, milliseconds: 0 },
    });
    const eventsNow = async () => {
      const after = { after: cursor, milliseconds: 0 };
      const { events } = await clone.waitForEvents(after);
      return events.map(({ type }) => type);
    };
    const file = "design-approvals/ui-chip.json";
    const text = readFileSync(join(app, file), "utf8");
    write(file, "{");
    await clone.readState();
    expect(await eventsNow()).toEqual([]);
    write(file, text);
    expect((await clone.readState()).items[item]?.status).toBe("approved");
    expect(await eventsNow()).toEqual([]);
    // A file that is gone says nothing any more.
    rmSync(join(app, file));
    await clone.readState();
    expect(await eventsNow()).toContain("change.withdrawn");
  });
});

describe("the events of a damaged approval file with a newer choice", () => {
  it("withdraw nothing for an older choice of the reviewer", async () => {
    const item = component("ui/chip");
    write("design-review.json", designs([item]));
    const book = open();
    await choose(book, "one");
    await finish(book, item);
    await act(book, { type: "approve", item });
    await book.close();
    const file = "design-approvals/ui-chip.json";
    const approval: unknown = JSON.parse(readFileSync(join(app, file), "utf8"));
    rmSync(join(app, ".design-kit"), { recursive: true });
    rmSync(join(app, file));

    const other = open();
    await choose(other, "two");
    const approvedAt = new Date(Date.now() + 1000).toISOString();
    const text = JSON.stringify(Object.assign({}, approval, { approvedAt }));
    write(file, text);
    await other.readState();
    const { cursor } = await other.waitForEvents({
      ...{ after: null, milliseconds: 0 },
    });
    write(file, "{");
    await other.readState();
    write(file, text);
    await other.readState();
    const { events } = await other.waitForEvents({
      ...{ after: cursor, milliseconds: 0 },
    });
    expect(events).toEqual([]);
  });
});

describe("the list in the Approve dialog", () => {
  const save = (book: ReviewBook, paths: SettingsChanges["paths"]) =>
    book.saveSettings({
      version: readSettings(app).version,
      changes: { paths },
    });
  /** What the reviewer sees when the dialog opens. */
  async function openDialog(book: ReviewBook, item: string) {
    const action = await withPlan({ type: "approve", item } as const, book);
    return withSeen<StudioAction>(action, await book.readState());
  }

  it("has to be the current one when the draft folder changed", async () => {
    write("design-kit.json", {
      ...config,
      paths: { ...config.paths, draft: "src/staging" },
    });
    const item = component("draft/chip");
    const [book, other] = [open(), open()];
    await finish(book, item);
    const seen = await openDialog(book, item);
    expect((await book.planApproval(item))?.files).toHaveLength(1);
    expect((await save(other, { draft: "src/draft" })).kind).toBe("saved");

    expect(await book.act(seen, reviewer)).toMatchObject({
      ok: false,
      error:
        "The list of files that Approve changes for chip changed after you opened it. Look at it again.",
      hasOtherPlan: true,
    });
    expect(exists("src/draft/chip.tsx")).toBe(true);
    expect(exists("design-approvals")).toBe(false);
    // The new list, which the reviewer reads next.
    const { item: moved } = await act(book, { type: "approve", item });
    expect(moved).toBe("ui-chip");
  });

  it("has to be the current one when someone edits the folders by hand", async () => {
    const item = component("draft/chip");
    const book = open();
    await finish(book, item);
    const seen = await openDialog(book, item);
    const { revision } = await book.readState();
    write("design-kit.json", {
      ...config,
      paths: { ...config.paths, ui: "src/changed" },
    });
    expect((await book.readState()).revision).toBe(revision);
    expect(await book.act(seen, reviewer)).toMatchObject({
      ...{ ok: false, hasOtherPlan: true },
    });
    expect(exists("src/draft/chip.tsx")).toBe(true);
    expect(exists("src/changed")).toBe(false);
  });

  it("has to be the current one when another file imports the draft", async () => {
    const item = component("draft/chip");
    const book = open();
    await finish(book, item);
    const seen = await openDialog(book, item);
    write("src/routes/home.tsx", 'import "../draft/chip";\n');
    expect(await book.act(seen, reviewer)).toMatchObject({
      ...{ ok: false, hasOtherPlan: true },
    });
    expect(exists("src/draft/chip.tsx")).toBe(true);
  });

  it("counts until the files move", async () => {
    const item = component("draft/chip");
    const book = createReviewBook({
      ...{ appDir: app, config, readIndex },
      files: {
        ...files,
        runApproval: (options) => {
          // After the book compared the lists.
          write("design-kit.json", {
            ...config,
            paths: { ...config.paths, ui: "src/changed" },
          });
          return files.runApproval(options);
        },
      },
    });
    books.push(book);
    await finish(book, item);
    expect(await ask(book, { type: "approve", item })).toMatchObject({
      ok: false,
      error: expect.stringContaining("Approve would now change other files"),
    });
    expect(exists("src/draft/chip.tsx")).toBe(true);
    expect(exists("src/changed/chip.tsx")).toBe(false);
    expect(exists("design-approvals/changed-chip.json")).toBe(false);
  });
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
      "Approve 6 more variations.",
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
  it.each<[string, () => void, number]>([
    ["keeps the marks of an item that imports the draft", () => {}, 0],
    [
      "drops them when an agent also swaps two folders in that item",
      () => {
        const path = join(app, "src/ui/card.tsx");
        const text = readFileSync(path, "utf8");
        writeFileSync(
          path,
          text
            .replace("../red/", "../?/")
            .replace("../blue/", "../red/")
            .replace("../?/", "../blue/"),
        );
      },
      2,
    ],
  ])("%s", async (_, change, missing) => {
    write("src/red/value.ts", "export const value = 1;\n");
    write("src/blue/value.ts", "export const value = 2;\n");
    component("draft/chip");
    component(
      "ui/card",
      'import "../draft/chip";\nimport { value as a } from "../red/value";\nimport { value as b } from "../blue/value";\nexport const both = [a, b];',
    );
    const book = open();
    await finish(book, "draft-chip");
    await finish(book, "ui-card");
    duringChecks = change;
    const { state } = await act(book, { type: "approve", item: "draft-chip" });
    expect(readFileSync(join(app, "src/ui/card.tsx"), "utf8")).toContain(
      'import "./chip"',
    );
    expect(state.items["ui-card"]?.missing).toHaveLength(missing);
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
  it("approves the component, and not a planned item that shows its story", async () => {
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
      ok: true,
      item: "ui-chip",
      state: {
        items: {
          "ui-chip": { status: "approved" },
          other: { status: "building" },
        },
      },
    });
    expect(exists("design-approvals/ui-chip.json")).toBe(true);
    expect(exists("design-approvals/other.json")).toBe(false);
  });
});

describe("an approval of a draft that was compared with another", () => {
  const special = "src/draft/special.stories.tsx";
  const late = "src/draft/bold.tsx";
  /** Compares Chip with Bold, and leaves only Approve. */
  async function compare(boldCode = ""): Promise<ReviewBook> {
    component("draft/chip");
    component("draft/bold", boldCode);
    write("design-review.json", {
      ...designs(["draft-chip"]),
      items: [
        {
          ...{ id: "draft-chip", name: "Chip" },
          versions: { one: "draft-chip", two: "draft-bold" },
        },
      ],
    });
    const book = open();
    await choose(book, "two");
    await finish(book, "draft-chip");
    return book;
  }
  const expectStopped = async (book: ReviewBook, error: string) => {
    const result = await ask(book, { type: "approve", item: "draft-chip" });
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(error),
    });
    expect(exists("src/draft/chip.tsx")).toBe(true);
    expect(exists("design-approvals/ui-chip.json")).toBe(false);
  };

  it("ends although the promotion changes an import of the other", async () => {
    const book = await compare('import "./chip";');
    const { state } = await act(book, { type: "approve", item: "draft-chip" });
    expect(state.items["ui-chip"]?.status).toBe("approved");
  });
  it.each(["before the click", "while the approval begins"])(
    "is refused when the other changes %s",
    async (when) => {
      const book = await compare('import "./chip";');
      const seen = await book.readState();
      const edit = () => {
        onIndex = () => {};
        write(late, 'import "./chip";\nexport const Bold = () => 1;\n');
      };
      if (when === "before the click") edit();
      else
        onIndex = () => {
          if (exists(".design-kit/approval-lock")) edit();
        };
      const approve = { type: "approve", item: "draft-chip" } as const;
      const result = await book.act(withSeen(approve, seen), reviewer);
      expect(result).toMatchObject({
        ok: false,
        error: "chip changed after you opened it. Look at it again.",
      });
      expect(readFileSync(join(app, late), "utf8")).toContain("=> 1");
      expect(exists("src/draft/chip.tsx")).toBe(true);
      // The page gets the edit, and its answer to the designs is an old one.
      expect(result.state.revision).toBeGreaterThan(seen.revision);
      const decide: Asked<StudioAction> = {
        ...{ type: "decide", decision: "color" },
        choice: { keep: ["one"], as: null, split: {} },
      };
      expect(await book.act(withSeen(decide, seen), reviewer)).toMatchObject({
        ok: false,
        error: "Color changed after you opened it. Look at it again.",
      });
      await act(book, approve);
    },
  );
  it("stops when a new file changes an import of the other at the end", async () => {
    write("src/draft/tone/index.ts", 'export const tone = "Red";\n');
    const book = await compare('import { tone } from "./tone";');
    duringChecks = () => {
      onIndex = () => {
        const isLast =
          exists("src/ui/chip.tsx") &&
          readFileSync(join(app, "design-review.json"), "utf8").includes(
            "ui-chip",
          );
        // This path comes before the folder with the same name.
        if (isLast)
          write("src/draft/tone.ts", 'export const tone = "Green";\n');
      };
    };
    await expectStopped(book, "The design Two changed during the approval.");
  });
  it("stops when the other changes during the checks", async () => {
    const book = await compare();
    duringChecks = () => write(late, "export const Bold = () => 1;\n");
    await expectStopped(book, "The design Two changed during the approval.");
  });
  it("stops when the other changes while Storybook answers last", async () => {
    const book = await compare();
    duringChecks = () => {
      onIndex = () => {
        const isLast =
          exists("src/ui/chip.tsx") &&
          readFileSync(join(app, "design-review.json"), "utf8").includes(
            "ui-chip",
          );
        if (isLast) write(late, "export const Bold = () => 1;\n");
      };
    };
    await expectStopped(book, `${late} changed during the approval.`);
  });
  it("stops when another file has the story of the other now", async () => {
    const book = await compare();
    duringChecks = () => {
      write(special, "export default {};\nexport const Default = {};\n");
      storyFiles = { "draft-bold--default": special };
    };
    await expectStopped(book, "The review of chip changed");
  });
  it("cannot begin while the other has stories in two files", async () => {
    const book = await compare();
    write(special, "export default {};\nexport const Special = {};\n");
    storyFiles = { "draft-bold--special": special };
    await expectStopped(
      book,
      `names "draft-bold" for "two", and its stories are in src/draft/bold.stories.tsx and ${special}.`,
    );
  });
});

describe("an approval of a draft that shares a decision", () => {
  it("stops when a design of the other item is in two files by then", async () => {
    const special = "src/draft/special.stories.tsx";
    component("draft/chip");
    component("ui/badge");
    component("draft/bold");
    write("design-review.json", {
      ...designs(["draft-chip", "ui-badge"]),
      items: [
        {
          ...{ id: "ui-badge", name: "Badge" },
          versions: { one: "ui-badge", two: "draft-bold" },
        },
      ],
    });
    const book = open();
    await choose(book, "two");
    await finish(book, "draft-chip");
    duringChecks = () => {
      write(special, "export default {};\nexport const Special = {};\n");
      storyFiles = { "draft-bold--special": special };
    };
    const during = await ask(book, { type: "approve", item: "draft-chip" });
    const before = await ask(book, { type: "approve", item: "draft-chip" });
    for (const result of [during, before])
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining(
          `its stories are in src/draft/bold.stories.tsx and ${special}`,
        ),
      });
    expect(exists("design-approvals/ui-chip.json")).toBe(false);
    storyFiles = {};
    const { item } = await act(book, { type: "approve", item: "draft-chip" });
    expect(item).toBe("ui-chip");
  });
});

describe("a comment during an approval in another studio", () => {
  const events = () => {
    const text = readFileSync(join(app, ".design-kit/review.json"), "utf8");
    const saved: { events: { type: string; item?: string }[] } =
      JSON.parse(text);
    return saved.events.map(({ type, item }) => `${type} ${item}`);
  };
  it("reports nothing about the approvals that its studio did not read", async () => {
    component("ui/chip");
    component("ui/badge");
    component("draft/tag");
    const other = open();
    await other.waitForEvents({ after: null, milliseconds: 0 });
    const book = open();
    await finish(book, "ui-chip");
    await finish(book, "draft-tag");
    await act(book, { type: "approve", item: "ui-chip" });
    let during: string[] = [];
    duringChecks = async () => {
      const result = await other.act(
        {
          ...{ type: "report-comment", item: "ui-badge" },
          ...{ text: "The label is cut.", severity: "suggestion" },
        },
        { role: "agent", name: "Codex" },
      );
      expect(result.ok).toBe(true);
      during = events();
    };
    await act(book, { type: "approve", item: "draft-tag" });
    // An agent hears about the comment before the approval ends.
    expect(during).toEqual(["item.approved ui-chip", "comment.added ui-badge"]);
    await other.readState();
    expect(events()).toEqual([...during, "item.approved ui-tag"]);
  });
  it.each<[string, boolean, string[]]>([
    ["confirmed", false, ["change.confirmed"]],
    ["sent and confirmed", true, ["feedback.sent", "change.confirmed"]],
  ])("reports a change that is %s meanwhile", async (_, isSent, expected) => {
    component("draft/chip");
    component("ui/badge");
    write("design-review.json", designs(["ui-badge"]));
    const [book, other] = [open(), open()];
    await finish(book, "draft-chip");
    await other.waitForEvents({ after: null, milliseconds: 0 });
    await act(other, {
      ...{ type: "decide", decision: "color" },
      choice: { keep: ["two"], as: null, split: {} },
    });
    duringChecks = async () => {
      if (isSent) await act(other, { type: "send-feedback" });
      await act(other, {
        ...{ type: "confirm-change", decision: "color", isDone: true },
      });
    };
    await act(book, { type: "approve", item: "draft-chip" });
    await other.readState();
    expect(events().map((event) => event.split(" ")[0])).toEqual([
      ...expected,
      "item.approved",
    ]);
  });
  it("reports the first comment of a review once", async () => {
    component("ui/badge");
    const [book, other] = [open(), open()];
    await other.readState();
    await withFilesLock(app, "promote", async () => {
      const result = await other.act(
        {
          ...{ type: "report-comment", item: "ui-badge" },
          ...{ text: "The label is cut.", severity: "suggestion" },
        },
        { role: "agent", name: "Codex" },
      );
      expect(result.ok).toBe(true);
    });
    await other.readState();
    await book.readState();
    expect(events()).toEqual(["comment.added ui-badge"]);
    const { events: found } = await other.waitForEvents({
      ...{ after: 0, milliseconds: 0 },
    });
    expect(found).toHaveLength(1);
  });
  it.each(["approve", "withdraw"] as const)(
    "reports no opposite event when the other one ends %s before the save",
    async (type) => {
      component("ui/chip");
      component("ui/badge");
      const book = open();
      await finish(book, "ui-chip");
      if (type === "withdraw")
        await act(book, { type: "approve", item: "ui-chip" });
      // Runs after the studio read the approvals, and before Storybook answers.
      let afterRead: (() => Promise<unknown>) | null = null;
      let hasRead = () => {};
      const other = createReviewBook({
        ...{ appDir: app, config },
        readIndex: async () => {
          const index = await readIndex();
          const change = afterRead;
          if (change) {
            await new Promise<void>((resolve) => {
              hasRead = resolve;
            });
            afterRead = null;
            await change();
          }
          return index;
        },
        files: {
          ...files,
          readApprovals: async (folder) => {
            const found = await files.readApprovals(folder);
            hasRead();
            return found;
          },
        },
      });
      books.push(other);
      await other.waitForEvents({ after: null, milliseconds: 0 });
      const before = type === "withdraw" ? events() : [];
      afterRead = () => act(book, { type, item: "ui-chip" });
      const result = await other.act(
        {
          ...{ type: "report-comment", item: "ui-badge" },
          ...{ text: "The label is cut.", severity: "suggestion" },
        },
        { role: "agent", name: "Codex" },
      );
      expect(result.ok).toBe(true);
      expect(afterRead).toBeNull();
      // The answer shows the approval as it is now.
      expect(result.state.items["ui-chip"]?.approval === null).toBe(
        type === "withdraw",
      );
      await book.readState();
      await other.readState();
      expect(events()).toEqual([
        ...before,
        `item.${type === "approve" ? "approved" : "withdrawn"} ui-chip`,
        "comment.added ui-badge",
      ]);
    },
  );
});

describe("comments on a draft", () => {
  const comment = (
    severity: "blocking" | "suggestion",
  ): Asked<StudioAction> => ({
    type: "add-comment",
    item: "draft-chip",
    place: {
      ...{ view: "library", item: "draft-chip", story: "default" },
      ...{ design: null, device: "phone", theme: "light", props: {} },
    },
    element: null,
    text: "Rounder.",
    severity,
  });
  it("follow it when the approval moves it", async () => {
    component("draft/chip");
    const book = open();
    await act(book, comment("blocking"));
    const [open_] = (await book.readState()).comments;
    await act(book, {
      type: "resolve-comment",
      comment: open_?.id ?? "",
      isResolved: true,
    });
    await finish(book, "draft-chip");
    // The reviewer can write while the approval runs.
    duringChecks = () => act(book, comment("suggestion"));
    const { state } = await act(book, { type: "approve", item: "draft-chip" });
    expect(state.items["ui-chip"]?.status).toBe("approved");
    expect(state.comments).toMatchObject([
      { number: 1, item: "ui-chip", place: { item: "ui-chip" } },
      { number: 2, item: "ui-chip", place: { item: "ui-chip" } },
    ]);
    await act(book, {
      type: "resolve-comment",
      comment: open_?.id ?? "",
      isResolved: false,
    });
    expect((await book.readState()).items["ui-chip"]?.status).toBe("feedback");
  });
  it("follow it from an old page after a second approval", async () => {
    component("draft/chip");
    const old = open();
    const before = await old.readState();
    const book = open();
    await finish(book, "draft-chip");
    await act(book, { type: "approve", item: "draft-chip" });
    const approveAgain = async (code: string) => {
      write("src/ui/chip.tsx", `export const Chip = () => ${code};\n`);
      await finish(book, "ui-chip");
      await act(book, { type: "approve", item: "ui-chip" });
    };
    await approveAgain("1");
    // Another draft with the old id. Its comments know the first approval.
    component("draft/chip", "// The second one");
    storyFiles = { "ui-chip--default": "src/ui/chip.stories.tsx" };
    await act(book, comment("suggestion"));
    await approveAgain("2");
    await old.act(withSeen(comment("blocking"), before), reviewer);
    const state = await open().readState();
    expect(state.comments.map(({ item }) => item)).toEqual([
      "draft-chip",
      "ui-chip",
    ]);
    expect(state.items["ui-chip"]?.status).toBe("feedback");
  });
  it.each<[string, () => () => void]>([
    [
      "Storybook does not list that one",
      () => {
        stories = [];
        return () => stories.push("src/ui/tag.stories.tsx");
      },
    ],
    [
      "its approval cannot be read",
      () => {
        const file = join(app, "design-approvals/ui-tag.json");
        const text = readFileSync(file, "utf8");
        writeFileSync(file, "{");
        return () => writeFileSync(file, text);
      },
    ],
  ])("wait for an earlier draft with its id while %s", async (_, hide) => {
    component("draft/chip");
    const first = open();
    await act(first, comment("suggestion"));
    await act(first, { type: "send-feedback" });
    // As after a pull: someone else moved this draft to another name.
    component("ui/tag");
    const elsewhere = open();
    await finish(elsewhere, "ui-tag");
    const { state } = await act(elsewhere, { type: "approve", item: "ui-tag" });
    expect(state.items["ui-tag"]?.status).toBe("approved");
    const file = join(app, "design-approvals/ui-tag.json");
    const approval: object = JSON.parse(readFileSync(file, "utf8"));
    write("design-approvals/ui-tag.json", {
      ...approval,
      movedFrom: "draft-chip",
    });
    rmSync(join(app, "src/draft/chip.tsx"));
    rmSync(join(app, "src/draft/chip.stories.tsx"));
    const show = hide();
    component("draft/chip", "// The second one");
    const book = open();
    await act(book, comment("suggestion"));
    await finish(book, "draft-chip");
    await act(book, { type: "approve", item: "draft-chip" });
    const items = async (from: ReviewBook) =>
      (await from.readState()).comments.map(({ item }) => item);
    expect(await items(book)).toEqual(["draft-chip", "ui-chip"]);
    const saved = readFileSync(join(app, ".design-kit/review.json"), "utf8");
    const { events }: { events: { type: string; item?: string }[] } =
      JSON.parse(saved);
    expect(events.find(({ type }) => type === "feedback.sent")?.item).toBe(
      "draft-chip",
    );
    show();
    expect(await items(open())).toEqual(["ui-tag", "ui-chip"]);
  });
  it("follow it when it replaces an approval that cannot be read", async () => {
    component("draft/chip");
    write("design-approvals/ui-chip.json", "{");
    const book = open();
    await act(book, comment("suggestion"));
    await finish(book, "draft-chip");
    const { state } = await act(book, { type: "approve", item: "draft-chip" });
    expect(state.comments.map(({ item }) => item)).toEqual(["ui-chip"]);
    expect(state.items["ui-chip"]?.status).toBe("approved");
  });
  it("stop the approval when they arrive during the checks", async () => {
    component("draft/chip");
    const book = open();
    await finish(book, "draft-chip");
    duringChecks = () => act(book, comment("blocking"));
    const result = await ask(book, { type: "approve", item: "draft-chip" });
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("Resolve comment 1."),
    });
    expect(exists("src/draft/chip.tsx")).toBe(true);
    expect(result.state.comments).toHaveLength(1);
    expect(result.state.items["draft-chip"]?.status).toBe("feedback");
  });
});

describe("a studio that is killed during an approval", () => {
  let folder: string;
  /** Approves a draft, and stops for ever when the files have moved. */
  const source = `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import * as approvals from ${JSON.stringify(resolve("src/review/approvals.ts"))};
    import { createReviewBook } from ${JSON.stringify(resolve("src/review/book.ts"))};
    import { createSourceReader } from ${JSON.stringify(resolve("src/review/sources.ts"))};
    const [appDir, item, index, reached] = process.argv.slice(2);
    const runCommand = async (command) => {
      if (command === "git")
        return { status: 0, signal: null, stdout: "Ada\\n", stderr: "" };
      writeFileSync(reached, "");
      return new Promise(() => setInterval(() => {}, 1000));
    };
    const book = createReviewBook({
      appDir,
      config: JSON.parse(readFileSync(appDir + "/design-kit.json", "utf8")),
      readIndex: async () => JSON.parse(index),
      files: {
        ...approvals,
        createSourceReader,
        planApproval: (options, item) =>
          approvals.planApproval(options, item, {
            runCommand: () => ({ status: 0, signal: null, stdout: "Ada\\n", stderr: "" }),
          }),
        runApproval: (options) => approvals.runApproval(options, { runCommand }),
      },
    });
    const { items } = await book.readState();
    const { version: plan } = await book.planApproval(item);
    const result = await book.act(
      { type: "approve", item, source: items[item].source, plan },
      { role: "reviewer" },
    );
    console.error(result.error);
    process.exit(1);
  `;
  beforeAll(async () => {
    // Below node_modules, so that the program finds the packages.
    const cache = resolve("node_modules/.cache");
    mkdirSync(cache, { recursive: true });
    folder = mkdtempSync(join(cache, "design-kit-studio-"));
    writeFileSync(join(folder, "studio.ts"), source);
    await build({
      configFile: false,
      logLevel: "silent",
      build: {
        ssr: join(folder, "studio.ts"),
        outDir: folder,
        emptyOutDir: false,
        rolldownOptions: { output: { entryFileNames: "studio.mjs" } },
      },
    });
  }, 30_000);
  let child: ChildProcess | null = null;
  afterEach(() => {
    child?.kill("SIGKILL");
    child = null;
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  /** The app is as the killed studio leaves it: the draft has moved. */
  async function killDuring(item: string, whileItRuns: () => Promise<void>) {
    const reached = join(app, ".design-kit/reached");
    const studio = spawn(
      process.execPath,
      [
        join(folder, "studio.mjs"),
        app,
        item,
        JSON.stringify(await readIndex()),
        reached,
      ],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
    child = studio;
    const exited = new Promise((done) => studio.once("exit", done));
    while (!existsSync(reached)) {
      if (studio.exitCode !== null) throw new Error("The studio stopped.");
      await new Promise((done) => setTimeout(done, 20));
    }
    await whileItRuns();
    studio.kill("SIGKILL");
    await exited;
    expect(exists("src/draft/chip.tsx")).toBe(false);
    expect(exists("src/ui/chip.tsx")).toBe(true);
  }

  it("leaves no half moved draft to the studio that goes on", async () => {
    component("draft/chip");
    const book = open();
    await finish(book, "draft-chip");
    const before = await book.readState();
    await killDuring("draft-chip", async () => {
      const during = await book.readState();
      expect(during.approving?.item).toBe("draft-chip");
      expect(during.items).toEqual(before.items);
      // The other one still runs, so its files stay where they are.
      expect(exists("src/ui/chip.tsx")).toBe(true);
    });
    const after = await book.readState();
    expect(exists("src/draft/chip.tsx")).toBe(true);
    expect(exists("src/ui/chip.tsx")).toBe(false);
    expect(after.approving).toBeNull();
    expect(after.items).toEqual(before.items);
    expect(after.problems).toEqual([
      expect.stringContaining("src/draft/chip.tsx"),
    ]);
  });
  it("is undone before the next approval", async () => {
    component("draft/chip");
    const book = open();
    await finish(book, "draft-chip");
    const { items } = await book.readState();
    const plan = (await book.planApproval("draft-chip"))?.version ?? "";
    await killDuring("draft-chip", () => Promise.resolve());
    const { source } = items["draft-chip"] ?? { source: "" };
    const approve = {
      ...({ type: "approve", item: "draft-chip" } as const),
      ...{ source, plan },
    };
    expect(await book.act(approve, reviewer)).toMatchObject({
      ok: true,
      item: "ui-chip",
      state: { items: { "ui-chip": { status: "approved" } } },
    });
    expect(exists("design-approvals/ui-chip.json")).toBe(true);
  });
  it("blocks every action while its files cannot be put back", async () => {
    component("ui/chip");
    write("design-review.json", designs(["ui-chip"]));
    const book = open();
    await choose(book, "one");
    await finish(book, "ui-chip");
    await act(book, { type: "approve", item: "ui-chip" });
    const before = await book.readState();
    recovery.result = [
      {
        id: "recovery.failed",
        severity: "error",
        message: "The original is damaged.",
        fix: "Compare the files.",
      },
    ];
    const error = "The original is damaged. Compare the files.";
    // Nobody shows the half moved files as the app.
    write("src/ui/chip.tsx", "");
    const during = await book.readState();
    expect(during.problems).toEqual([error]);
    expect(during.items).toEqual(before.items);
    expect(await book.planApproval("ui-chip")).toEqual({
      files: [],
      problem: error,
      version: "",
    });
    for (const action of [
      { type: "decide", decision: "color", choice: null },
      { type: "report-checks", item: "ui-chip", results: [] },
      { type: "approve", item: "ui-chip" },
      { type: "withdraw", item: "ui-chip" },
    ] satisfies Asked<StudioAction>[])
      expect(await ask(book, action), action.type).toMatchObject({
        ok: false,
        error,
      });
    recovery.result = null;
    const after = await book.readState();
    expect(after.problems).toEqual([]);
    expect(after.items["ui-chip"]?.status).toBe("outdated");
  });
});
