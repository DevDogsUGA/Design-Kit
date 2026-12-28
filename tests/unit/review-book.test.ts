import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DesignKitConfig } from "../../src/core/config";
import type { BookAction } from "../../src/review/actions";
import type { CommentPlace } from "../../src/review/comments";
import {
  FileTransaction,
  type RunCommand,
  runCommand,
} from "../../src/core/transaction";
import { recoverFiles } from "../../src/core/recovery";
import { type FileChange, hashSource } from "../../src/review/approval-file";
import * as appFunctions from "../../src/review/approvals";
import {
  type Actor,
  type AppFiles,
  createReviewBook,
  type ReviewBook,
} from "../../src/review/book";
import type {
  ApprovalFile,
  ReviewState,
  VariationKey,
} from "../../src/review/contract";
import { takeLock } from "../../src/review/lock";
import { mergeDevices } from "../../src/review/project";
import type { SavedReview } from "../../src/review/rules";
import { readSettings } from "../../src/review/settings";
import { createSourceReader } from "../../src/review/sources";
import { createReviewStore, parseSaved } from "../../src/review/store";
import { type Asked, withPlan, withSeen } from "./review-asked";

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
const keys: VariationKey[] = [
  "default/desktop/light",
  "default/tablet/light",
  "default/phone/light",
];

let app: string;
let index: Record<string, unknown>;
let isStorybookBroken: boolean;
/** What the next approval does. */
let approve: AppFiles["runApproval"];
let books: ReviewBook[];

const write = (path: string, text: string) => {
  mkdirSync(dirname(join(app, path)), { recursive: true });
  writeFileSync(join(app, path), text);
};
const read = (path: string) => readFileSync(join(app, path), "utf8");
const entry = (id: string, title: string, importPath: string) => ({
  [`${id}--default`]: {
    id: `${id}--default`,
    type: "story",
    title,
    name: "Default",
    importPath,
    tags: ["proposed"],
  },
});

/** A component and its story, with their text in place of a hash. */
const readPair = (story: string) =>
  Object.fromEntries(
    [story, story.replace(".stories", "")].flatMap((path) =>
      existsSync(join(app, path)) ? [[path, read(path)]] : [],
    ),
  );

/** Reads two files for each item. A Card uses the Button. */
const files: AppFiles = {
  createSourceReader: () => ({
    read: (items) =>
      Promise.resolve(
        Object.fromEntries(
          items.map(({ id, file }) => [
            id,
            { files: readPair(file), uses: id === "card" ? ["button"] : [] },
          ]),
        ),
      ),
  }),
  readApprovals: () => {
    let names: string[] = [];
    try {
      names = readdirSync(join(app, "design-approvals"));
    } catch {
      // No item is approved yet.
    }
    const unread: string[] = [];
    const contents = new Map<string, Buffer>();
    const all = names.flatMap((name): [string, ApprovalFile][] => {
      const id = name.replace(".json", "");
      try {
        const text = read(`design-approvals/${name}`);
        contents.set(`design-approvals/${name}`, Buffer.from(text));
        return [[id, JSON.parse(text) as ApprovalFile]];
      } catch {
        unread.push(id);
        return [];
      }
    });
    return Promise.resolve({
      approvals: Object.fromEntries(
        all.filter(([, { reviewed }]) => reviewed !== false),
      ),
      promoted: all.flatMap(([, one]) => (one.reviewed === false ? [one] : [])),
      ...{ contents, unread, problems: [] },
    });
  },
  planApproval: (_, item) =>
    Promise.resolve({
      files: [{ path: `design-approvals/${item.id}.json`, change: "create" }],
      problem: null,
    }),
  runApproval: (options) => approve(options),
  planWithdrawal: (_, __, { item }) =>
    Promise.resolve({
      files: [{ path: `design-approvals/${item}.json`, change: "delete" }],
      ...{ problem: null, version: "p" },
    }),
  removeApproval: async (_, __, { item }, ___, beforeCommit) => {
    try {
      await beforeCommit([]);
    } catch (error) {
      return String(error);
    }
    rmSync(join(app, `design-approvals/${item}.json`));
    return null;
  },
};
const writeApproval: AppFiles["runApproval"] = async ({
  item,
  record,
  confirm,
}) => {
  const approval: ApprovalFile = {
    schemaVersion: 1,
    item: item.id,
    name: item.name,
    proposedBy: "Ada",
    approvedAt: new Date().toISOString(),
    ...record,
    storyFile: item.file,
    files: readPair(item.file),
  };
  const problem = await confirm(approval, []);
  if (problem) return { ok: false, error: problem };
  write(`design-approvals/${item.id}.json`, JSON.stringify(approval));
  return { ok: true, item: item.id, approval, changes: [] };
};

/** An approval that covers everything, as someone else would commit it. */
const approvalOf = (item: string): ApprovalFile => ({
  ...{ schemaVersion: 1, item, name: item, proposedBy: "Ada" },
  approvedAt: "2026-01-10T10:00:00.000Z",
  ...{ decisions: [], variations: keys, devices: mergeDevices(), waived: [] },
  files: readPair(`src/ui/${item}.stories.tsx`),
});

function open(appFiles: AppFiles | undefined = files): ReviewBook {
  const book = createReviewBook({
    appDir: app,
    config,
    readIndex: () =>
      isStorybookBroken
        ? Promise.reject(new Error("Storybook returned HTTP 500."))
        : Promise.resolve({ entries: index }),
    files: appFiles,
  });
  books.push(book);
  return book;
}
async function ask(
  book: ReviewBook,
  action: Asked<BookAction>,
  actor: Actor = reviewer,
) {
  const state = await book.readState();
  const asked = await withPlan(action, book);
  return book.act(withSeen<BookAction>(asked, state), actor);
}
async function act(book: ReviewBook, action: Asked<BookAction>) {
  const result = await ask(book, action);
  if (!result.ok) throw new Error(result.error);
  return result;
}
/** Approves and checks every variation, so that only Approve is left. */
async function finish(book: ReviewBook, item: string) {
  await act(book, {
    type: "mark-variations",
    item,
    variations: keys,
    isApproved: true,
  });
  await act(book, {
    type: "report-checks",
    item,
    results: keys.map((variation) => ({ variation, issues: [] })),
  });
}
/** An approval that waits until the test lets it go on. */
function holdApproval(run: AppFiles["runApproval"] = writeApproval) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let begin = () => {};
  const begun = new Promise<void>((resolve) => {
    begin = resolve;
  });
  approve = async (options) => {
    options.onStep("Running the story tests");
    begin();
    await held;
    return run(options);
  };
  return { begun, release };
}
const statusOf = ({ items }: ReviewState, id: string) => items[id]?.status;
const textsOf = ({ items }: ReviewState, id: string) =>
  items[id]?.missing.map(({ text }) => text);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Another studio writes. It has the lock, so every other one waits. */
async function holdReview() {
  const lock = await takeLock(join(app, ".design-kit/review-lock"));
  if (!lock) throw new Error("The review has a lock already.");
  return lock;
}
const savedText = () => read(".design-kit/review.json");

beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), "design-kit-book-"));
  books = [];
  isStorybookBroken = false;
  approve = writeApproval;
  index = {
    ...entry("button", "Button", "./src/ui/button.stories.tsx"),
    ...entry("card", "Card", "./src/components/card.stories.tsx"),
  };
  write("design-kit.json", JSON.stringify(config));
  write("src/ui/button.tsx", "1");
  write("src/ui/button.stories.tsx", "1");
  write("src/components/card.tsx", "1");
  write("src/components/card.stories.tsx", "1");
  execFileSync("git", ["init", "-q"], { cwd: app });
  execFileSync("git", ["config", "user.name", "Ada Lovelace"], { cwd: app });
});
afterEach(async () => {
  await Promise.all(books.map((book) => book.close()));
  rmSync(app, { recursive: true, force: true, maxRetries: 5 });
});

describe("the state", () => {
  it("has the reviewer's name from Git, and every item", async () => {
    const book = open();
    const state = await book.readState();
    expect(state).toMatchObject({
      reviewer: "Ada Lovelace",
      approving: null,
      problems: [],
    });
    const { items } = (await book.readState()).project;
    expect(Object.keys(state.items).sort()).toEqual(
      items.map(({ id }) => id).sort(),
    );
    expect(state.items.card).toMatchObject({
      status: "waiting",
      uses: ["button"],
    });
  });
  it("needs every variation again when its story file changed", async () => {
    const book = open();
    await finish(book, "button");
    expect(statusOf(await book.readState(), "button")).toBe("ready");
    write("src/ui/button.stories.tsx", "Another picture.");
    expect(textsOf(await book.readState(), "button")).toEqual([
      "Approve 3 more variations.",
      "Check 3 more variations.",
    ]);
    expect(await ask(book, { type: "approve", item: "button" })).toMatchObject({
      ok: false,
    });
    write("src/ui/button.stories.tsx", "1");
    expect(textsOf(await book.readState(), "button")).toEqual([]);
  });
  it("gets a new revision only when a file or the review changed", async () => {
    const book = open();
    let last = (await book.readState()).revision;
    expect((await book.readState()).revision).toBe(last);
    const changes: [string, () => unknown][] = [
      ["a source file", () => write("src/ui/button.tsx", "22")],
      ["a story file", () => write("src/ui/button.stories.tsx", "22")],
      [
        "an approval file",
        () =>
          write(
            "design-approvals/button.json",
            JSON.stringify({
              proposedBy: "Ada",
              approvedAt: "2026-01-01T00:00:00.000Z",
              decisions: [],
              variations: keys,
              devices: mergeDevices(),
              waived: [],
              files: { "src/ui/button.tsx": "22" },
            }),
          ),
      ],
      ["design-review.json", () => write("design-review.json", "{")],
      [
        "a device size",
        () =>
          write(
            "design-kit.json",
            JSON.stringify({
              ...config,
              review: { breakpoints: { phone: { width: 420, height: 812 } } },
            }),
          ),
      ],
      ["an action of another studio", () => finish(open(), "card")],
    ];
    for (const [name, change] of changes) {
      await change();
      const { revision: next, project } = await book.readState();
      if (name === "a device size")
        expect(project.devices.phone.width).toBe(420);
      expect(next, name).toBeGreaterThan(last);
      expect((await book.readState()).revision, name).toBe(next);
      last = next;
    }
  });
  it("never repeats a revision after a restart", async () => {
    const before = await open().readState();
    await new Promise((resolve) => setTimeout(resolve, 5));
    write("src/ui/button.tsx", "22");
    expect((await open().readState()).revision).toBeGreaterThan(
      before.revision,
    );
  });
  it("follows design-review.json, and approves nothing while it is broken", async () => {
    const book = open();
    await finish(book, "button");
    write("design-review.json", "{");
    const broken = await book.readState();
    expect(broken.problems[0]).toContain("not valid JSON");
    const refused = await ask(book, { type: "approve", item: "button" });
    expect(refused).toMatchObject({
      ok: false,
      error: "Button is not ready. Fix the errors in design-review.json.",
    });
    write(
      "design-review.json",
      JSON.stringify({
        schemaVersion: 1,
        designs: [{ id: "orbit", name: "Orbit" }],
        items: [],
        decisions: [
          {
            id: "shape",
            name: "Shape",
            items: ["button", "gone"],
            options: { orbit: "Round" },
          },
        ],
      }),
    );
    const state = await book.readState();
    expect(statusOf(state, "button")).toBe("decide");
    expect(state.problems).toEqual([expect.stringContaining('"gone"')]);
  });
  it("blocks an item while its decision names an unknown design", async () => {
    const book = open();
    await finish(book, "button");
    write(
      "design-review.json",
      JSON.stringify({
        schemaVersion: 1,
        designs: [{ id: "blue", name: "Blue" }],
        items: [],
        decisions: [
          {
            id: "color",
            name: "Color",
            items: ["button"],
            options: { red: "Red" },
          },
        ],
      }),
    );
    const problem =
      'In design-review.json, the decision "color" has an option for "red", which is not in designs. Add the design or remove the option.';
    const refused = await ask(book, { type: "approve", item: "button" });
    expect(refused).toMatchObject({
      ok: false,
      error: `Button is not ready. ${problem}`,
    });
    expect(refused.state.problems).toEqual([problem]);
  });
  it("needs the variations of a theme that the app gets later", async () => {
    write(
      "design-kit.json",
      JSON.stringify({ ...config, colorSchemes: undefined }),
    );
    write("src/app.css", ":root { --background: #fff; }");
    const book = open();
    await finish(book, "button");
    expect(textsOf(await book.readState(), "button")).toEqual([]);
    expect((await book.readState()).project.colorSchemes).toEqual(["light"]);
    write(
      "src/app.css",
      ":root { --background: #fff; }\n.dark { --background: #000; }",
    );
    // Until now, no preview got a theme. So the old marks and results say nothing.
    expect(textsOf(await book.readState(), "button")).toEqual([
      "Approve 6 more variations.",
      "Check 6 more variations.",
    ]);
    expect((await book.readState()).project.colorSchemes).toEqual([
      "light",
      "dark",
    ]);
  });
  it("follows design-kit.json, and keeps the last one while it is broken", async () => {
    const book = open();
    const groupOf = async () =>
      (await book.readState()).project.items.find(({ id }) => id === "card")
        ?.group;
    expect(await groupOf()).toBe("Components");
    write(
      "design-kit.json",
      JSON.stringify({
        ...config,
        paths: { ...config.paths, routes: "src/components", components: "x" },
      }),
    );
    expect(await groupOf()).toBe("Pages");
    write(
      "design-kit.json",
      JSON.stringify({
        ...config,
        paths: { ...config.paths, routes: "src/components", components: "x" },
        review: { breakpoints: { phone: { width: 400, height: 900 } } },
      }),
    );
    const { devices } = (await book.readState()).project;
    expect(devices).toMatchObject({
      desktop: { width: 1280, height: 800 },
      phone: { width: 400, height: 900 },
    });
    write("design-kit.json", "{}");
    expect(await groupOf()).toBe("Pages");
    expect((await book.readState()).problems[0]).toContain("design-kit.json");
  });
});

