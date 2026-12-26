import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
import type {
  ApprovalFile,
  ReviewAction,
  ReviewState,
  VariationKey,
} from "../../src/review/contract";
import { createSourceReader } from "../../src/review/sources";

const reviewer = { role: "reviewer" } as const;
const config: DesignKitConfig = {
  schemaVersion: 1,
  kitVersion: "0.4.1",
  framework: "vite",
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

/** Reads one file for each item. A Card uses the Button. */
const files: AppFiles = {
  createSourceReader: () => ({
    read: (items) =>
      Promise.resolve(
        Object.fromEntries(
          items.map(({ id, file }) => {
            const path = file.replace(".stories", "");
            let text = "";
            try {
              text = read(path);
            } catch {
              // The file is moving.
            }
            return [
              id,
              {
                files: { [path]: text },
                uses: id === "card" ? ["button"] : [],
              },
            ];
          }),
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
    return Promise.resolve({
      approvals: Object.fromEntries(
        names.map((name) => [
          name.replace(".json", ""),
          JSON.parse(read(`design-approvals/${name}`)) as ApprovalFile,
        ]),
      ),
      problems: [],
    });
  },
  planApproval: (_, item) =>
    Promise.resolve({
      files: [{ path: `design-approvals/${item.id}.json`, change: "create" }],
      problem: null,
    }),
  runApproval: (options) => approve(options),
  removeApproval: (_, item) => {
    rmSync(join(app, `design-approvals/${item}.json`));
    return Promise.resolve();
  },
};
const writeApproval: AppFiles["runApproval"] = ({ item, record }) => {
  const path = item.file.replace(".stories", "");
  const approval: ApprovalFile = {
    schemaVersion: 1,
    item: item.id,
    name: item.name,
    approvedBy: "Ada",
    approvedAt: new Date().toISOString(),
    ...record,
    files: { [path]: read(path) },
  };
  write(`design-approvals/${item.id}.json`, JSON.stringify(approval));
  return Promise.resolve({ ok: true, item: item.id, approval });
};

function open(appFiles: AppFiles | undefined = files): ReviewBook {
  const book = createReviewBook({
    appDir: app,
    config,
    colorSchemes: ["light"],
    readIndex: () =>
      isStorybookBroken
        ? Promise.reject(new Error("Storybook returned HTTP 500."))
        : Promise.resolve({ entries: index }),
    files: appFiles,
  });
  books.push(book);
  return book;
}
async function act(book: ReviewBook, action: ReviewAction) {
  const result = await book.act(action, reviewer);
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
    const { items } = await book.readProject();
    expect(Object.keys(state.items).sort()).toEqual(
      items.map(({ id }) => id).sort(),
    );
    expect(state.items.card).toMatchObject({
      status: "waiting",
      uses: ["button"],
    });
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
              approvedBy: "Ada",
              approvedAt: "2026-01-01T00:00:00.000Z",
              decisions: [],
              variations: keys,
              waived: [],
              files: { "src/ui/button.tsx": "22" },
            }),
          ),
      ],
      ["design-review.json", () => write("design-review.json", "{")],
      ["an action of another studio", () => finish(open(), "card")],
    ];
    for (const [name, change] of changes) {
      await change();
      const next = (await book.readState()).revision;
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
    const refused = await book.act(
      { type: "approve", item: "button" },
      reviewer,
    );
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
  it("follows design-kit.json, and keeps the last one while it is broken", async () => {
    const book = open();
    const groupOf = async () =>
      (await book.readProject()).items.find(({ id }) => id === "card")?.group;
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
    const { devices } = await book.readProject();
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
    const first = one.act({ type: "approve", item: "button" }, reviewer);
    await begun;
    expect(
      await two.act({ type: "approve", item: "button" }, reviewer),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("Another studio"),
    });
    release();
    expect((await first).ok).toBe(true);
    expect(statusOf(await two.readState(), "button")).toBe("approved");
  });
});