describe("two studios of one app", () => {
  it("keep each other's changes", async () => {
    const [one, two] = [open(), open()];
    await Promise.all([one.readState(), two.readState()]);
    await Promise.all(
      keys.flatMap((variation) => [
        act(one, {
          type: "mark-variations",
          item: "button",
          variations: [variation],
          isApproved: true,
        }),
        act(two, {
          type: "report-checks",
          item: "button",
          results: [{ variation, issues: [] }],
        }),
      ]),
    );
    for (const book of [one, two])
      expect((await book.readState()).items.button?.missing).toEqual([]);
  });
  it("run one approval at a time", async () => {
    const [one, two] = [open(), open()];
    await finish(one, "button");
    const { begun, release } = holdApproval();
    const first = ask(one, { type: "approve", item: "button" });
    await begun;
    expect(await ask(two, { type: "approve", item: "button" })).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        "The approval of Button is running in another studio.",
      ),
    });
    release();
    expect((await first).ok).toBe(true);
    expect(statusOf(await two.readState(), "button")).toBe("approved");
  });
  it("refuse a change to the item that the other one approves", async () => {
    const [one, two] = [open(), open()];
    await finish(one, "button");
    await two.readState();
    const { begun, release } = holdApproval();
    const running = ask(one, { type: "approve", item: "button" });
    await begun;
    // A real approval runs the code of promote.
    const lock = await takeLock(
      join(app, ".design-kit/files-lock"),
      "\npromote",
    );
    // The files move, and the other studio keeps what it showed before.
    write("src/ui/button.tsx", "moving");
    const during = await two.readState();
    expect(during.approving).toEqual({
      item: "button",
      step: "Running in another studio",
    });
    expect(during.problems).toEqual([]);
    expect(textsOf(during, "button")).toEqual([]);
    const refused: Asked<BookAction>[] = [
      {
        type: "mark-variations",
        item: "button",
        variations: keys,
        isApproved: false,
      },
      {
        type: "report-checks",
        item: "button",
        results: [
          {
            variation: "default/phone/light",
            issues: [{ rule: "play", text: "x" }],
          },
        ],
      },
      {
        type: "waive",
        item: "button",
        story: "default",
        rule: "x",
        isWaived: true,
      },
      { type: "withdraw", item: "button" },
    ];
    for (const action of refused)
      expect(await ask(two, action), action.type).toMatchObject({
        ok: false,
        error: expect.stringContaining("The approval of Button is running"),
      });
    expect(await two.planApproval("card")).toMatchObject({
      problem: expect.stringContaining("is running"),
    });
    await act(two, {
      type: "mark-variations",
      item: "card",
      variations: ["default/phone/light"],
      isApproved: true,
    });
    write("src/ui/button.tsx", "1");
    await lock?.release();
    release();
    const { ok, state } = await running;
    expect([ok, statusOf(state, "button")]).toEqual([true, "approved"]);
    const after = await two.readState();
    expect([after.approving, statusOf(after, "button")]).toEqual([
      null,
      "approved",
    ]);
  });
  it("see an action that the other one accepted before the approval", async () => {
    const book = open();
    await finish(book, "button");
    approve = () => Promise.reject(new Error("It must not run."));
    const lock = await holdReview();
    const running = ask(book, { type: "approve", item: "button" });
    while (!existsSync(join(app, ".design-kit/approval-lock"))) await pause(5);
    await pause(100);
    const saved = JSON.parse(savedText()) as SavedReview;
    write(
      ".design-kit/review.json",
      JSON.stringify({ ...saved, approved: {} }),
    );
    await lock.release();
    expect(await running).toMatchObject({
      ok: false,
      error: "Button is not ready. Approve 3 more variations.",
      state: { approving: null },
    });
    expect(existsSync(join(app, ".design-kit/approval-lock"))).toBe(false);
  });
  it.each<[string, (saved: SavedReview) => SavedReview, string]>([
    [
      "is not ready any more",
      (saved) => ({ ...saved, approved: {} }),
      "Button is not ready. Approve 3 more variations.",
    ],
    [
      "has another waiver",
      (saved) => ({
        ...saved,
        waived: {
          button: { rules: [{ story: "default", rule: "x" }], at: Date.now() },
        },
      }),
      "The review of Button changed during the approval. Look at it again.",
    ],
  ])("approve nothing that %s at the end", async (_, change, error) => {
    const book = open();
    await finish(book, "button");
    approve = async (options) => {
      await createReviewStore(app).update(change);
      return writeApproval(options);
    };
    const result = await ask(book, { type: "approve", item: "button" });
    expect(result).toMatchObject({ ok: false, error });
    expect(result.state.items.button?.approval).toBeNull();
  });
});

describe("a change to the designs at the end", () => {
  type Shown = Record<string, Record<string, string>>;
  const show = (versions: Shown) =>
    write(
      "design-review.json",
      JSON.stringify({
        schemaVersion: 1,
        designs: [
          { id: "a", name: "A" },
          { id: "b", name: "B" },
        ],
        items: Object.entries(versions).map(([id, versions]) => ({
          id,
          name: id === "button" ? "Button" : "Card",
          versions,
        })),
        decisions: [
          {
            id: "shape",
            name: "Shape",
            items: ["button", "card"],
            options: { a: "Round", b: "Square" },
          },
        ],
      }),
    );
  it.each<[string, Shown, Shown]>([
    [
      "two designs swap their stories",
      { button: { a: "button", b: "card" }, card: {} },
      { button: { a: "card", b: "button" }, card: {} },
    ],
    [
      "another item gets the designs",
      { button: { a: "button", b: "card" }, card: {} },
      { button: {}, card: { a: "button", b: "card" } },
    ],
  ])("refuses the approval when %s", async (_, before, after) => {
    show(before);
    const book = open();
    await act(book, {
      type: "decide",
      decision: "shape",
      choice: { keep: ["a"], as: null, split: {} },
    });
    await act(book, {
      type: "confirm-change",
      decision: "shape",
      isDone: true,
    });
    await finish(book, "button");
    approve = (options) => {
      show(after);
      return writeApproval(options);
    };
    expect(await ask(book, { type: "approve", item: "button" })).toMatchObject({
      ok: false,
      error:
        "The review of Button changed during the approval. Look at it again.",
    });
    show(before);
    approve = writeApproval;
    expect(await ask(book, { type: "approve", item: "button" })).toMatchObject({
      ok: true,
    });
  });
  it("refuses the approval when someone edits a compared design", async () => {
    index = {
      ...index,
      ...entry("bold", "Bold", "./src/draft/bold.stories.tsx"),
    };
    write("src/draft/bold.stories.tsx", "1");
    show({ button: { a: "button", b: "bold" }, card: {} });
    const book = open();
    expect((await book.readState()).items.bold).toBeUndefined();
    await act(book, {
      type: "decide",
      decision: "shape",
      choice: { keep: ["a"], as: null, split: {} },
    });
    await act(book, {
      type: "confirm-change",
      decision: "shape",
      isDone: true,
    });
    await finish(book, "button");
    approve = (options) => {
      write("src/draft/bold.stories.tsx", "2");
      return writeApproval(options);
    };
    expect(await ask(book, { type: "approve", item: "button" })).toMatchObject({
      ok: false,
      error:
        "The design B changed during the approval. Compare the designs again.",
    });
    approve = writeApproval;
    expect(await ask(book, { type: "approve", item: "button" })).toMatchObject({
      ok: true,
    });
  });
  it("lets nobody wait for a plan that shows a component of the app", async () => {
    write(
      "design-review.json",
      JSON.stringify({
        schemaVersion: 1,
        designs: [{ id: "a", name: "A" }],
        items: [{ id: "chip", name: "Chip", versions: { a: "button" } }],
        decisions: [],
      }),
    );
    const book = open({
      ...files,
      createSourceReader: () => ({
        // As the reader does for two items with one story file.
        read: (items) =>
          Promise.resolve(
            Object.fromEntries(
              items.map(({ id, file }) => [
                id,
                {
                  files: readPair(file),
                  uses: id === "card" ? ["button", "chip"] : [],
                },
              ]),
            ),
          ),
      }),
    });
    const { project, items } = await book.readState();
    expect(project.items.map(({ id }) => id).sort()).toEqual([
      ...["button", "card", "chip"],
    ]);
    expect(items.card?.uses).toEqual(["button"]);
  });
});

describe("an answer about something that changed since then", () => {
  it("is refused as a whole, and changes nothing", async () => {
    const book = open();
    await finish(book, "button");
    const source = (await book.readState()).items.button?.source ?? "";
    const before = savedText();
    write("src/ui/button.tsx", "22");
    approve = () => Promise.reject(new Error("It must not run."));
    const late: BookAction[] = [
      {
        type: "mark-variations",
        item: "button",
        source,
        variations: keys,
        isApproved: true,
      },
      {
        type: "report-checks",
        item: "button",
        source,
        results: keys.map((variation) => ({ variation, issues: [] })),
      },
      {
        type: "waive",
        item: "button",
        source,
        story: "default",
        rule: "x",
        isWaived: true,
      },
      { type: "approve", item: "button", source, plan: "p" },
    ];
    for (const action of late)
      expect(await book.act(action, reviewer), action.type).toMatchObject({
        ok: false,
        error: "Button changed after you opened it. Look at it again.",
      });
    expect(savedText()).toBe(before);
  });
  it("is also refused when it changed while the action waited", async () => {
    write(
      "design-review.json",
      JSON.stringify({
        schemaVersion: 1,
        designs: [
          { id: "a", name: "A" },
          { id: "b", name: "B" },
        ],
        items: [],
        decisions: [
          {
            id: "shape",
            name: "Shape",
            items: ["button"],
            options: { a: "Round", b: "Square" },
          },
        ],
      }),
    );
    const book = open();
    const choose = async (design: string) => {
      await act(book, {
        type: "decide",
        decision: "shape",
        choice: { keep: [design], as: null, split: {} },
      });
      await act(book, {
        type: "confirm-change",
        decision: "shape",
        isDone: true,
      });
      return savedText();
    };
    const second = await choose("b");
    const first = await choose("a");
    expect(first).not.toBe(second);
    const lock = await holdReview();
    const waiting = ask(book, {
      type: "mark-variations",
      item: "button",
      variations: keys,
      isApproved: true,
    });
    await pause(150);
    write(".design-kit/review.json", second);
    await lock.release();
    expect(await waiting).toMatchObject({
      ok: false,
      error: "Button changed after you opened it. Look at it again.",
    });
    expect(savedText()).toBe(second);
  });
});

describe("approve", () => {
  it("gives the approval every item, and what the reviewer looked at", async () => {
    const book = open();
    await finish(book, "button");
    const given: Parameters<AppFiles["runApproval"]>[0][] = [];
    approve = (options) => {
      given.push(options);
      return writeApproval(options);
    };
    await act(book, { type: "approve", item: "button" });
    expect(given[0]?.items?.map(({ id }) => id).sort()).toEqual([
      "button",
      "card",
    ]);
    expect(given[0]?.reviewed).toEqual({
      "src/ui/button.stories.tsx": "1",
      "src/ui/button.tsx": "1",
    });
    expect(given[0]?.record.devices).toEqual(mergeDevices());
  });
  it("needs a complete review", async () => {
    const book = open();
    approve = () => Promise.reject(new Error("It must not run."));
    expect(await ask(book, { type: "approve", item: "button" })).toMatchObject({
      ok: false,
      error:
        "Button is not ready. Approve 3 more variations. Check 3 more variations.",
    });
    expect(await ask(book, { type: "approve", item: "x" })).toMatchObject({
      ok: false,
      error: 'There is no item "x".',
    });
  });
  it("answers other requests while it runs", async () => {
    const book = open();
    await finish(book, "button");
    const { begun, release } = holdApproval();
    const running = ask(book, { type: "approve", item: "button" });
    await begun;
    // The files move and Storybook has an error, but the state stays as it was.
    isStorybookBroken = true;
    write("src/ui/button.tsx", "moving");
    const during = await book.readState();
    expect(during.approving).toEqual({
      item: "button",
      step: "Running the story tests",
    });
    expect(during.items.button?.missing).toEqual([]);
    expect(await book.planApproval("card")).toMatchObject({
      problem: expect.stringContaining("is running"),
    });
    const { state } = await act(book, {
      type: "mark-variations",
      item: "card",
      variations: ["default/phone/light"],
      isApproved: true,
    });
    expect(state.items.card?.missing.map(({ text }) => text)).toContain(
      "Approve 2 more variations.",
    );
    const refused: Asked<BookAction>[] = [
      { type: "approve", item: "card" },
      { type: "withdraw", item: "button" },
      { type: "report-checks", item: "card", results: [] },
      {
        type: "mark-variations",
        item: "button",
        variations: keys,
        isApproved: false,
      },
    ];
    for (const action of refused)
      expect(await ask(book, action), action.type).toMatchObject({
        ok: false,
        error: expect.stringContaining("is running"),
      });
    write("src/ui/button.tsx", "1");
    isStorybookBroken = false;
    release();
    const result = await running;
    expect(result).toMatchObject({ ok: true, item: "button" });
    expect(result.state.approving).toBeNull();
    expect(statusOf(result.state, "button")).toBe("approved");
    expect(await ask(book, { type: "approve", item: "button" })).toMatchObject({
      ok: false,
      error: "Button already has an approval.",
    });
  });
  it("is proposed until the default branch has the same file", async () => {
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=ada@example.invalid", ...args], {
        cwd: app,
      });
    const book = open();
    await finish(book, "button");
    const { state } = await act(book, { type: "approve", item: "button" });
    expect(state.items.button).toMatchObject({
      status: "approved",
      approval: { standing: "proposed" },
    });
    git("add", "--all");
    git("commit", "-q", "--no-gpg-sign", "-m", "Approve the button");
    expect((await book.readState()).revision).toBe(state.revision);

    // Somebody merged it, and this clone fetched.
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const merged = await book.readState();
    expect(merged.revision).toBeGreaterThan(state.revision);
    expect(merged.items.button).toMatchObject({
      status: "approved",
      approval: { standing: "approved" },
    });

    const button = approvalOf("button");
    write("design-approvals/button.json", JSON.stringify(button));
    expect((await book.readState()).items.button?.approval).toMatchObject({
      ...{ at: button.approvedAt, standing: "proposed" },
    });
  });
  it("asks for a review after a promotion without one, and tells agents nothing", async () => {
    const book = open();
    const before = (await book.readState()).items.button;
    const file: ApprovalFile = {
      ...approvalOf("button"),
      ...{ reviewed: false, variations: [], proposedBy: "Grace" },
      storyFile: "src/ui/button.stories.tsx",
    };
    write("design-approvals/button.json", JSON.stringify(file));
    const { items } = await book.readState();
    expect(items.button).toEqual({
      ...before,
      promoted: { by: "Grace", at: file.approvedAt },
    });
    expect(await book.readLastEvent()).toBe(0);
    expect(
      await book.act(
        {
          ...{ type: "withdraw", item: "button", plan: "p" },
          approvedAt: file.approvedAt,
        },
        reviewer,
      ),
    ).toMatchObject({
      ok: false,
      error: "Button has no approval to withdraw.",
    });

    await finish(book, "button");
    const { state } = await act(book, { type: "approve", item: "button" });
    expect(state.items.button).toMatchObject({
      status: "approved",
      promoted: null,
    });
    expect(read("design-approvals/button.json")).not.toContain("reviewed");
  });
  it("records the review, and the change needs a new one", async () => {
    const book = open();
    await finish(book, "button");
    await act(book, { type: "approve", item: "button" });
    expect(JSON.parse(read("design-approvals/button.json"))).toMatchObject({
      variations: keys,
      decisions: [],
      waived: [],
    });
    write("src/ui/button.tsx", "22");
    const { items } = await book.readState();
    expect(items.button).toMatchObject({
      status: "outdated",
      approval: { by: "Ada", outdated: ["src/ui/button.tsx changed"] },
    });
    expect(items.button?.missing[0]?.text).toBe("Approve 3 more variations.");
  });
  it("returns the output of a failed command, and can run again", async () => {
    const book = open();
    await finish(book, "button");
    approve = () =>
      Promise.resolve({
        ok: false,
        error: "A test fails.",
        details: "1 !== 2",
      });
    const failed = await ask(book, { type: "approve", item: "button" });
    expect(failed).toMatchObject({
      ok: false,
      error: "A test fails.",
      details: "1 !== 2",
      state: { approving: null },
    });
    approve = () => Promise.reject(new Error("The disk is full."));
    expect(await ask(book, { type: "approve", item: "button" })).toMatchObject({
      ok: false,
      error: "The disk is full.",
    });
    approve = writeApproval;
    await act(book, { type: "approve", item: "button" });
  });
  it("waits until Storybook lists the item again after a failure", async () => {
    const book = open();
    await finish(book, "button");
    const listed = index;
    const returnsAfter = (problem: () => void) => {
      approve = () => {
        problem();
        setTimeout(() => {
          index = listed;
          isStorybookBroken = false;
        }, 300);
        return Promise.resolve({ ok: false, error: "The story tests failed." });
      };
      return ask(book, { type: "approve", item: "button" });
    };
    for (const problem of [
      () => (index = {}),
      () => (isStorybookBroken = true),
    ]) {
      const { state, ...result } = await returnsAfter(problem);
      expect(result).toEqual({ ok: false, error: "The story tests failed." });
      expect(state.approving).toBeNull();
      expect(statusOf(state, "button")).toBe("ready");
    }
  });
  it("reports a failure when the story file is gone", async () => {
    const book = open();
    await finish(book, "button");
    approve = () => {
      rmSync(join(app, "src/ui/button.stories.tsx"));
      isStorybookBroken = true;
      return Promise.resolve({ ok: false, error: "The story tests failed." });
    };
    const result = await ask(book, { type: "approve", item: "button" });
    expect(result).toMatchObject({
      ok: false,
      error: "The story tests failed.",
      state: { approving: null },
    });
  });
  it("keeps the review of an item that gets another id", async () => {
    const book = open();
    await finish(book, "button");
    approve = async (options) => {
      write("src/ui/ui-button.tsx", "1");
      write("src/ui/ui-button.stories.tsx", "1");
      index = {
        ...entry("ui-button", "Button", "./src/ui/ui-button.stories.tsx"),
        ...entry("card", "Card", "./src/components/card.stories.tsx"),
      };
      const moved = (await options.listItems()).find(
        ({ id }) => id === "ui-button",
      );
      if (!moved) throw new Error("Storybook does not list the moved item.");
      return writeApproval({ ...options, item: moved });
    };
    const result = await act(book, { type: "approve", item: "button" });
    expect(result.item).toBe("ui-button");
    expect(statusOf(result.state, "ui-button")).toBe("approved");
    const saved = JSON.parse(read(".design-kit/review.json")) as {
      approved: object;
      checks: object;
    };
    expect(Object.keys(saved.approved)).toEqual(["ui-button"]);
    expect(Object.keys(saved.checks)).toEqual(["ui-button"]);
  });
  it("reports success when Storybook fails after it", async () => {
    const book = open();
    await finish(book, "button");
    approve = async (options) => {
      const outcome = await writeApproval(options);
      isStorybookBroken = true;
      return outcome;
    };
    const result = await act(book, { type: "approve", item: "button" });
    expect(statusOf(result.state, "button")).toBe("approved");
    await expect(book.readState()).rejects.toThrow("HTTP 500");
  });
  it("ends before the book closes, also when it has only been asked for", async () => {
    const book = open();
    await finish(book, "button");
    const source = (await book.readState()).items.button?.source ?? "";
    const plan = (await book.planApproval("button"))?.version ?? "";
    const { begun, release } = holdApproval();
    const running = book.act(
      { type: "approve", item: "button", source, plan },
      reviewer,
    );
    let isClosed = false;
    const closing = book.close().then(() => {
      isClosed = true;
    });
    await begun;
    await pause(30);
    expect(isClosed).toBe(false);
    release();
    expect((await running).ok).toBe(true);
    await closing;
    await expect(
      book.act({ type: "send-feedback", comments: [], changes: [] }, reviewer),
    ).rejects.toThrow("The studio is closing.");
  });
  it("ends before the book closes", async () => {
    const book = open();
    await finish(book, "button");
    const { begun, release } = holdApproval();
    const running = ask(book, { type: "approve", item: "button" });
    await begun;
    let isClosed = false;
    const closing = book.close().then(() => {
      isClosed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(isClosed).toBe(false);
    release();
    await Promise.all([running, closing]);
  });
});