describe("approve", () => {
  it("needs a complete review", async () => {
    const book = open();
    approve = () => Promise.reject(new Error("It must not run."));
    expect(
      await book.act({ type: "approve", item: "button" }, reviewer),
    ).toMatchObject({
      ok: false,
      error:
        "Button is not ready. Approve 3 more variations. Check 3 more variations.",
    });
    expect(
      await book.act({ type: "approve", item: "x" }, reviewer),
    ).toMatchObject({ ok: false, error: 'There is no item "x".' });
  });
  it("answers other requests while it runs", async () => {
    const book = open();
    await finish(book, "button");
    const { begun, release } = holdApproval();
    const running = book.act({ type: "approve", item: "button" }, reviewer);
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
    const refused: ReviewAction[] = [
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
      expect(await book.act(action, reviewer), action.type).toMatchObject({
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
    expect(
      await book.act({ type: "approve", item: "button" }, reviewer),
    ).toMatchObject({ ok: false, error: "Button is already approved." });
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
    const failed = await book.act(
      { type: "approve", item: "button" },
      reviewer,
    );
    expect(failed).toMatchObject({
      ok: false,
      error: "A test fails.",
      details: "1 !== 2",
      state: { approving: null },
    });
    approve = () => Promise.reject(new Error("The disk is full."));
    expect(
      await book.act({ type: "approve", item: "button" }, reviewer),
    ).toMatchObject({ ok: false, error: "The disk is full." });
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
      return book.act({ type: "approve", item: "button" }, reviewer);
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
    const result = await book.act(
      { type: "approve", item: "button" },
      reviewer,
    );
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
  it("ends before the book closes", async () => {
    const book = open();
    await finish(book, "button");
    const { begun, release } = holdApproval();
    const running = book.act({ type: "approve", item: "button" }, reviewer);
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
  it("approves, finds a change behind an import, and withdraws", async () => {
    const book = open(real);
    expect((await book.readState()).items.card).toMatchObject({
      status: "waiting",
      uses: ["button"],
    });
    expect(await book.planApproval("button")).toEqual({
      files: [{ path: "design-approvals/button.json", change: "create" }],
      problem: null,
    });
    for (const id of ["button", "card"]) {
      await finish(book, id);
      const { state } = await act(book, { type: "approve", item: id });
      expect(statusOf(state, id)).toBe("approved");
    }
    expect(JSON.parse(read("design-approvals/button.json"))).toMatchObject({
      approvedBy: "Ada Lovelace",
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
    const moveButton = (alsoChange = () => {}): AppFiles => ({
      ...real,
      runApproval: async (options) => {
        for (const name of ["button.tsx", "button.stories.tsx"]) {
          write(`src/ui/${name}`, read(`src/components/${name}`));
          rmSync(join(app, `src/components/${name}`));
        }
        for (const name of ["card.tsx", "card.stories.tsx"]) {
          const path = `src/components/${name}`;
          write(path, read(path).replace('"./button"', '"../ui/button"'));
        }
        alsoChange();
        index = {
          ...index,
          ...entry("button", "Button", "./src/ui/button.stories.tsx"),
        };
        return real.runApproval({
          ...options,
          item: { ...options.item, file: "src/ui/button.stories.tsx" },
        });
      },
    });
    beforeEach(() => {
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

describe("withdraw", () => {
  it("deletes the approval and keeps the rest of the review", async () => {
    const book = open();
    expect(
      await book.act({ type: "withdraw", item: "button" }, reviewer),
    ).toMatchObject({
      ok: false,
      error: "Button has no approval to withdraw.",
    });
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
  it("sees a change once it is sent, and says when it is built", async () => {
    const book = open();
    await act(book, {
      type: "decide",
      decision: "shape",
      choice: { keep: ["orbit"], as: null, split: {} },
    });
    const hidden = await book.readState(agent);
    expect(hidden.changes).toEqual([]);
    expect(hidden.decisions[0]).toMatchObject({
      choice: null,
      isSettled: false,
    });
    expect(hidden.items.button?.changes).toEqual([]);
    expect((await book.readState()).changes).toHaveLength(1);
    expect(
      (await book.markAddressed({ decision: "shape", text: "x" }, "Codex")).ok,
    ).toBe(false);
    await act(book, { type: "send-changes" });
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
  it("cannot judge", async () => {
    const book = open();
    for (const action of [
      { type: "approve", item: "button" },
      { type: "withdraw", item: "button" },
      { type: "report-checks", item: "button", results: [] },
      { type: "confirm-change", decision: "shape", isDone: true },
      { type: "decide", decision: "shape", choice: null },
    ] satisfies ReviewAction[])
      expect(await book.act(action, agent), action.type).toMatchObject({
        ok: false,
        error: expect.stringContaining("Only the reviewer"),
      });
  });
});