describe("with the app's real files", () => {
  const real: AppFiles = { ...appFunctions, createSourceReader };
  /** The hash of every file in `src`. */
  const hashFiles = () =>
    new Map(
      readdirSync(join(app, "src"), { recursive: true, withFileTypes: true })
        .filter((file) => file.isFile())
        .map(({ parentPath, name }) => {
          const path = relative(app, join(parentPath, name));
          return [
            path.replaceAll("\\", "/"),
            hashSource(readFileSync(join(app, path))),
          ];
        }),
    );
  /** What a transaction reports. A file keeps its name when it moves. */
  function changesSince(before: Map<string, string>): FileChange[] {
    const after = hashFiles();
    const nameOf = (path: string) => path.split("/").at(-1);
    return [...after].flatMap(([to, hash]) => {
      if (before.get(to) === hash) return [];
      const from = before.has(to)
        ? to
        : [...before.keys()].find(
            (path) => !after.has(path) && nameOf(path) === nameOf(to),
          );
      return [
        {
          from: from ?? to,
          to,
          before: before.get(from ?? to) ?? "",
          after: hash,
        },
      ];
    });
  }
  beforeEach(() => {
    write(
      "components.json",
      '{ "tailwind": { "css": "src/app.css" }, "aliases": { "ui": "~/components/ui" } }',
    );
    write("tsconfig.json", "{}");
    write("src/shared.ts", "export const gap = 4;\n");
    write(
      "src/components/button.tsx",
      'import { gap } from "../shared";\nexport const Button = () => gap;\n',
    );
    write(
      "src/components/button.stories.tsx",
      'import { Button } from "./button";\nexport default { component: Button };\nexport const Default = {};\n',
    );
    write(
      "src/components/card.tsx",
      'import { Button } from "./button";\nexport const Card = () => Button();\n',
    );
    write(
      "src/components/card.stories.tsx",
      'import { Card } from "./card";\nexport default { component: Card };\nexport const Default = {};\n',
    );
    index = {
      ...entry("button", "Button", "./src/components/button.stories.tsx"),
      ...entry("card", "Card", "./src/components/card.stories.tsx"),
    };
  });
  describe("a withdrawal", () => {
    const file = "design-approvals/button.json";
    /**
     * Runs `meanwhile` when the withdrawal has read the review, and `atEnd`
     * when it has saved the marks.
     */
    async function withdraw(meanwhile: () => void, atEnd = () => {}) {
      const book = open({
        ...real,
        removeApproval: (options, item, approval, plan, beforeCommit) => {
          meanwhile();
          return real.removeApproval(
            ...([options, item, approval, plan] as const),
            async (found) => {
              await beforeCommit(found);
              atEnd();
            },
          );
        },
      });
      await finish(book, "button");
      await act(book, { type: "approve", item: "button" });
      // Another checkout has the approval, and no marks.
      rmSync(join(app, ".design-kit"), { recursive: true });
      await book.readState();
      const result = await ask(book, { type: "withdraw", item: "button" });
      return { result, book };
    }
    const hasMarks = () =>
      existsSync(join(app, ".design-kit/review.json")) &&
      parseSaved(savedText())?.approved.button !== undefined;

    it("keeps the approval that someone saved during the request", async () => {
      let newer = "";
      const { result, book } = await withdraw(() => {
        newer = read(file).replace('"Ada Lovelace"', '"Grace"');
        write(file, newer);
      });
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining(`${file} changed`),
      });
      expect(read(file)).toBe(newer);
      expect(hasMarks()).toBe(false);
      expect(statusOf(await book.readState(), "button")).toBe("approved");
    });

    it("puts the approval back when the review cannot be saved", async () => {
      let approval = "";
      const { result } = await withdraw(() => {
        approval = read(file);
        rmSync(join(app, ".design-kit/approval-lock"), { recursive: true });
      });
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining("approval-lock"),
      });
      expect(read(file)).toBe(approval);
      expect(hasMarks()).toBe(false);
    });

    it("stays approved when a program saves the open approval at the end", async () => {
      let newer = "";
      let descriptor = 0;
      const { result, book } = await withdraw(
        () => {
          newer = read(file).replace('"Ada Lovelace"', '"Grace Hopper"');
          descriptor = openSync(join(app, file), "r+");
        },
        () => {
          writeSync(descriptor, newer, 0);
          closeSync(descriptor);
        },
      );
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining(`${file} changed`),
      });
      expect(read(file)).toContain('"Grace Hopper"');
      expect(statusOf(await book.readState(), "button")).toBe("approved");
      // The marks from the withdrawal go away with it.
      expect(hasMarks()).toBe(false);
    });

    it("waits for a command that changes the files", async () => {
      const lock = join(app, ".design-kit/files-lock");
      const { result } = await withdraw(() => {
        // `takeLock` takes a moment, and the withdrawal could be first.
        mkdirSync(lock);
        writeFileSync(join(lock, `${process.ppid}-0a1b2c`), "");
      });
      rmSync(lock, { recursive: true });
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining("files-lock"),
      });
      expect(existsSync(join(app, file))).toBe(true);
      expect(hasMarks()).toBe(false);
    });

    it("keeps the marks of the approval when it works", async () => {
      const { result } = await withdraw(() => {});
      expect(result.ok).toBe(true);
      expect(statusOf(result.state, "button")).toBe("ready");
      expect(existsSync(join(app, file))).toBe(false);
    });

    describe("of an agreed story", () => {
      const story = "src/components/button.stories.tsx";
      beforeEach(() => {
        write(
          story,
          read(story).replace("Button };", 'Button, tags: ["agreed"] };'),
        );
      });

      it("keeps the marks, because only the tag changes", async () => {
        const book = open(real);
        await finish(book, "button");
        await act(book, { type: "approve", item: "button" });
        const { state } = await act(book, { type: "withdraw", item: "button" });
        expect(read(story)).toContain('tags: ["proposed"]');
        for (const each of [state, await book.readState()])
          expect(each.items.button).toMatchObject({
            ...{ status: "ready", approval: null, missing: [] },
          });
      });

      it("works when the default branch has the approval", async () => {
        const git = (...args: string[]) =>
          execFileSync(
            "git",
            ["-c", "user.email=ada@example.invalid", ...args],
            { cwd: app, encoding: "utf8" },
          );
        const book = open(real);
        await finish(book, "button");
        await act(book, { type: "approve", item: "button" });
        git("add", "--all");
        git("commit", "-q", "--no-gpg-sign", "-m", "Approve the button");
        git("update-ref", "refs/remotes/origin/main", "HEAD");
        const { items } = await book.readState();
        expect(items.button?.approval?.standing).toBe("approved");

        const { state } = await act(book, { type: "withdraw", item: "button" });
        expect(state.items.button).toMatchObject({
          ...{ status: "ready", approval: null },
        });
        expect(read(story)).toContain('tags: ["proposed"]');
        expect(existsSync(join(app, file))).toBe(false);
        // The default branch keeps both until someone merges the change.
        expect(git("show", `origin/main:./${story}`)).toContain('["agreed"]');
        expect(git("show", `origin/main:./${file}`)).toContain("Ada Lovelace");
      });

      it("keeps the marks of the approval in another checkout", async () => {
        const { result } = await withdraw(() => {});
        const { missing } = result.state.items.button!;
        // An approval file has no results of checks.
        expect(missing.map(({ step }) => step)).toEqual(["checks"]);
      });

      it("counts no mark for an edit that came during the request", async () => {
        const { result } = await withdraw(() =>
          write(story, `${read(story)}export const Other = {};\n`),
        );
        expect(result.ok).toBe(true);
        expect(read(story)).toContain("Other");
        expect(result.state.items.button?.missing).not.toEqual([]);
      });

      it("lists the files first", async () => {
        const book = open(real);
        expect(await book.planWithdrawal("gone")).toBeNull();
        expect(await book.planWithdrawal("button")).toEqual({
          files: [],
          problem: "Button has no approval to withdraw.",
          version: "",
        });
        await finish(book, "button");
        await act(book, { type: "approve", item: "button" });
        expect(await book.planWithdrawal("button")).toEqual({
          files: [
            { path: story, change: "update" },
            { path: file, change: "delete" },
          ],
          problem: null,
          version: expect.stringMatching(/^[0-9a-f]{64}$/),
        });
      });

      it("changes only the files that the reviewer saw", async () => {
        const book = open(real);
        await finish(book, "button");
        await act(book, { type: "approve", item: "button" });
        const agreed = read(story);
        write(story, agreed.replace('"agreed"', '"proposed"'));
        const plan = (await book.planWithdrawal("button"))?.version;
        write(story, agreed);
        const action = { type: "withdraw", item: "button" } as const;
        expect(await ask(book, { ...action, plan })).toMatchObject({
          ok: false,
          error: expect.stringContaining("Open the list again."),
        });
        expect(read(story)).toBe(agreed);
        expect(existsSync(join(app, file))).toBe(true);
        expect(await ask(book, action)).toMatchObject({ ok: true });
      });
    });
  });

  it("approves, finds a change behind an import, and withdraws", async () => {
    const book = open(real);
    expect((await book.readState()).items.card).toMatchObject({
      status: "waiting",
      uses: ["button"],
    });
    expect(await book.planApproval("button")).toEqual({
      files: [{ path: "design-approvals/button.json", change: "create" }],
      problem: null,
      version: expect.stringMatching(/./),
    });
    for (const id of ["button", "card"]) {
      await finish(book, id);
      const { state } = await act(book, { type: "approve", item: id });
      expect(statusOf(state, id)).toBe("approved");
    }
    expect(JSON.parse(read("design-approvals/button.json"))).toMatchObject({
      proposedBy: "Ada Lovelace",
      variations: keys,
    });
    // Another checkout has only the approval files.
    rmSync(join(app, ".design-kit"), { recursive: true });
    expect(statusOf(await open(real).readState(), "card")).toBe("approved");

    write("src/shared.ts", "export const gap = 8;\n");
    const changed = await book.readState();
    expect(changed.items.button).toMatchObject({
      status: "outdated",
      approval: { outdated: ["src/shared.ts changed"] },
    });
    expect(changed.items.card?.missing[0]?.text).toBe(
      "Button changed since its approval.",
    );
    const { state } = await act(book, { type: "withdraw", item: "button" });
    expect(state.items.button?.approval).toBeNull();
  });
  describe("when a draft moves", () => {
    /** Moves the Button to another folder, as an approval of a draft does. */
    const moveButton = (
      alsoChange = () => {},
      changeFirst = () => {},
    ): AppFiles => ({
      ...real,
      runApproval: async (options) => {
        changeFirst();
        const before = hashFiles();
        for (const name of ["button.tsx", "button.stories.tsx"]) {
          write(`src/ui/${name}`, read(`src/components/${name}`));
          rmSync(join(app, `src/components/${name}`));
        }
        for (const name of ["card.tsx", "card.stories.tsx"]) {
          const path = `src/components/${name}`;
          write(path, read(path).replace('"./button"', '"../ui/button"'));
        }
        const changes = changesSince(before);
        alsoChange();
        index = {
          ...index,
          ...entry("button", "Button", "./src/ui/button.stories.tsx"),
        };
        const outcome = await real.runApproval({
          ...options,
          item: { ...options.item, file: "src/ui/button.stories.tsx" },
          reviewed: Object.fromEntries(
            Object.entries(options.reviewed).map(([path, hash]) => [
              path.replace("src/components/button", "src/ui/button"),
              hash,
            ]),
          ),
        });
        return { ...outcome, changes };
      },
    });
    beforeEach(() => {
      rmSync(join(app, "src/ui"), { recursive: true });
      write("src/red/value.ts", "export const value = 1;\n");
      write("src/blue/value.ts", "export const value = 2;\n");
      write(
        "src/components/card.tsx",
        'import { value as red } from "../red/value";\nimport { value as blue } from "../blue/value";\nimport { Button } from "./button";\nexport const Card = () => [Button(), red, blue];\n',
      );
      write(
        "src/components/card.stories.tsx",
        'import { Button } from "./button";\nimport { Card } from "./card";\nexport default { component: Card, subcomponents: { Button } };\nexport const Default = {};\n',
      );
    });
    it("keeps the review of an item that only got a new import path", async () => {
      const book = open(moveButton());
      await finish(book, "button");
      await finish(book, "card");
      const { state } = await act(book, { type: "approve", item: "button" });
      expect(statusOf(state, "button")).toBe("approved");
      expect(read("src/components/card.tsx")).toContain("../ui/button");
      expect(state.items.card).toMatchObject({ status: "ready", missing: [] });
      expect((await open(real).readState()).items.card?.missing).toEqual([]);
    });
    it.each([
      [
        "the component",
        () => write("src/components/card.tsx", "export const Card = 1;\n"),
      ],
      [
        "the story file",
        () =>
          write(
            "src/components/card.stories.tsx",
            read("src/components/card.stories.tsx") + "// Another story.\n",
          ),
      ],
      [
        "which folder an import names",
        () => {
          const path = "src/components/card.tsx";
          // Two modules with one name. The text has the same words as before.
          write(
            path,
            read(path)
              .replace("../red/value", "../?/value")
              .replace("../blue/value", "../red/value")
              .replace("../?/value", "../blue/value"),
          );
        },
      ],
      [
        "an import of another module",
        () =>
          write(
            "src/components/card.tsx",
            read("src/components/card.tsx").replace(
              "../ui/button",
              "../shared",
            ),
          ),
      ],
    ])(
      "asks for a new review when an agent also changed %s",
      async (_, change) => {
        const book = open(moveButton(change));
        await finish(book, "button");
        await finish(book, "card");
        const { state } = await act(book, { type: "approve", item: "button" });
        expect(state.items.card?.missing.map(({ step }) => step)).toEqual([
          "variations",
          "checks",
        ]);
      },
    );
    it("asks for a new review when an agent changed the file before the move", async () => {
      const path = "src/components/card.tsx";
      const book = open(
        moveButton(undefined, () => write(path, `${read(path)}// Later.\n`)),
      );
      await finish(book, "button");
      await finish(book, "card");
      const { state } = await act(book, { type: "approve", item: "button" });
      expect(textsOf(state, "card")).toEqual([
        "Approve 3 more variations.",
        "Check 3 more variations.",
      ]);
    });
  });
  it("keeps the decisions and the marks of a draft that gets another id", async () => {
    const designs = (id: string) =>
      `${JSON.stringify(
        {
          schemaVersion: 1,
          designs: [
            { id: "round", name: "Round" },
            { id: "square", name: "Square" },
          ],
          items: [{ id, name: "Chip", versions: { round: id } }],
          decisions: [
            {
              id: "shape",
              name: "Shape",
              items: [id, "card"],
              options: { round: "A pill", square: "A box" },
            },
          ],
        },
        null,
        2,
      )}\n`;
    write("design-review.json", designs("draft-chip"));
    write("src/draft/chip.tsx", "export const Chip = () => null;\n");
    write(
      "src/draft/chip.stories.tsx",
      'import { Chip } from "./chip";\nexport default { component: Chip, tags: ["proposed"] };\nexport const Default = {};\n',
    );
    write("package.json", "{}");
    write(
      ".storybook/main.ts",
      'export default { addons: ["@storybook/addon-vitest"] };\n',
    );
    write(
      "vitest.config.ts",
      'import { createStorybookTestProject } from "@devdogsuga/design-kit/vitest";\nexport default { test: { projects: [createStorybookTestProject({ rootDir: "." })] } };\n',
    );
    const passes = {
      runCommand: (...[command, args, options]: Parameters<RunCommand>) =>
        command === "git"
          ? runCommand(command, args, options)
          : { status: 0, signal: null, stdout: "", stderr: "" },
    };
    const book = createReviewBook({
      appDir: app,
      config,
      // As Storybook, which makes the id from the folder.
      readIndex: () =>
        Promise.resolve({
          entries: {
            ...index,
            ...["draft", "ui"].reduce((found, folder) => {
              const file = `src/${folder}/chip.stories.tsx`;
              return existsSync(join(app, file))
                ? { ...found, ...entry(`${folder}-chip`, "Chip", `./${file}`) }
                : found;
            }, {}),
          },
        }),
      files: {
        ...real,
        planApproval: (options, item) =>
          appFunctions.planApproval(options, item, passes),
        runApproval: (options) => appFunctions.runApproval(options, passes),
      },
    });
    books.push(book);
    await act(book, {
      type: "decide",
      decision: "shape",
      choice: { keep: ["square"], as: null, split: {} },
    });
    await act(book, { type: "send-feedback" });
    await book.markAddressed({ decision: "shape", text: "Done." }, "Codex");
    await act(book, {
      type: "confirm-change",
      decision: "shape",
      isDone: true,
    });
    await finish(book, "draft-chip");
    const plan = await book.planApproval("draft-chip");
    expect(plan).toMatchObject({ problem: null });
    expect(plan?.files.map(({ path }) => path)).toEqual([
      "src/draft/chip.stories.tsx",
      "src/draft/chip.tsx",
      "design-review.json",
      "design-approvals/ui-chip.json",
    ]);

    const { state, item } = await act(book, {
      type: "approve",
      item: "draft-chip",
    });
    expect(item).toBe("ui-chip");
    expect(read("design-review.json")).toBe(designs("ui-chip"));
    expect(state.problems).toEqual([]);
    expect(state.items["draft-chip"]).toBeUndefined();
    expect(state.items["ui-chip"]).toMatchObject({
      status: "approved",
      decisions: ["shape"],
      changes: [],
      missing: [],
    });
    expect(state.decisions).toMatchObject([
      {
        id: "shape",
        items: ["ui-chip", "card"],
        choice: { keep: ["square"] },
      },
    ]);
    expect(state.changes).toMatchObject([
      {
        decision: "shape",
        items: ["ui-chip", "card"],
        state: "done",
      },
    ]);
    const { items } = (await book.readState()).project;
    expect(items.find(({ id }) => id === "ui-chip")?.versions).toMatchObject([
      { design: "round", file: "src/ui/chip.stories.tsx" },
    ]);
    const saved = JSON.parse(savedText()) as SavedReview;
    expect(Object.keys(saved.approved)).toEqual(["ui-chip"]);
    expect(Object.keys(saved.checks)).toEqual(["ui-chip"]);
    // The answers of the reviewer stay when the approval goes.
    const { state: withdrawn } = await act(book, {
      type: "withdraw",
      item: "ui-chip",
    });
    expect(withdrawn.decisions[0]?.isSettled).toBe(true);
    expect(textsOf(withdrawn, "ui-chip")).toEqual([]);
  });
  it("shows a damaged approval file as a problem", async () => {
    write("design-approvals/button.json", "{");
    const { problems, items } = await open(real).readState();
    expect(problems).toEqual([
      expect.stringContaining("design-approvals/button.json"),
    ]);
    expect(items.button?.approval).toBeNull();
  });
});

describe("the settings", () => {
  const phone = { width: 402, height: 874 };
  const save = (book: ReviewBook) =>
    book.saveSettings({
      version: readSettings(app).version,
      changes: { sizes: { phone } },
    });

  it("are refused while this studio or another one approves", async () => {
    const [book, other] = [open(), open()];
    await finish(book, "button");
    const { begun, release } = holdApproval();
    const approving = ask(book, { type: "approve", item: "button" });
    await begun;
    const before = read("design-kit.json");
    expect(await save(book)).toEqual({
      kind: "refused",
      error: "An approval is running. Save again when it ends.",
    });
    expect(await save(other)).toMatchObject({
      kind: "refused",
      error: expect.stringMatching(/^An approval is running in another studio/),
    });
    expect(read("design-kit.json")).toBe(before);
    release();
    expect((await approving).ok).toBe(true);
    expect((await save(book)).kind).toBe("saved");
  });

  it("are saved while Storybook has an error", async () => {
    const book = open();
    isStorybookBroken = true;
    expect((await save(book)).kind).toBe("saved");
  });

  it("open again what they say before the save", async () => {
    const book = open();
    await finish(book, "button");
    await act(book, { type: "approve", item: "button" });
    await finish(book, "card");
    const count = async () => {
      const { items } = await book.readState();
      const all = Object.values(items);
      return {
        variations: all.flatMap(({ variations }) =>
          variations.filter(({ isApproved }) => isApproved),
        ).length,
        items: all.filter(({ status }) => status === "approved").length,
      };
    };
    const before = await count();
    const same = await book.countReopened({ devices: mergeDevices() });
    expect(same).toEqual({ variations: 0, items: 0 });
    const reopened = await book.countReopened({
      devices: mergeDevices({ phone }),
    });
    await save(book);
    const after = await count();
    expect(before.items).toBe(1);
    expect(reopened).toEqual({
      variations: before.variations - after.variations,
      items: before.items - after.items,
    });
    expect(reopened?.items).toBe(1);
    expect(reopened?.variations).toBeGreaterThan(0);
  });

  it.each([true, false])(
    "say what another number of color schemes opens again, with marks that say it: %s",
    async (isNew) => {
      const book = open();
      await finish(book, "button");
      await act(book, { type: "approve", item: "button" });
      await finish(book, "card");
      if (!isNew)
        for (const path of [
          ".design-kit/review.json",
          "design-approvals/button.json",
        ])
          write(path, read(path).replaceAll(/"isThemed":\s*false,?/g, ""));
      const other = open();
      const approved = async () => {
        const { items } = await other.readState();
        return Object.values(items).flatMap(({ variations }) =>
          variations.filter(({ isApproved }) => isApproved),
        ).length;
      };
      expect(await approved()).toBe(6);
      expect(await other.countReopened({ colorSchemes: ["light"] })).toEqual({
        ...{ variations: 0, items: 0 },
      });
      // These variations are gone, so nobody can open them.
      expect(await other.countReopened({ colorSchemes: ["dark"] })).toEqual({
        ...{ variations: 0, items: 1 },
      });
      expect(
        await other.countReopened({ colorSchemes: ["light", "dark"] }),
      ).toEqual({ variations: 6, items: 1 });
      const answer = await other.saveSettings({
        version: readSettings(app).version,
        changes: { colorSchemes: ["light", "dark"] },
      });
      expect(answer.kind).toBe("saved");
      expect(await approved()).toBe(0);
      expect(statusOf(await other.readState(), "button")).toBe("outdated");
    },
  );
});

describe("withdraw", () => {
  it("deletes the approval and keeps the rest of the review", async () => {
    const book = open();
    expect(await ask(book, { type: "withdraw", item: "button" })).toMatchObject(
      {
        ok: false,
        error: "Button has no approval to withdraw.",
      },
    );
    for (const id of ["button", "card"]) {
      await finish(book, id);
      await act(book, { type: "approve", item: id });
    }
    const { state } = await act(book, { type: "withdraw", item: "button" });
    expect(state.items.button).toMatchObject({
      status: "ready",
      approval: null,
      missing: [],
    });
    // The Card keeps its file, and waits.
    expect(state.items.card).toMatchObject({
      status: "waiting",
      approval: { outdated: [] },
    });
    expect(readdirSync(join(app, "design-approvals"))).toEqual(["card.json"]);
  });
});

describe("a withdrawal", () => {
  it("never deletes a newer approval than the one on screen", async () => {
    const [one, two] = [open(), open()];
    await finish(one, "button");
    const { state } = await act(one, { type: "approve", item: "button" });
    const approvedAt = state.items.button?.approval?.at ?? "";
    write("src/ui/button.tsx", "2");
    await finish(two, "button");
    await act(two, { type: "approve", item: "button" });
    const late = { type: "withdraw", item: "button", approvedAt } as const;
    expect(await one.act({ ...late, plan: "p" }, reviewer)).toMatchObject({
      ok: false,
      error: "Button changed after you opened it. Look at it again.",
    });
    expect(statusOf(await one.readState(), "button")).toBe("approved");
    await act(one, { type: "withdraw", item: "button" });
    expect(existsSync(join(app, "design-approvals/button.json"))).toBe(false);
  });
});

describe("a lock that someone deletes", () => {
  it("stops a withdrawal", async () => {
    let isDeleted = false;
    const book = open({
      ...files,
      readApprovals: (folder) => {
        if (isDeleted)
          rmSync(join(app, ".design-kit/approval-lock"), {
            recursive: true,
            force: true,
          });
        return files.readApprovals(folder);
      },
    });
    await finish(book, "button");
    await act(book, { type: "approve", item: "button" });
    isDeleted = true;
    expect(await ask(book, { type: "withdraw", item: "button" })).toMatchObject(
      { ok: false, error: expect.stringContaining("approval-lock") },
    );
    expect(existsSync(join(app, "design-approvals/button.json"))).toBe(true);
  });
});

describe("events", () => {
  const place: CommentPlace = {
    ...{ view: "library", item: "button", story: "default" },
    ...{ design: null, device: "phone", theme: "light", props: {} },
  };
  const comment = (
    severity: "blocking" | "suggestion" = "blocking",
  ): Asked<BookAction> => ({
    ...{ type: "add-comment", item: "button", place, element: null },
    ...{ text: "Too small.", severity },
  });
  const codex = { role: "agent", name: "Codex" } as const;
  const orbit = { keep: ["orbit"], as: null, split: {} };
  const eventsOf = () =>
    (parseSaved(savedText())?.events ?? []).map(({ type, by }) => [
      type,
      by.name,
    ]);
  const onlyComment = async (book: ReviewBook) => {
    const [found] = (await book.readState()).comments;
    if (!found) throw new Error("There is no comment.");
    return found.id;
  };
  beforeEach(() =>
    write(
      "design-review.json",
      JSON.stringify({
        schemaVersion: 1,
        designs: [
          { id: "orbit", name: "Orbit" },
          { id: "field", name: "Field" },
        ],
        items: [],
        decisions: [
          {
            ...{ id: "shape", name: "Shape", items: ["card"] },
            options: { orbit: "Round", field: "Square" },
          },
        ],
      }),
    ),
  );

  it("follow a comment from the moment it is sent", async () => {
    const book = open();
    await act(book, comment());
    const id = await onlyComment(book);
    await act(book, { type: "reply", comment: id, text: "On a phone." });
    expect(eventsOf()).toEqual([]);
    await act(book, { type: "send-feedback" });
    await act(book, { type: "reply", comment: id, text: "Also dark." });
    await act(book, {
      ...{ type: "edit-comment", comment: id },
      ...{ text: "Much too small.", severity: "blocking" },
    });
    await ask(book, { type: "reply", comment: id, text: "How large?" }, codex);
    await ask(
      book,
      { type: "address-comment", comment: id, text: "Larger." },
      codex,
    );
    for (const isResolved of [true, false])
      await act(book, { type: "resolve-comment", comment: id, isResolved });
    await act(book, { type: "delete-comment", comment: id });
    await ask(
      book,
      {
        ...{ type: "report-comment", item: "button", text: "No focus." },
        severity: "suggestion",
      },
      codex,
    );
    expect(eventsOf()).toEqual([
      ["feedback.sent", "Ada Lovelace"],
      ["comment.replied", "Ada Lovelace"],
      ["feedback.sent", "Ada Lovelace"],
      ["comment.replied", "Codex"],
      ["comment.addressed", "Codex"],
      ["comment.resolved", "Ada Lovelace"],
      ["comment.reopened", "Ada Lovelace"],
      ["comment.resolved", "Ada Lovelace"],
      ["comment.added", "Codex"],
    ]);
    const ids = parseSaved(savedText())?.events.map((event) => event.id);
    expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
  it("follow a change from the moment it is sent", async () => {
    const book = open();
    const decide = (choice: typeof orbit | null): Asked<BookAction> => ({
      ...{ type: "decide", decision: "shape", choice },
    });
    await act(book, decide(orbit));
    await act(book, decide(null));
    await act(book, decide(orbit));
    expect(eventsOf()).toEqual([]);
    await act(book, { type: "send-feedback" });
    const built: Asked<BookAction> = {
      ...{ type: "mark-addressed", decision: "shape", text: "Round." },
    };
    await ask(book, built, codex);
    const confirm = (isDone: boolean): Asked<BookAction> => ({
      ...{ type: "confirm-change", decision: "shape", isDone },
    });
    await act(book, confirm(false));
    await ask(book, built, codex);
    await act(book, confirm(true));
    await act(book, decide(null));
    expect(eventsOf().map(([type]) => type)).toEqual([
      "feedback.sent",
      "change.addressed",
      "change.reopened",
      "change.addressed",
      "change.confirmed",
      "change.withdrawn",
    ]);
  });
  it("say nothing when a finished decision leaves the file, and stop open work", async () => {
    const book = open();
    const send = async (isDone: boolean) => {
      await act(book, { type: "decide", decision: "shape", choice: orbit });
      await act(book, { type: "send-feedback" });
      if (isDone)
        await act(book, {
          ...{ type: "confirm-change", decision: "shape", isDone },
        });
    };
    const text = read("design-review.json");
    const last = () => eventsOf().at(-1);
    await send(true);
    const before = eventsOf();
    expect(last()?.[0]).toBe("change.confirmed");
    rmSync(join(app, "design-review.json"));
    await book.readState();
    expect(eventsOf()).toEqual(before);
    write("design-review.json", text);
    await act(book, {
      ...{ type: "confirm-change", decision: "shape", isDone: false },
    });
    rmSync(join(app, "design-review.json"));
    await book.readState();
    // No person withdrew it.
    expect(last()).toEqual(["change.withdrawn", "Design-Kit"]);
  });
  it("tell about an approval, a file edit and a withdrawal once", async () => {
    const [book, other] = [open(), open()];
    await finish(book, "button");
    await act(book, { type: "approve", item: "button" });
    write("src/ui/button.tsx", "2");
    // Each studio finds the edit.
    await Promise.all([book.readState(), other.readState()]);
    await open().readState();
    write("src/ui/button.tsx", "1");
    await book.readState();
    await act(book, { type: "withdraw", item: "button" });
    await other.readState();
    expect(eventsOf()).toEqual([
      ["item.approved", "Ada"],
      ["item.outdated", "Design-Kit"],
      ["item.withdrawn", "Ada Lovelace"],
    ]);
  });
  it("say that a decision opened again, and not what a draft keeps", async () => {
    const book = open();
    for (const id of ["button", "card"]) {
      if (id === "card") {
        await act(book, { type: "decide", decision: "shape", choice: orbit });
        await act(book, {
          ...{ type: "confirm-change", decision: "shape", isDone: true },
        });
      }
      await finish(book, id);
      await act(book, { type: "approve", item: id });
    }
    const before = eventsOf().length;
    await act(book, {
      ...{ type: "decide", decision: "shape" },
      choice: { keep: ["field"], as: null, split: {} },
    });
    await book.readState();
    const since = () =>
      eventsOf()
        .slice(before)
        .map(([type]) => type);
    // Agents knew the old change. Nothing says yet what replaces it.
    expect(since()).toEqual(["change.withdrawn", "item.outdated"]);
    const seen = await book.readState({ role: "agent", name: "Codex" });
    expect(seen.items.card).toMatchObject({
      status: "decide",
      approval: { reasons: ["decision"] },
    });
    expect(JSON.stringify(seen.items)).not.toContain("Send the change");
    // It looks the same without any choice.
    await act(book, { type: "decide", decision: "shape", choice: null });
    const reopened = await book.readState({ role: "agent", name: "Codex" });
    expect(reopened.items).toEqual(seen.items);
    expect(reopened.decisions).toEqual(seen.decisions);
    await act(book, {
      ...{ type: "decide", decision: "shape" },
      choice: { keep: ["field"], as: null, split: {} },
    });
    await act(book, { type: "send-feedback" });
    expect(since()).toEqual([
      "change.withdrawn",
      "item.outdated",
      "feedback.sent",
    ]);
  });
  it("reach an agent that waits, also after a file edit", async () => {
    const book = open();
    await finish(book, "button");
    await act(book, { type: "approve", item: "button" });
    const start = await book.waitForEvents({ after: null, milliseconds: 0 });
    expect(start).toMatchObject({ events: [], hasMissed: false });
    const waiting = book.waitForEvents({
      after: start.cursor,
      milliseconds: 20_000,
    });
    write("src/ui/button.tsx", "2");
    const found = await waiting;
    expect(found.events).toMatchObject([
      { type: "item.outdated", item: "button" },
    ]);
    // The same cursor gives the same events again.
    const again = { after: start.cursor, milliseconds: 0 };
    expect((await book.waitForEvents(again)).events).toEqual(found.events);
  });
  it("tell about the first approval that comes with a file", async () => {
    const book = open();
    const { cursor } = await book.waitForEvents({
      ...{ after: null, milliseconds: 0 },
    });
    // As after a pull. Another studio can be the first that reads it.
    write("design-approvals/button.json", JSON.stringify(approvalOf("button")));
    await open().readState();
    const next = await book.waitForEvents({ after: cursor, milliseconds: 0 });
    expect(next.events).toMatchObject([
      { type: "item.approved", item: "button", by: { name: "Ada" } },
    ]);
  });
  it("say nothing about an approval that nobody can read for a while", async () => {
    const book = open();
    await finish(book, "button");
    await act(book, { type: "approve", item: "button" });
    const file = "design-approvals/button.json";
    const text = read(file);
    for (const damaged of ["{", ""]) {
      write(file, damaged);
      expect((await book.readState()).items.button?.approval).toBeNull();
      // Only the approval would tell whether the edit matters.
      write("src/ui/button.tsx", "2");
      await book.readState();
      write("src/ui/button.tsx", "1");
      write(file, text);
      await open().readState();
    }
    expect(eventsOf()).toEqual([["item.approved", "Ada"]]);
    rmSync(join(app, file));
    await book.readState();
    expect(eventsOf().at(-1)?.[0]).toBe("item.withdrawn");
  });
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "give no cursor before the first review is saved",
    async () => {
      const book = open();
      const folder = join(app, ".design-kit");
      mkdirSync(folder, { mode: 0o500 });
      const first = { after: null, milliseconds: 0 };
      await expect(book.waitForEvents(first)).rejects.toThrow();
      chmodSync(folder, 0o700);
      const { cursor } = await book.waitForEvents(first);
      const file = "design-approvals/button.json";
      write(file, JSON.stringify(approvalOf("button")));
      await open().readState();
      const next = await book.waitForEvents({ after: cursor, milliseconds: 0 });
      expect(next.events).toMatchObject([{ type: "item.approved" }]);
    },
  );
  it("give no first cursor during an approval that can go back", async () => {
    const lock = await createReviewStore(app).lockApproval("card");
    const file = "design-approvals/card.json";
    write(file, JSON.stringify(approvalOf("card")));
    const first = { after: null, milliseconds: 0 };
    let isEnding = false;
    const book = open({
      ...files,
      // The approval goes back while this studio reads.
      readApprovals: async (...given) => {
        const found = await files.readApprovals(...given);
        if (isEnding) {
          isEnding = false;
          rmSync(join(app, file));
          await lock?.release();
        }
        return found;
      },
    });
    await expect(book.waitForEvents(first)).rejects.toThrow("Try again");
    isEnding = true;
    await expect(book.waitForEvents(first)).rejects.toThrow("Try again");
    const { cursor } = await book.waitForEvents(first);
    write("design-approvals/button.json", JSON.stringify(approvalOf("button")));
    const next = await book.waitForEvents({ after: cursor, milliseconds: 0 });
    expect(next.events).toMatchObject([
      { type: "item.approved", item: "button" },
    ]);
  });
  it("say nothing about an approval that went back after a save", async () => {
    const lock = await createReviewStore(app).lockApproval("card");
    const file = "design-approvals/card.json";
    write(file, JSON.stringify(approvalOf("card")));
    const book = open();
    const during = await ask(book, comment());
    expect(during).toMatchObject({
      ok: false,
      error: expect.stringContaining("Try again"),
    });
    rmSync(join(app, file));
    await lock?.release();
    await act(book, comment());
    await act(book, { type: "send-feedback" });
    expect(eventsOf()).toEqual([["feedback.sent", "Ada Lovelace"]]);
  });
  // This process keeps the journal open, and Windows cannot rename its folder.
  it.skipIf(process.platform === "win32").each([
    ["is still there", false],
    ["was put back by another studio meanwhile", true],
  ])(
    "say nothing about an approval of a killed command that %s",
    async (_, isRecovered) => {
      let isKilled = false;
      const book = open({
        ...files,
        readApprovals: async (...given) => {
          if (!isKilled) return files.readApprovals(...given);
          isKilled = false;
          const file = join(app, "design-approvals/button.json");
          new FileTransaction({
            journal: { appDir: app, command: "review" },
          }).write(file, JSON.stringify(approvalOf("button")));
          // As if the process that wrote it had died now.
          const { pid } = spawnSync(process.execPath, ["--version"]);
          const root = join(app, ".design-kit/recovery");
          const [name = ""] = readdirSync(root);
          renameSync(
            join(root, name),
            join(root, name.replace(/_\d+_/, `_${pid}_`)),
          );
          const found = await files.readApprovals(...given);
          if (isRecovered) recoverFiles(app);
          return found;
        },
      });
      await act(book, comment());
      const { cursor } = await book.waitForEvents({
        ...{ after: null, milliseconds: 0 },
      });
      isKilled = true;
      const state = await book.readState();
      expect(isKilled).toBe(false);
      expect(state.items.button?.approval).toBeNull();
      const next = await book.waitForEvents({ after: cursor, milliseconds: 0 });
      expect(next.events).toEqual([]);
      expect(existsSync(join(app, "design-approvals/button.json"))).toBe(false);
    },
  );
  it("say when a cursor is too old, or from another review", async () => {
    const book = open();
    await act(book, comment());
    await act(book, { type: "send-feedback" });
    const saved = parseSaved(savedText());
    write(
      ".design-kit/review.json",
      JSON.stringify({
        ...{ schemaVersion: 1, ...saved },
        events: saved?.events.map((event) => ({ ...event, id: 700 })),
        lastEvent: 700,
      }),
    );
    const at = (after: number) =>
      book.waitForEvents({ after, milliseconds: 0 });
    // The webhook sends what is left.
    expect(await at(3)).toMatchObject({
      ...{ hasMissed: true, cursor: 700, events: [{ id: 700 }] },
    });
    expect(await at(900)).toMatchObject({ hasMissed: true, cursor: 700 });
    expect(await at(699)).toMatchObject({ hasMissed: false });
  });
  it("end the wait of an agent when the studio closes", async () => {
    const book = open();
    const waiting = book.waitForEvents({ after: null, milliseconds: 50_000 });
    await pause(50);
    await book.close();
    expect((await waiting).events).toEqual([]);
  });
  it("keep only the last 500", async () => {
    const book = open();
    await act(book, comment());
    await act(book, { type: "send-feedback" });
    const saved = parseSaved(savedText());
    const [event] = saved?.events ?? [];
    write(
      ".design-kit/review.json",
      JSON.stringify({
        ...{ schemaVersion: 1, ...saved },
        events: Array.from({ length: 500 }, (_, id) => ({ ...event, id })),
        lastEvent: 499,
      }),
    );
    const id = await onlyComment(book);
    await act(book, { type: "reply", comment: id, text: "x" });
    const events = parseSaved(savedText())?.events ?? [];
    expect([events.length, events[0]?.id, events.at(-1)?.id]).toEqual([
      500, 1, 500,
    ]);
  });
});

describe("a comment on a draft that got another id", () => {
  // A story can have a title of its own, so no rule gives the second id.
  const [from, to] = ["proposed-chip", "library-chip"];
  const [draft, built] = [
    "src/draft/chip.stories.tsx",
    "src/ui/chip.stories.tsx",
  ];
  /** `seen` is the page when the reviewer clicked, by default of this moment. */
  const add = async (book: ReviewBook, seen?: ReviewState) => {
    const action: Asked<BookAction> = {
      ...{ type: "add-comment", item: from, source: "old" },
      place: {
        ...{ view: "library", item: from, story: "default" },
        ...{ design: null, device: "phone", theme: "light", props: {} },
      },
      ...{ element: null, text: "Too small.", severity: "blocking" },
    };
    const state = seen ?? (await book.readState());
    const result = await book.act(withSeen(action, state), reviewer);
    if (!result.ok) throw new Error(result.error);
  };
  const about = async (book: ReviewBook) =>
    (await book.readState()).comments.map(({ item, place }) => [
      item,
      place?.view === "library" && place.item,
    ]);
  function list(id: string, file: string) {
    write(file, "1");
    index = { ...index, ...entry(id, "Chip", `./${file}`) };
  }
  const drop = (id: string) => {
    index = Object.fromEntries(
      Object.entries(index).filter(([story]) => !story.startsWith(id)),
    );
  };
  const approveBuilt = (more: Partial<ApprovalFile>) =>
    write(
      `design-approvals/${to}.json`,
      JSON.stringify({ ...approvalOf(to), files: readPair(built), ...more }),
    );
  /** The files after an approval, without the end that saves the review. */
  function promoteDraft(approvedAt = new Date().toISOString()) {
    drop(from);
    list(to, built);
    approveBuilt({ movedFrom: from, approvedAt });
  }

  it("follows it when the studio stopped before it saved the move", async () => {
    list(from, draft);
    const book = open();
    await add(book);
    promoteDraft();
    expect(await about(open())).toEqual([[to, to]]);
    expect(statusOf(await book.readState(), to)).toBe("feedback");
  });
  it("follows it when it is saved after the approval", async () => {
    promoteDraft();
    const book = open();
    expect(statusOf(await book.readState(), to)).not.toBe("feedback");
    await pause(5);
    await add(book);
    expect(await about(book)).toEqual([[to, to]]);
    expect(statusOf(await book.readState(), to)).toBe("feedback");
  });
  it("stays when only the draft is gone for a moment", async () => {
    list(from, draft);
    list(to, built);
    approveBuilt({});
    const book = open();
    await add(book);
    drop(from);
    rmSync(join(app, draft));
    expect(await about(book)).toEqual([[from, from]]);
    list(from, draft);
    expect(statusOf(await book.readState(), from)).toBe("feedback");
  });
  it("follows it when it came during the last checks", async () => {
    list(from, draft);
    const approvedAt = new Date().toISOString();
    await pause(5);
    await add(open());
    promoteDraft(approvedAt);
    expect(await about(open())).toEqual([[to, to]]);
  });
  it("follows it when Storybook lists neither id for a moment", async () => {
    promoteDraft();
    const book = open();
    await book.readState();
    drop(to);
    await add(book);
    expect(await about(book)).toEqual([[from, from]]);
    list(to, built);
    expect(await about(open())).toEqual([[to, to]]);
    expect(statusOf(await book.readState(), to)).toBe("feedback");
  });
  it("stays on a later draft with the same id", async () => {
    promoteDraft();
    list(from, draft);
    const book = open();
    const seen = await book.readState();
    // The file is there, and Storybook leaves it out for a moment.
    drop(from);
    await add(book, seen);
    expect(await about(open())).toEqual([[from, from]]);
    list(from, draft);
    expect(statusOf(await book.readState(), from)).toBe("feedback");
    expect(statusOf(await book.readState(), to)).not.toBe("feedback");
  });
  function planLater() {
    const plan = {
      ...{ schemaVersion: 1, designs: [{ id: "orbit", name: "Orbit" }] },
      items: [{ id: from, name: "Chip", versions: { orbit: to } }],
      decisions: [],
    };
    write("design-review.json", JSON.stringify(plan));
  }
  it("still follows it when a plan names the old id for a moment", async () => {
    list(from, draft);
    const book = open();
    const seen = await book.readState();
    promoteDraft();
    planLater();
    await add(book, seen);
    expect(await about(book)).toEqual([[to, to]]);
  });
  it("stays on a later plan with the same id", async () => {
    promoteDraft();
    planLater();
    const book = open();
    const { items } = (await book.readState()).project;
    expect(items.find(({ id }) => id === from)?.isBuilt).toBe(false);
    await add(book);
    rmSync(join(app, "design-review.json"));
    expect(await about(open())).toEqual([[from, from]]);
  });
  it("follows it although a later draft has the id by then", async () => {
    list(from, draft);
    const book = open();
    const seen = await book.readState();
    promoteDraft();
    list(from, draft);
    await add(book, seen);
    await add(book);
    expect(await about(open())).toEqual([
      [to, to],
      [from, from],
    ]);
  });
  it("stays on a later draft when nobody could read the approval", async () => {
    promoteDraft();
    const file = `design-approvals/${to}.json`;
    const text = read(file);
    write(file, "{");
    list(from, draft);
    const book = open();
    await add(book);
    write(file, text);
    drop(from);
    expect(await about(book)).toEqual([[from, from]]);
    expect(await about(open())).toEqual([[from, from]]);
  });
  it("follows its own draft when two of them had the id", async () => {
    list(from, draft);
    const book = open();
    const first = await book.readState();
    promoteDraft("2026-01-01T00:00:00.000Z");
    list(from, draft);
    const second = await book.readState();
    drop(from);
    list("library-tag", "src/ui/tag.stories.tsx");
    write(
      "design-approvals/library-tag.json",
      JSON.stringify({
        ...approvalOf("library-tag"),
        ...{ movedFrom: from, approvedAt: "2026-02-01T00:00:00.000Z" },
      }),
    );
    await add(book, first);
    await add(book, second);
    expect(await about(open())).toEqual([
      [to, to],
      ["library-tag", "library-tag"],
    ]);
  });
  it.each<[string, Partial<ApprovalFile>]>([
    [
      "the times have different zones",
      // Nine o'clock in UTC, although the text is greater than the next one.
      { approvedAt: "2026-01-01T12:00:00+03:00" },
    ],
    [
      "a second approval replaced it",
      {
        approvedAt: "2026-01-02T00:00:00.000Z",
        movedAt: "2026-01-01T09:00:00.000Z",
      },
    ],
  ])("follows the approval that moved it first when %s", async (_, times) => {
    list(from, draft);
    const book = open();
    const first = await book.readState();
    promoteDraft();
    approveBuilt({ movedFrom: from, ...times });
    list("library-tag", "src/ui/tag.stories.tsx");
    write(
      "design-approvals/library-tag.json",
      JSON.stringify({
        ...approvalOf("library-tag"),
        ...{ movedFrom: from, approvedAt: "2026-01-01T10:00:00.000Z" },
      }),
    );
    await add(book, first);
    expect(await about(open())).toEqual([[to, to]]);
  });
  it.each<[string, (file: string) => () => void]>([
    [
      "Storybook does not list the first item",
      () => {
        drop(to);
        return () => list(to, built);
      },
    ],
    [
      "nobody can read the first approval",
      (file) => {
        const text = read(file);
        write(file, "{");
        return () => write(file, text);
      },
    ],
  ])("waits for its own draft while %s", async (_, hide) => {
    list(from, draft);
    const book = open();
    const first = await book.readState();
    promoteDraft("2026-01-01T00:00:00.000Z");
    list("library-tag", "src/ui/tag.stories.tsx");
    write(
      "design-approvals/library-tag.json",
      JSON.stringify({
        ...approvalOf("library-tag"),
        ...{ movedFrom: from, approvedAt: "2026-02-01T00:00:00.000Z" },
      }),
    );
    const show = hide(`design-approvals/${to}.json`);
    await add(book, first);
    expect(await about(book)).toEqual([[from, from]]);
    show();
    expect(await about(book)).toEqual([[to, to]]);
    expect(await about(open())).toEqual([[to, to]]);
  });
  it("still follows it while Storybook lists the moved file twice", async () => {
    list(from, draft);
    const book = open();
    await book.readState();
    promoteDraft();
    index = { ...index, ...entry(from, "Chip", `./${draft}`) };
    rmSync(join(app, draft), { force: true });
    await add(book);
    drop(from);
    expect(await about(book)).toEqual([[to, to]]);
  });

  describe("after someone withdrew that approval", () => {
    /** Returns the page from before the approval. */
    async function moveAndWithdraw(book: ReviewBook) {
      list(from, draft);
      const seen = await book.readState();
      promoteDraft("2026-01-01T00:00:00.000Z");
      await act(book, { type: "withdraw", item: to });
      expect(existsSync(join(app, `design-approvals/${to}.json`))).toBe(false);
      return seen;
    }

    it("follows it when it is saved later", async () => {
      const book = open();
      const seen = await moveAndWithdraw(book);
      await add(book, seen);
      expect(await about(book)).toEqual([[to, to]]);
      expect(await about(open())).toEqual([[to, to]]);
      expect(statusOf(await book.readState(), to)).toBe("feedback");
    });
    it("stays on a later draft with the same id", async () => {
      const book = open();
      const seen = await moveAndWithdraw(book);
      list(from, draft);
      await add(book, seen);
      await add(book);
      expect(await about(open())).toEqual([
        [to, to],
        [from, from],
      ]);
    });
    it("knows the approval of the later draft from the first one", async () => {
      const book = open();
      const seen = await moveAndWithdraw(book);
      list(from, draft);
      const second = await book.readState();
      drop(from);
      list("library-tag", "src/ui/tag.stories.tsx");
      write(
        "design-approvals/library-tag.json",
        JSON.stringify({
          ...approvalOf("library-tag"),
          ...{ movedFrom: from, approvedAt: "2026-02-01T00:00:00.000Z" },
        }),
      );
      await add(book, seen);
      await add(book, second);
      expect(await about(open())).toEqual([
        [to, to],
        ["library-tag", "library-tag"],
      ]);
    });
    it("remembers nothing when the withdrawal fails at the end", async () => {
      const book = open({
        ...files,
        removeApproval: async (_, __, ___, ____, beforeCommit) => {
          await beforeCommit([]);
          return "A file changed.";
        },
      });
      list(from, draft);
      promoteDraft();
      await book.readState();
      const result = await ask(book, { type: "withdraw", item: to });
      expect(result).toMatchObject({ ok: false, error: "A file changed." });
      expect(JSON.parse(savedText())).toMatchObject({ moves: [] });
    });
  });

  describe("while Storybook still lists the draft that is gone", () => {
    const later = "src/draft/new-chip.stories.tsx";
    beforeEach(() => {
      promoteDraft();
      list(from, draft);
      rmSync(join(app, draft));
    });

    it("is refused when a new draft came before the save", async () => {
      const book = open();
      const seen = await book.readState();
      list(from, later);
      await expect(add(book, seen)).rejects.toThrow("Pick the element again");
      expect(await about(book)).toEqual([]);
      await add(book);
      expect(await about(open())).toEqual([[from, from]]);
    });
    const second = {
      id: `${from}--large`,
      ...{ type: "story", title: "Chip", name: "Large", tags: [] },
      importPath: `./${later}`,
    };
    /** Storybook's index names the draft that is gone first, or the new one. */
    const orders = [["the old one"], ["the new one"]];
    const listBoth = (first: string | undefined) => {
      write(later, "1");
      const old = entry(from, "Chip", `./${draft}`);
      const { [`${from}--default`]: _, ...others } = index;
      index =
        first === "the old one"
          ? { ...others, ...old, [second.id]: second }
          : { ...others, [second.id]: second, ...old };
    };

    /** An approval that moved the later draft away. */
    const approveLater = () => {
      list("library-tag", "src/ui/tag.stories.tsx");
      write(
        "design-approvals/library-tag.json",
        JSON.stringify({
          ...approvalOf("library-tag"),
          ...{ movedFrom: from, approvedAt: "2099-01-01T00:00:00.000Z" },
        }),
      );
    };

    it("follows the later draft when that one moved too", async () => {
      const book = open();
      list(from, draft);
      const { items } = await book.readState();
      expect(items[from]?.earlierMoves).toHaveLength(1);
      approveLater();
      rmSync(join(app, draft));
      await add(book);
      expect(await about(open())).toEqual([["library-tag", "library-tag"]]);
    });
    it("follows the first draft when both approvals came at once", async () => {
      rmSync(join(app, `design-approvals/${to}.json`));
      list(from, draft);
      const book = open();
      await book.readState();
      approveBuilt({ movedFrom: from });
      approveLater();
      rmSync(join(app, draft));
      await add(book);
      expect(await about(open())).toEqual([[to, to]]);
    });
    it("stays when someone deleted the later draft", async () => {
      const book = open();
      list(from, draft);
      await book.readState();
      rmSync(join(app, draft));
      await add(book);
      expect(await about(open())).toEqual([[from, from]]);
    });
    it.each([[1], [2]])(
      "is refused when the studio never saw that draft, after %i moves",
      async (moves) => {
        if (moves === 2) approveLater();
        const book = open();
        await expect(add(book)).rejects.toThrow("Pick the element again");
        expect(await about(book)).toEqual([]);
      },
    );
    it("is refused when the studio saw another file with that id", async () => {
      rmSync(join(app, `design-approvals/${to}.json`));
      drop(from);
      list(from, later);
      const book = open();
      await book.readState();
      approveBuilt({ movedFrom: from });
      drop(from);
      list(from, draft);
      rmSync(join(app, draft));
      await expect(add(book)).rejects.toThrow("Pick the element again");
    });
    it.each(orders)(
      "is saved while a story file has two names, first %s, when no draft moved",
      async (first) => {
        rmSync(join(app, `design-approvals/${to}.json`));
        listBoth(first);
        const book = open();
        await add(book);
        expect(await about(book)).toEqual([[from, from]]);
      },
    );
    it.each(orders)(
      "is refused next to a new draft, first %s",
      async (first) => {
        list(from, draft);
        const book = open();
        await book.readState();
        rmSync(join(app, draft));
        listBoth(first);
        await expect(add(book)).rejects.toThrow("Pick the element again");
        expect(
          await ask(
            book,
            {
              ...{ type: "report-comment", item: from },
              ...{ text: "Too small.", severity: "blocking" },
            },
            { role: "agent", name: "Codex" },
          ),
        ).toMatchObject({
          ok: false,
          error: expect.stringContaining("Then report the comment again."),
        });
        drop(from);
        list(from, later);
        await add(book);
        expect(await about(open())).toEqual([[from, from]]);
      },
    );
  });
});

describe("an agent", () => {
  const agent = { role: "agent", name: "Codex" } as const;
  beforeEach(() =>
    write(
      "design-review.json",
      JSON.stringify({
        schemaVersion: 1,
        designs: [{ id: "orbit", name: "Orbit" }],
        items: [],
        decisions: [
          {
            id: "shape",
            name: "Shape",
            items: ["button"],
            options: { orbit: "Round" },
          },
        ],
      }),
    ),
  );
  it("sees a comment once it is sent, and its answers at once", async () => {
    const book = open();
    const button: CommentPlace = {
      ...{ view: "library", item: "button", story: "default" },
      ...{ design: null, device: "phone", theme: "light", props: {} },
    };
    const before = await book.readState(agent);
    await act(book, {
      ...{ type: "add-comment", item: "button", place: button },
      ...{ element: null, text: "Too small.", severity: "blocking" },
    });
    const { state: reviewed } = await act(book, {
      ...{ type: "add-comment", item: "button", place: button },
      ...{ element: null, text: "A later idea.", severity: "suggestion" },
    });
    expect(reviewed.items.button?.status).toBe("feedback");
    // No status and no sentence says that there is something to send.
    expect(await book.readState(agent)).toEqual({
      ...before,
      revision: reviewed.revision,
    });
    const [comment] = reviewed.comments;
    if (!comment) throw new Error("There is no comment.");
    const { id, version } = comment;
    const { state: sent } = await act(book, {
      type: "send-feedback",
      comments: [{ comment: id, version }],
      changes: [],
    });
    const seen = await book.readState(agent);
    expect(seen.comments).toEqual(sent.comments.slice(0, 1));
    expect(seen.items.button?.status).toBe("feedback");
    await act(book, { type: "reply", comment: id, text: "On a phone." });
    const { state } = await book.act(
      { type: "address-comment", comment: id, text: "Larger." },
      agent,
    );
    expect(state.comments).toMatchObject([
      { replies: [{ text: "On a phone." }], addressed: { by: "Codex" } },
    ]);
    const refused = await book.act(
      { type: "resolve-comment", comment: id, version, isResolved: true },
      agent,
    );
    expect(refused).toMatchObject({ ok: false });
    expect(refused.state.comments).toHaveLength(1);
  });
  it("sees a change once it is sent, and says when it is built", async () => {
    const book = open();
    const before = await book.readState(agent);
    await act(book, {
      type: "decide",
      decision: "shape",
      choice: { keep: ["orbit"], as: null, split: {} },
    });
    const hidden = await book.readState(agent);
    expect(hidden.changes).toEqual([]);
    expect(hidden.decisions).toEqual(before.decisions);
    expect(hidden.items.button).toMatchObject({
      status: "decide",
      missing: before.items.button?.missing,
    });
    expect(hidden.items.button?.changes).toEqual([]);
    expect((await book.readState()).changes).toHaveLength(1);
    expect(
      (await book.markAddressed({ decision: "shape", text: "x" }, "Codex")).ok,
    ).toBe(false);
    await act(book, { type: "send-feedback" });
    expect(
      await book.markAddressed({ decision: "shape", text: "Round." }, "Codex"),
    ).toMatchObject({
      ok: true,
      state: {
        changes: [
          { state: "addressed", addressed: { by: "Codex", text: "Round." } },
        ],
      },
    });
  });
  it("cannot report the request from before a new description", async () => {
    const book = open();
    const send = async () => {
      await act(book, {
        ...{ type: "decide", decision: "shape" },
        choice: { keep: ["orbit"], as: null, split: {} },
      });
      await act(book, { type: "send-feedback" });
      const [change] = (await book.readState(agent)).changes;
      return change?.version ?? "";
    };
    const report = (version: string) =>
      book.markAddressed(
        { decision: "shape", text: "Done.", version },
        "Codex",
      );
    const old = await send();
    const file = JSON.parse(read("design-review.json")) as {
      decisions: object[];
    };
    file.decisions = file.decisions.map((decision) => ({
      ...decision,
      description: "In every state.",
    }));
    write("design-review.json", JSON.stringify(file));
    const version = await send();
    expect(await report(old)).toMatchObject({
      error: expect.stringContaining("another one now"),
    });
    expect(await report(version)).toMatchObject({ ok: true });
  });
  it("does not see a sent change that got another item", async () => {
    const book = open();
    await act(book, {
      ...{ type: "decide", decision: "shape" },
      choice: { keep: ["orbit"], as: null, split: {} },
    });
    await act(book, { type: "send-feedback" });
    expect((await book.readState(agent)).changes).toHaveLength(1);
    const { cursor } = await book.waitForEvents({
      ...{ after: null, milliseconds: 0 },
    });
    write(
      "design-review.json",
      read("design-review.json").replace('["button"]', '["button","card"]'),
    );
    expect((await book.readState()).changes).toMatchObject([
      { state: "draft" },
    ]);
    const state = await book.readState(agent);
    expect(state.changes).toEqual([]);
    expect(state.decisions).toMatchObject([{ choice: null }]);
    const next = await book.waitForEvents({ after: cursor, milliseconds: 0 });
    expect(next.events).toMatchObject([
      { type: "change.withdrawn", change: "shape" },
    ]);
  });
  it("cannot judge", async () => {
    const book = open();
    for (const action of [
      { type: "approve", item: "button" },
      { type: "withdraw", item: "button" },
      { type: "report-checks", item: "button", results: [] },
      { type: "confirm-change", decision: "shape", isDone: true },
      { type: "decide", decision: "shape", choice: null },
    ] satisfies Asked<BookAction>[])
      expect(await ask(book, action, agent), action.type).toMatchObject({
        ok: false,
        error: expect.stringContaining("Only the reviewer"),
      });
  });
});
