import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDoctor } from "../../src/cli/doctor";
import { runPromote } from "../../src/cli/promote";
import { DEFAULT_PATHS, readDesignKitConfig } from "../../src/core/config";
import { toPosixPath } from "../../src/core/stories";
import {
  type CommandOutput,
  type RunCommand,
  runCommand,
  sha256,
} from "../../src/core/transaction";
import {
  type ApprovalDeps,
  type ApprovalRecord,
  planApproval,
  planWithdrawal,
  readApprovals,
  removeApproval,
  runApproval,
} from "../../src/review/approvals";
import {
  type FileChange,
  followChanges,
  hashSource,
} from "../../src/review/approval-file";
import type { ApprovalFile } from "../../src/review/contract";
import type { ReviewItem } from "../../src/review/items";
import { mergeDevices } from "../../src/review/project";
import { readReviewer } from "../../src/review/reviewer";
import { createSourceReader } from "../../src/review/sources";
import { checkStoryCoverage } from "../../src/vitest/story-coverage";

const { draft: DRAFT, ui: UI } = DEFAULT_PATHS;
const OK: CommandOutput = { status: 0, signal: null, stdout: "", stderr: "" };
const record: ApprovalRecord = {
  decisions: [
    {
      id: "shape",
      name: "Shape",
      items: ["ui-draft-button"],
      options: { round: "A pill" },
      designs: { round: "Round" },
      choice: { keep: ["round"], as: null, split: {} },
    },
  ],
  variations: ["default/desktop/light"],
  devices: mergeDevices(),
  waived: [{ story: "default", rule: "color-contrast" }],
};
/** What the dialog listed for the draft before a file broke. */
const MOVES = ["button.stories.tsx", "button.tsx"].map((name) => ({
  ...{ path: `${DRAFT}/${name}`, to: `${UI}/${name}` },
  change: "move" as const,
}));

/** The repository. */
let root: string;
/** The app in it. */
let dir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "design-kit-approve-"));
  dir = join(root, "apps/web");
  mkdirSync(dir, { recursive: true });
  // The global config of this computer must not name the reviewer.
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(dir, "no-config"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  execFileSync("git", ["init", "-q"], { cwd: root });
  git("config", "user.name", "Ada Lovelace");
  git("config", "user.email", "ada@example.com");
  write("package.json", '{ "name": "app", "packageManager": "pnpm@12.21.0" }');
  write(
    ".storybook/main.ts",
    'export default { addons: ["@storybook/addon-vitest"] };\n',
  );
  write(
    "vitest.config.ts",
    'import { createStorybookTestProject } from "@devdogsuga/design-kit/vitest";\nexport default { test: { projects: [createStorybookTestProject({ rootDir: "." })] } };\n',
  );
  write(
    "tsconfig.json",
    '{ "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }',
  );
  write(
    "components.json",
    '{ "tailwind": { "css": "src/app.css" }, "aliases": { "ui": "~/components/ui" } }',
  );
  configure();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
const read = (path: string) => readFileSync(join(dir, path), "utf8");
const exists = (path: string) => existsSync(join(dir, path));

function write(path: string, content: string): void {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function configure(exclude: string[] = []): void {
  write(
    "design-kit.json",
    JSON.stringify({
      schemaVersion: 1,
      kitVersion: "0.4.1",
      framework: "vite",
      paths: { ...DEFAULT_PATHS, theme: "src/app.css" },
      ...(exclude.length > 0 && { storyCoverage: { exclude } }),
    }),
  );
}

function component(
  folder: string,
  name: string,
  { status = "proposed", code = "" } = {},
): ReviewItem {
  write(`${folder}/${name}.tsx`, `${code}export const Button = () => null;\n`);
  write(
    `${folder}/${name}.stories.tsx`,
    `import { Button } from "./${name}";\nexport default { component: Button, tags: ["${status}"] };\nexport const Default = {};\n`,
  );
  return item(
    `${folder}/${name}.stories.tsx`,
    `${folder.split("/").at(-1)}-${name}`,
  );
}

function item(
  file: string,
  id: string,
  kind: ReviewItem["kind"] = "component",
): ReviewItem {
  return {
    id,
    name: "Button",
    group: "Other",
    kind,
    file,
    status: "proposed",
    stories: [{ id: `${id}--default`, slug: "default", name: "Default" }],
    otherFiles: [],
    isBuilt: true,
    versions: [],
  };
}

/** Real Git, and a stand-in for ESLint and the story tests. */
const runner =
  (tool: RunCommand = () => OK): RunCommand =>
  (command, args, options) =>
    command === "git"
      ? runCommand(command, args, options)
      : tool(command, args, options);

const options = () => ({ appDir: dir, config: readDesignKitConfig(dir) });

/** What the studio showed to the reviewer. */
async function reviewOf(target: ReviewItem, items = [target]) {
  const sources = await createSourceReader(options()).read(items);
  return sources[target.id]!.files;
}

async function approve(
  target: ReviewItem,
  listed: () => ReviewItem[] = () => [
    { ...target, id: "ui-button", file: `${UI}/button.stories.tsx` },
  ],
  deps: ApprovalDeps = {},
  more: Partial<Parameters<typeof runApproval>[0]> = {},
) {
  const steps: string[] = [];
  const { files: planned } = await planApproval(options(), target, {
    runCommand: runner(),
  });
  return runApproval(
    {
      planned,
      ...options(),
      item: target,
      record,
      onStep: (step) => steps.push(step),
      listItems: async () => listed(),
      items: [target],
      reviewed: await reviewOf(target, more.items && [...more.items]),
      confirm: async () => null,
      ...more,
    },
    { runCommand: runner(), indexTimeoutMs: 0, ...deps },
  ).then((outcome) => ({ outcome, steps }));
}

function readTree(): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .map((entry) => ({
        entry,
        path: toPosixPath(
          join(entry.parentPath, entry.name).slice(dir.length + 1),
        ),
      }))
      .filter(({ path }) => !path.startsWith(".git"))
      .map(({ entry, path }) => [path, entry.isFile() ? read(path) : ""]),
  );
}

/** Runs an approval that must fail, and checks that no file changed. */
async function expectFailure(...args: Parameters<typeof approve>) {
  const before = readTree();
  const { outcome } = await approve(...args);
  expect(readTree()).toEqual(before);
  if (outcome.ok) throw new Error("The approval passed.");
  return outcome;
}

/** What doctor says about the approvals. */
async function warnings(): Promise<string[]> {
  const { diagnostics } = await runDoctor(
    {
      cwd: dir,
      yes: true,
      json: true,
      dryRun: false,
      strict: false,
      skipStorybook: true,
    },
    { run: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
  );
  return diagnostics
    .filter(({ id }) => id.startsWith("approvals."))
    .map(({ message }) => message);
}

describe("an item that stays in its place", () => {
  it("gets only the file", async () => {
    write("src/lib/a.ts", "// a\n");
    const page = component("src/routes", "home", {
      code: 'import "../lib/a";\n',
    });
    const before = readTree();
    const { outcome, steps } = await approve(page);
    const path = "design-approvals/routes-home.json";
    expect(outcome).toMatchObject({
      ok: true,
      item: "routes-home",
      changes: [
        {
          from: path,
          to: path,
          before: "",
          after: hashSource(readFileSync(join(dir, path))),
        },
      ],
    });
    expect(steps).toEqual(["Writing the approval file"]);
    const { [path]: text, "design-approvals": _, ...rest } = readTree();
    expect(rest).toEqual(before);
    expect(JSON.parse(text!)).toEqual({
      schemaVersion: 1,
      item: "routes-home",
      name: "Button",
      proposedBy: "Ada Lovelace",
      approvedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      ...record,
      storyFile: "src/routes/home.stories.tsx",
      files: {
        "src/lib/a.ts": sha256("// a\n"),
        "src/routes/home.stories.tsx": sha256(
          read("src/routes/home.stories.tsx"),
        ),
        "src/routes/home.tsx": sha256(read("src/routes/home.tsx")),
      },
    });
    expect(text).not.toContain("example.com");
    expect((await readApprovals(dir)).approvals["routes-home"]).toEqual(
      outcome.ok && outcome.approval,
    );
  });

  it("covers an MDX page", async () => {
    write("src/design/Foundations.mdx", "# Foundations\n");
    const { outcome } = await approve(
      item("src/design/Foundations.mdx", "foundations--docs", "docs"),
    );
    expect(outcome.ok && Object.keys(outcome.approval.files)).toEqual([
      "src/design/Foundations.mdx",
    ]);
  });
});

describe("an item with a file whose imports nobody can read", () => {
  /** The files of the item, as a studio reads them after the approval. */
  const isCurrent = async (approval: ApprovalFile) => {
    const moved = item(approval.storyFile ?? "", approval.item);
    expect(await reviewOf(moved)).toEqual(approval.files);
  };
  const files = () => {
    write("src/lib/other.ts", "export const other = 1;\n");
    write("src/lib/ink.styl", "$ink = red\n");
  };

  it("keeps its approval when Git gets the files later", async () => {
    files();
    const page = component("src/routes", "home", {
      code: 'import "../lib/ink.styl";\n',
    });
    const { outcome } = await approve(page);
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.approval.files).toHaveProperty("src/lib/other.ts");
    await isCurrent(outcome.approval);
    git("add", "-A");
    git("commit", "-q", "-m", "all");
    await isCurrent(outcome.approval);
  });

  it("keeps its approval when Approve moves a draft of the same package", async () => {
    files();
    const page = component("src/routes", "home", {
      code: 'import "../lib/ink.styl";\n',
    });
    const draft = component(DRAFT, "button");
    const { outcome } = await approve(page);
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.approval.files).toHaveProperty(`${DRAFT}/button.tsx`);
    expect((await approve(draft)).outcome).toMatchObject({ ok: true });
    const { approvals } = await readApprovals(dir);
    await isCurrent(approvals["routes-home"]!);
  });

  it("keeps its approval when Approve takes a draft off the coverage list", async () => {
    files();
    configure([`${DRAFT}/button.tsx`]);
    const page = component("src/routes", "home", {
      code: 'import "../lib/ink.styl";\n',
    });
    const draft = component(DRAFT, "button");
    expect((await approve(page)).outcome).toMatchObject({ ok: true });
    expect((await approve(draft)).outcome).toMatchObject({ ok: true });
    const { approvals } = await readApprovals(dir);
    await isCurrent(approvals["routes-home"]!);
  });

  it("keeps its approval while the studio saves its own files", async () => {
    files();
    const page = component("src/routes", "home", {
      code: 'import "../lib/ink.styl";\n',
    });
    const { outcome } = await approve(page);
    if (!outcome.ok) throw new Error(outcome.error);
    write(".design-kit/review.json", "{}");
    write("design-review.json", "{}");
    write("design-approvals/other.json", "{}");
    configure([`${UI}/other.tsx`]);
    await isCurrent(outcome.approval);
  });

  it("opens again after a withdrawal changes a story of the package", async () => {
    files();
    const page = component("src/routes", "home", {
      code: 'import "../lib/ink.styl";\n',
    });
    expect((await approve(component(DRAFT, "button"))).outcome.ok).toBe(true);
    const { outcome } = await approve(page);
    if (!outcome.ok) throw new Error(outcome.error);
    const story = `${UI}/button.stories.tsx`;
    expect(await withdraw(item(story, "ui-button"))).toBeNull();
    const { [story]: now, ...rest } = await reviewOf(page);
    const { [story]: before, ...others } = outcome.approval.files;
    expect(now).not.toBe(before);
    expect(rest).toEqual(others);
  });

  it.each([true, false])(
    "moves a draft, with its files in Git: %s",
    async (isTracked) => {
      files();
      write(
        "design-review.json",
        JSON.stringify({
          schemaVersion: 1,
          designs: [{ id: "round", name: "Round" }],
          items: [
            { id: "ui-draft-button", name: "Button", versions: { round: "a" } },
          ],
          decisions: [],
        }),
      );
      write(`${DRAFT}/button.styl`, '@import "../../lib/ink"\n');
      write(`${DRAFT}/button.extra.styl`, "a\n");
      const draft = component(DRAFT, "button", {
        code: 'import "./button.styl";\n',
      });
      if (isTracked) {
        git("add", "-A");
        git("commit", "-q", "-m", "all");
      }
      const { outcome } = await approve(draft);
      if (!outcome.ok) throw new Error(outcome.error);
      await isCurrent(outcome.approval);
      git("add", "-A");
      git("commit", "-q", "-m", "moved");
      await isCurrent(outcome.approval);
    },
  );
});

describe("a draft", () => {
  it("moves first, and the file has the new id and the new hashes", async () => {
    const draft = component(DRAFT, "button");
    write("src/routes/index.tsx", 'import "~/components/ui-draft/button";\n');
    const tools: string[] = [];
    const { outcome, steps } = await approve(draft, undefined, {
      runCommand: runner((_, args) => {
        tools.push(args.join(" "));
        // The approval file is the last change.
        expect(exists("design-approvals")).toBe(false);
        expect(exists(`${UI}/button.tsx`)).toBe(true);
        return OK;
      }),
    });
    expect(outcome).toMatchObject({ ok: true, item: "ui-button" });
    expect(steps).toEqual([
      "Moving the files",
      "Running ESLint",
      "Running the story tests",
      "Waiting for Storybook",
      "Writing the approval file",
    ]);
    expect(tools).toHaveLength(2);
    // The studio's own Storybook would add its script to the tests.
    expect(tools[1]).toContain("storybook tools test run --no-attach");
    expect(exists(`${DRAFT}/button.tsx`)).toBe(false);
    expect(read(`${UI}/button.stories.tsx`)).toContain('"agreed"');
    expect(read("src/routes/index.tsx")).toContain("~/components/ui/button");
    const { approvals, problems } = await readApprovals(dir);
    expect(problems).toEqual([]);
    expect(Object.keys(approvals)).toEqual(["ui-button"]);
    expect(approvals["ui-button"]).toMatchObject({
      storyFile: `${UI}/button.stories.tsx`,
      movedFrom: "ui-draft-button",
      files: {
        [`${UI}/button.tsx`]: sha256(read(`${UI}/button.tsx`)),
      },
    });
  });

  it("waits until Storybook lists the moved story", async () => {
    const draft = component(DRAFT, "button");
    const moved = { ...draft, id: "x", file: `${UI}/button.stories.tsx` };
    let calls = 0;
    const { outcome } = await approve(
      draft,
      () => {
        calls += 1;
        if (calls === 1) throw new Error("Storybook returned HTTP 500.");
        return calls === 2 ? [draft] : [moved];
      },
      { indexTimeoutMs: 5000 },
    );
    expect(outcome).toMatchObject({ ok: true, item: "x" });
    expect(calls).toBe(3);
  });

  it("goes back when Storybook never lists it", async () => {
    const draft = component(DRAFT, "button");
    const failure = await expectFailure(draft, () => {
      throw new Error("Storybook returned HTTP 500.");
    });
    expect(failure.error).toContain("Storybook does not list");
    expect(failure.details).toBe("Storybook returned HTTP 500.");
  });

  it("goes back when a check fails, and returns its output", async () => {
    const draft = component(DRAFT, "button");
    const failure = await expectFailure(draft, undefined, {
      runCommand: runner(() => ({ ...OK, status: 1, stdout: "no-undef" })),
    });
    expect(failure.error).toBe(
      "ESLint failed on the promoted files, so Design-Kit undid the change.",
    );
    expect(failure.details).toBe("The command exited with code 1.\nno-undef");
  });

  it("goes back when the approval file cannot be written", async () => {
    const draft = component(DRAFT, "button");
    const failure = await expectFailure(draft, undefined, {
      transaction: {
        beforeChange: (path) => {
          if (path.includes("design-approvals")) throw new Error("Disk full.");
        },
      },
    });
    expect(failure.error).toBe("Disk full.");
  });

  it.each([
    ["is edited", "// old\n"],
    ["appears", null],
  ])(
    "stops when its approval file %s during the checks",
    async (_name, old) => {
      const file = "design-approvals/ui-button.json";
      if (old !== null) write(file, old);
      const { outcome } = await approve(component(DRAFT, "button"), undefined, {
        runCommand: runner(() => {
          write(file, "// new\n");
          return OK;
        }),
      });
      expect(outcome).toMatchObject({
        ok: false,
        error: expect.stringContaining(`${file} changed`),
      });
      expect(read(file)).toBe("// new\n");
      expect(exists(`${DRAFT}/button.tsx`)).toBe(true);
    },
  );

  it("goes back when a file changes during the checks", async () => {
    write("src/lib/a.ts", "// reviewed\n");
    const draft = component(DRAFT, "button", {
      code: 'import "../../lib/a";\n',
    });
    const { outcome } = await approve(draft, undefined, {
      runCommand: runner(() => {
        write("src/lib/a.ts", "// edited\n");
        return OK;
      }),
    });
    expect(outcome).toEqual({
      ok: false,
      error:
        "src/lib/a.ts changed during the approval, so nothing was approved. Review the item again.",
    });
    expect(exists("design-approvals")).toBe(false);
    expect(exists(`${DRAFT}/button.tsx`)).toBe(true);
    // The edit of someone else stays.
    expect(read("src/lib/a.ts")).toBe("// edited\n");
  });

  it("does not stop other work while the checks run", async () => {
    const draft = component(DRAFT, "button");
    let finish = () => {};
    const waiting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const running = approve(draft, undefined, {
      runCommand: runner(async () => {
        await waiting;
        return OK;
      }),
    });
    await vi.waitFor(() => expect(exists(`${UI}/button.tsx`)).toBe(true));
    expect((await readApprovals(dir)).approvals).toEqual({});
    finish();
    expect((await running).outcome.ok).toBe(true);
  });

  it("stays when it imports another draft", async () => {
    component(DRAFT, "icon");
    const draft = component(DRAFT, "button", { code: 'import "./icon";\n' });
    const failure = await expectFailure(draft);
    expect(failure.error).toContain("still in the draft folder");
    const plan = await planApproval(options(), draft);
    expect(plan.files).toEqual([]);
    expect(plan.problem).toContain("still in the draft folder");
  });

  it("must be in what its story shows", async () => {
    const draft = component(DRAFT, "button");
    write(
      draft.file,
      'export default { tags: ["proposed"] };\nexport const Default = { render: () => null };\n',
    );
    const text = `${draft.file} does not import ${DRAFT}/button.tsx`;
    expect(
      (await planApproval(options(), draft, { runCommand: runner() })).problem,
    ).toContain(text);
    expect((await expectFailure(draft)).error).toContain(text);
  });

  it("must have all of its stories in one file", async () => {
    const draft = {
      ...component(DRAFT, "button"),
      otherFiles: ["src/more.stories.tsx"],
    };
    const text = `${draft.file} and src/more.stories.tsx have stories with the same component id`;
    expect(
      (await planApproval(options(), draft, { runCommand: runner() })).problem,
    ).toContain(text);
    expect((await expectFailure(draft)).error).toContain(text);
  });

  it("must be directly in the draft folder", async () => {
    const draft = component(`${DRAFT}/forms`, "button");
    const failure = await expectFailure(draft);
    expect(failure.error).toContain(`in a folder below ${DRAFT}`);
  });
});

describe("what the reviewer did not see", () => {
  const shared = "src/lib/shared.ts";
  const ready = async () => {
    write(shared, "export const gap = 4;\n");
    const draft = component(DRAFT, "button", {
      code: 'import "../../lib/shared";\n',
    });
    return { draft, reviewed: await reviewOf(draft) };
  };
  const notCalled = runner(() => {
    throw new Error("The checks ran.");
  });

  it("stops a draft before it moves", async () => {
    const { draft, reviewed } = await ready();
    write(shared, "export const gap = 8;\n");
    const failure = await expectFailure(
      draft,
      undefined,
      { runCommand: notCalled },
      { reviewed },
    );
    expect(failure.error).toBe(
      `${shared} changed after the review, so nothing was approved. Review the item again.`,
    );
  });

  it("stops an item that stays in its place", async () => {
    const page = component("src/routes", "home");
    const reviewed = await reviewOf(page);
    write(page.file, `${read(page.file)}export const Other = {};\n`);
    const failure = await expectFailure(page, undefined, {}, { reviewed });
    expect(failure.error).toContain(`${page.file} changed after the review`);
  });

  it("stops when the draft changes while the move is prepared", async () => {
    const { draft, reviewed } = await ready();
    const { outcome } = await approve(
      draft,
      undefined,
      { runCommand: notCalled },
      {
        reviewed,
        onStep: () =>
          write(`${DRAFT}/button.tsx`, 'import "../../lib/shared";\n'),
      },
    );
    expect(outcome).toMatchObject({
      ok: false,
      error: expect.stringContaining(`${DRAFT}/button.tsx changed after`),
    });
    expect(read(`${DRAFT}/button.tsx`)).toBe('import "../../lib/shared";\n');
    expect(exists(`${UI}/button.tsx`)).toBe(false);
  });

  it("stops when a file changes during the move", async () => {
    const { draft, reviewed } = await ready();
    const { outcome } = await approve(
      draft,
      undefined,
      {
        runCommand: notCalled,
        transaction: {
          beforeChange: () => write(shared, "export const gap = 8;\n"),
        },
      },
      { reviewed },
    );
    expect(outcome).toMatchObject({
      ok: false,
      error: expect.stringContaining(`${shared} changed during the approval`),
    });
    expect(exists(`${DRAFT}/button.tsx`)).toBe(true);
  });

  it("stops when the story changes while the checks run, and keeps the edit", async () => {
    const { draft, reviewed } = await ready();
    const story = `${UI}/button.stories.tsx`;
    const original = read(draft.file);
    const { outcome } = await approve(
      draft,
      undefined,
      {
        runCommand: runner(() => {
          write(story, `${read(story)}export const New = {};\n`);
          return OK;
        }),
      },
      { reviewed },
    );
    if (outcome.ok) throw new Error("The approval passed.");
    expect(outcome.error).toContain(`${story} changed during the approval`);
    expect(outcome.error).toContain(`${story} has a change that Design-Kit`);
    expect(read(story)).toContain("New");
    expect(read(draft.file)).toBe(original);
    expect(exists("design-approvals")).toBe(false);
  });

  it("stops when a file changes during the last question", async () => {
    const { draft, reviewed } = await ready();
    const { outcome } = await approve(draft, undefined, undefined, {
      reviewed,
      confirm: async () => {
        write(shared, "export const gap = 8;\n");
        return null;
      },
    });
    expect(outcome).toMatchObject({
      ok: false,
      error: expect.stringContaining(`${shared} changed during the approval`),
    });
    expect(exists("design-approvals")).toBe(false);
  });
});

describe("the last question", () => {
  it.each([DRAFT, "src/routes"])(
    "comes after the checks, and its answer stops the approval in %s",
    async (folder) => {
      const target = component(folder, "button");
      const steps: string[] = [];
      const failure = await expectFailure(
        target,
        undefined,
        {},
        {
          onStep: (step) => steps.push(step),
          confirm: async () => {
            steps.push("confirm");
            expect(exists("design-approvals")).toBe(false);
            return "The phone width changed. Review the item again.";
          },
        },
      );
      expect(failure.error).toBe(
        "The phone width changed. Review the item again.",
      );
      expect(steps.slice(-2)).toEqual(["Writing the approval file", "confirm"]);
    },
  );
});

it("ends an approval when its story file changes", async () => {
  await approve(component("src/routes", "home"));
  expect(await warnings()).toEqual([]);
  const story = "src/routes/home.stories.tsx";
  write(story, `${read(story)}Default.args = { label: "Other" };\n`);
  expect(await warnings()).toEqual([
    `Button is not the version that Ada Lovelace approved: ${story} changed.`,
  ]);
});

describe("the approval of another item", () => {
  const FILE = "design-approvals/routes-home.json";
  const STORY = "src/routes/home.stories.tsx";

  /** Only the story of the page imports the draft. */
  const withNewId = (text: string) =>
    text.replace('"items": ["ui-draft-button"]', '"items": ["ui-button"]');
  async function approvePage() {
    const draft = component(DRAFT, "button");
    write(
      `${DRAFT}/button.css`,
      '@import "../ui/base.css";\n.button { color: red; }\n',
    );
    write(`${UI}/base.css`, "");
    write(
      `${DRAFT}/button.tsx`,
      `import "./button.css";\n${read(`${DRAFT}/button.tsx`)}`,
    );
    const page = component("src/routes", "home");
    write(STORY, `import "~/components/ui-draft/button";\n${read(STORY)}`);
    const { outcome } = await approve(
      page,
      undefined,
      {},
      { items: [draft, page] },
    );
    expect(outcome).toMatchObject({ ok: true });
    return { draft, page };
  }

  it("follows the draft that its story imports", async () => {
    const { draft, page } = await approvePage();
    const before = JSON.parse(read(FILE)) as ApprovalFile;
    expect(
      await planApproval(options(), draft, { runCommand: runner() }),
    ).toMatchObject({
      problem: null,
      files: expect.arrayContaining([{ path: FILE, change: "update" }]),
    });
    const { outcome } = await approve(draft);
    expect(outcome).toMatchObject({ ok: true });
    expect(read(STORY)).toContain("~/components/ui/button");
    const after = JSON.parse(read(FILE)) as ApprovalFile;
    expect(after).toEqual({
      ...before,
      // The decision was about the draft too.
      decisions: [{ ...before.decisions[0], items: ["ui-button"] }],
      files: await reviewOf(page),
    });
    expect(Object.keys(after.files)).toContain(`${UI}/button.tsx`);
    expect(await warnings()).toEqual([]);
    if (!outcome.ok) return;
    // The list accounts for every difference in the files of the page.
    expect(followChanges(before.files, outcome.changes)).toEqual(after.files);
    expect(
      outcome.changes.map(({ from, to }) => `${from} > ${to}`).sort(),
    ).toEqual(
      [
        ...["button.css", "button.stories.tsx", "button.tsx"].map(
          (name) => `${DRAFT}/${name} > ${UI}/${name}`,
        ),
        `${FILE} > ${FILE}`,
        "design-approvals/ui-button.json > design-approvals/ui-button.json",
        `${STORY} > ${STORY}`,
      ].sort(),
    );
    for (const { to, before: old, after: hash } of outcome.changes) {
      expect(hash).toBe(hashSource(readFileSync(join(dir, to))));
      expect(old === "").toBe(to === "design-approvals/ui-button.json");
    }
  });

  it("does not come back when someone deletes it during failed checks", async () => {
    const { draft } = await approvePage();
    const { outcome } = await approve(draft, undefined, {
      runCommand: runner(() => {
        rmSync(join(dir, FILE), { force: true });
        return { ...OK, status: 1 };
      }),
    });
    expect(outcome).toMatchObject({
      ok: false,
      error: expect.stringContaining(`${FILE} was deleted`),
    });
    expect(exists(FILE)).toBe(false);
    expect(await approve(draft)).toMatchObject({ outcome: { ok: true } });
    expect(Object.keys((await readApprovals(dir)).approvals)).toEqual([
      "ui-button",
    ]);
  });

  it("stays valid behind an index file that the promotion changes", async () => {
    const draft = component(DRAFT, "button");
    write(`${UI}/index.ts`, 'export * from "../ui-draft/button";\n');
    const page = component("src/routes", "home", {
      code: 'import { Button as Base } from "~/components/ui";\nexport { Base };\n',
    });
    const items = [draft, page];
    await approve(page, undefined, {}, { items });
    const before = JSON.parse(read(FILE)) as ApprovalFile;
    expect(Object.keys(before.files)).toContain(`${UI}/index.ts`);
    const { outcome } = await approve(draft, undefined, {}, { items });
    expect(outcome).toMatchObject({ ok: true });
    expect(read(`${UI}/index.ts`)).toBe('export * from "./button";\n');
    const after = JSON.parse(read(FILE)) as ApprovalFile;
    expect(after.files).toEqual(await reviewOf(page));
    expect(await warnings()).toEqual([]);
    expect(outcome.ok && followChanges(before.files, outcome.changes)).toEqual(
      after.files,
    );
  });

  it("stays valid when both import through the app's package.json", async () => {
    write(
      "package.json",
      JSON.stringify({
        name: "app",
        packageManager: "pnpm@12.21.0",
        imports: {
          "#components/*": "./src/components/*.tsx",
          "#tone": "./src/lib/tone.ts",
        },
      }),
    );
    write(
      "components.json",
      '{ "tailwind": { "css": "src/app.css" }, "aliases": { "components": "#components", "ui": "#components/ui" } }',
    );
    write("src/lib/tone.ts", "export const tone = 1;\n");
    const draft = component(DRAFT, "button", { code: 'import "#tone";\n' });
    const page = component("src/routes", "home", {
      code: 'import "#components/ui-draft/button";\n',
    });
    const items = [draft, page];
    const filesOf = async () =>
      (await readApprovals(dir)).approvals["routes-home"]?.files;
    const first = await approve(page, undefined, {}, { items });
    expect(first.outcome).toMatchObject({ ok: true });
    const before = await filesOf();
    expect(before).toHaveProperty(["package.json"]);
    const second = await approve(draft, undefined, {}, { items });
    expect(second.outcome).toMatchObject({ ok: true });
    expect(read("src/routes/home.tsx")).toContain("#components/ui/button");
    const after = await filesOf();
    expect(after?.["package.json"]).toBe(before?.["package.json"]);
    expect(after).toEqual(await reviewOf(page));
    expect(await warnings()).toEqual([]);
  });

  it("stops when an index file changes during the last question", async () => {
    write("src/lib/index.ts", 'export { a } from "./values";\n');
    write("src/lib/values.ts", "export const a = 1, b = 2;\n");
    const page = component("src/routes", "home", {
      code: 'import { a } from "~/lib";\n',
    });
    const { outcome } = await approve(
      page,
      undefined,
      {},
      {
        confirm: async () => {
          write("src/lib/index.ts", 'export { b as a } from "./values";\n');
          return null;
        },
      },
    );
    expect(outcome).toMatchObject({
      ok: false,
      error: expect.stringContaining("src/lib/index.ts changed"),
    });
    expect(exists(FILE)).toBe(false);
  });

  it("stays as it is when its file name is no item id", async () => {
    const { draft } = await approvePage();
    const text = read(FILE).replace('"routes-home"', '"routes.home"');
    write("design-approvals/routes.home.json", text);
    const { outcome } = await approve(draft);
    expect(outcome).toMatchObject({ ok: true });
    expect(read("design-approvals/routes.home.json")).toBe(withNewId(text));
  });

  it("goes back when a check fails", async () => {
    const { draft } = await approvePage();
    await expectFailure(draft, undefined, {
      runCommand: runner(() => ({ ...OK, status: 1 })),
    });
  });

  it.each([STORY, `${DRAFT}/button.tsx`])(
    "stays as it is when %s had changed before",
    async (path) => {
      const { draft } = await approvePage();
      write(path, `${read(path)}// edited\n`);
      const before = read(FILE);
      const { outcome } = await approve(draft);
      expect(outcome).toMatchObject({ ok: true });
      expect(read(FILE)).toBe(withNewId(before));
      expect(await warnings()).toEqual([expect.stringContaining(STORY)]);
    },
  );
});

describe("design-review.json", () => {
  const OLD = "ui-draft-button";
  const designs = (id: string) => `{
  "schemaVersion": 1,
  "designs": [{ "id": "round", "name": "Round" }],
  "items": [{ "id": "${id}", "name": "Button", "versions": { "round": "${id}" } }],
  // Ask this first.
  "decisions": [
    { "id": "shape", "name": "Shape", "items": ["${id}"], "options": { "round": "A pill" } }
  ]
}
`;

  it("gets the new id of a moved item", async () => {
    write("design-review.json", designs(OLD));
    const draft = component(DRAFT, "button");
    expect(
      (await planApproval(options(), draft, { runCommand: runner() })).files,
    ).toContainEqual({ path: "design-review.json", change: "update" });
    const { outcome } = await approve(draft, undefined, {
      runCommand: runner(() => {
        // Storybook's own id is known only after the checks.
        expect(read("design-review.json")).toBe(designs(OLD));
        return OK;
      }),
    });
    expect(outcome).toMatchObject({ ok: true, item: "ui-button" });
    expect(read("design-review.json")).toBe(designs("ui-button"));
  });
  it("gives the new id to an approval that only shares the decision", async () => {
    const card = component(UI, "card");
    expect((await approve(card)).outcome).toMatchObject({ ok: true });
    const path = "design-approvals/ui-card.json";
    // A person can add a field of their own.
    write(path, read(path).replace("{", '{ "note": "Ask Ada first.",'));
    const before = JSON.parse(read(path)) as ApprovalFile;
    const draft = component(DRAFT, "button");
    const plan = await planApproval(options(), draft, { runCommand: runner() });
    expect(plan.files).toContainEqual({ path, change: "update" });
    expect((await approve(draft)).outcome).toMatchObject({ ok: true });
    expect(JSON.parse(read(path))).toEqual({
      ...before,
      decisions: [{ ...before.decisions[0], items: ["ui-button"] }],
    });
  });

  it("gets the new id when the old one has an escape", async () => {
    write("design-review.json", designs("\\u0075i-draft-button"));
    expect((await approve(component(DRAFT, "button"))).outcome).toMatchObject({
      ok: true,
    });
    expect(read("design-review.json")).toBe(designs("ui-button"));
  });

  it("stops the approval of a draft while the file is broken", async () => {
    write("design-review.json", "{");
    const draft = component(DRAFT, "button");
    expect(
      (await planApproval(options(), draft, { runCommand: runner() })).problem,
    ).toContain("design-review.json cannot follow");
    expect(
      (await expectFailure(draft, undefined, {}, { planned: MOVES })).error,
    ).toContain("design-review.json cannot follow");
    // A file that stays keeps its id.
    expect(
      (await approve(component("src/routes", "home"))).outcome,
    ).toMatchObject({ ok: true });
  });

  it("keeps an edit from the time of the checks", async () => {
    write("design-review.json", designs(OLD));
    const draft = component(DRAFT, "button");
    await approve(draft, undefined, {
      runCommand: runner(() => {
        write("design-review.json", designs(OLD).replace("A pill", "A circle"));
        return OK;
      }),
    });
    expect(read("design-review.json")).toBe(
      designs("ui-button").replace("A pill", "A circle"),
    );
  });

  it("stops when the file changes right before it is written", async () => {
    write("design-review.json", designs(OLD));
    const edited = designs(OLD).replace("A pill", "A circle");
    const { outcome } = await approve(component(DRAFT, "button"), undefined, {
      transaction: {
        beforeChange: (path) => {
          if (path.endsWith("design-review.json"))
            write("design-review.json", edited);
        },
      },
    });
    expect(outcome).toMatchObject({ ok: false });
    expect(read("design-review.json")).toBe(edited);
    expect(exists(`${DRAFT}/button.tsx`)).toBe(true);
  });

  it("goes back when the approval fails after it", async () => {
    write("design-review.json", designs(OLD));
    const failure = await expectFailure(component(DRAFT, "button"), undefined, {
      transaction: {
        beforeChange: (path) => {
          if (!path.includes("design-approvals")) return;
          expect(read("design-review.json")).toBe(designs("ui-button"));
          throw new Error("The disk is full.");
        },
      },
    });
    expect(failure.error).toContain("The disk is full.");
  });

  it("stays as it is without the id", async () => {
    write("design-review.json", designs("ui-card"));
    const draft = component(DRAFT, "button");
    const plan = await planApproval(options(), draft, { runCommand: runner() });
    expect(plan.files.map(({ path }) => path)).not.toContain(
      "design-review.json",
    );
    expect((await approve(draft)).outcome).toMatchObject({ ok: true });
    expect(read("design-review.json")).toBe(designs("ui-card"));
  });

  it("stops the approval when two items cannot become one", async () => {
    write(
      "design-review.json",
      JSON.stringify({
        schemaVersion: 1,
        designs: [{ id: "round", name: "Round" }],
        items: [
          { id: OLD, name: "Button", versions: { round: "a" } },
          { id: "ui-button", name: "Button", versions: { round: "b" } },
        ],
        decisions: [],
      }),
    );
    const draft = component(DRAFT, "button");
    const text = 'Both items have a version for "round"';
    expect(
      (await planApproval(options(), draft, { runCommand: runner() })).problem,
    ).toContain(text);
    expect(
      (await expectFailure(draft, undefined, {}, { planned: MOVES })).error,
    ).toContain(text);
  });
});

it("ends each approval that a changed color of the theme reaches", async () => {
  write("src/app.css", '@import "./colors.css";\n');
  write("src/colors.css", ":root { --brand: #123456; }\n");
  const button = component(DRAFT, "button");
  const page = component("src/routes", "home", {
    code: 'const box = "bg-brand";\n',
  });
  for (const target of [button, page]) {
    const { outcome } = await approve(target);
    expect(outcome).toMatchObject({ ok: true });
  }
  expect(await warnings()).toEqual([]);
  write("src/colors.css", ":root { --brand: #654321; }\n");
  expect(await warnings()).toEqual([
    "Button is not the version that Ada Lovelace approved: src/colors.css changed.",
  ]);
});

it("approves a draft whose stylesheet the theme imports by its path", async () => {
  write("src/app.css", '@import "./components/ui-draft/button.css";\n');
  const target = component(DRAFT, "button");
  write(`${DRAFT}/button.css`, ".button { color: red; }\n");
  await approve(component("src/routes", "home"));
  const { outcome } = await approve(target);
  expect(outcome).toMatchObject({ ok: true });
  expect(await warnings()).toEqual([]);
  const theme = '@import "./components/ui/button.css";\n';
  expect(read("src/app.css")).toBe(theme);
  const { files } = (await readApprovals(dir)).approvals["ui-button"]!;
  expect(files).toHaveProperty(["src/app.css"]);
  expect(Object.keys(files)).toContain(`${UI}/button.css`);
});

it("covers the same files as the studio, which knows every item", async () => {
  // Its path is between the old and the new folder of the draft.
  write("src/components/ui-old.ts", "");
  write(
    "src/components/impl.tsx",
    'import "./ui-old";\nexport const Button = () => null;\n',
  );
  const button = component(DRAFT, "button");
  // It only exports from another file, and it has a story beside it.
  write(`${DRAFT}/button.tsx`, 'export { Button } from "../impl";\n');
  const card = component("src/components", "card", {
    code: 'import { Button as B } from "./ui-draft/button";\n',
  });
  const moved = {
    ...button,
    id: "ui-button",
    file: `${UI}/button.stories.tsx`,
  };
  const files: Record<string, Record<string, string>> = {};
  for (const [target, items] of [
    [button, [button, card]],
    [card, [moved, card]],
  ] as const) {
    const { outcome } = await approve(
      target,
      () => [moved, card],
      {},
      { items },
    );
    if (!outcome.ok) throw new Error(outcome.error);
    files[outcome.item] = outcome.approval.files;
  }
  const sources = await createSourceReader(options()).read([moved, card]);
  expect(files).toEqual({
    "ui-button": sources["ui-button"]!.files,
    "components-card": sources["components-card"]!.files,
  });
  // A move changes the order, and the text of the file must not depend on it.
  expect(Object.keys(files["ui-button"]!)).toEqual(
    Object.keys(sources["ui-button"]!.files),
  );
  expect(Object.keys(sources["components-card"]!.files)).toContain(
    `${UI}/button.tsx`,
  );
});

it.each([DRAFT, "src/routes"])(
  "refuses a record in %s that the reader of the file would refuse",
  async (folder) => {
    const failure = await expectFailure(
      component(folder, "button"),
      undefined,
      {
        runCommand: runner(() => {
          throw new Error("The checks ran.");
        }),
      },
      { record: { ...record, waived: [{ story: "default", rule: " " }] } },
    );
    expect(failure.error).toBe(
      "Design-Kit cannot write the approval of Button. waived must be a list of stories and rules.",
    );
  },
);

it("stops an approval while an import in Sass leads nowhere", async () => {
  const [home, draft] = (
    [
      ["src/routes", "home"],
      [DRAFT, "card"],
    ] as const
  ).map(([folder, name]) => {
    write(`${folder}/${name}.scss`, '@use "tones";\n');
    return component(folder, name, { code: `import "./${name}.scss";\n` });
  });
  const reason = (sheet: string) =>
    expect.stringMatching(
      new RegExp(`^${sheet}\\.scss imports "tones", and .+ Vite config\\.$`),
    );
  expect((await expectFailure(home!)).error).toEqual(reason("src/routes/home"));
  expect((await expectFailure(draft!)).error).toEqual(reason(`${DRAFT}/card`));
  expect(
    await planApproval(options(), draft!, { runCommand: runner() }),
  ).toEqual({ files: [], problem: reason(`${DRAFT}/card`) });

  write("src/routes/_tones.scss", "");
  const { outcome } = await approve(home!);
  if (!outcome.ok) throw new Error(outcome.error);
  expect(outcome.approval.files).toHaveProperty(["src/routes/_tones.scss"]);
});

describe("a file of another package in the repository", () => {
  const PALETTE = "../../packages/sdk/dist/palette.css";
  const MISSING = "packages/sdk/dist/palette.css is missing. Build @acme/sdk.";
  const CSS = ":root { --brand: red; --other: red; }\n";
  beforeEach(() => {
    write("../../.gitignore", "dist\n");
    write(
      "../../packages/sdk/package.json",
      '{ "name": "@acme/sdk", "exports": { "./*": "./dist/*" } }',
    );
    write(PALETTE, CSS);
    write("node_modules/.keep", "");
    mkdirSync(join(dir, "node_modules/@acme"));
    symlinkSync(
      join(root, "packages/sdk"),
      join(dir, "node_modules/@acme/sdk"),
    );
  });
  const page = () =>
    component("src/routes", "home", {
      code: 'import "@acme/sdk/palette.css";\nimport "~/components/ui-draft/button";\n',
    });

  it("is in the approval, and stays there when a promotion moves a draft", async () => {
    const draft = component(DRAFT, "button");
    const home = page();
    const items = [home, draft];
    const { outcome } = await approve(home, undefined, {}, { items });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.approval.files[PALETTE]).toBe(sha256(CSS));
    expect(await warnings()).toEqual([]);

    // Its own approval, and the other one with a new path.
    const moved = await approve(draft, undefined, {}, { items });
    expect(moved.outcome).toMatchObject({ ok: true });
    const { approvals, problems } = await readApprovals(dir);
    expect(problems).toEqual([]);
    const { files } = approvals["routes-home"]!;
    expect(files[PALETTE]).toBe(sha256(CSS));
    expect(files).toHaveProperty(`${UI}/button.tsx`);
    expect(read(PALETTE)).toBe(CSS);
    expect(await warnings()).toEqual([]);
  });

  it("changes, and doctor names it", async () => {
    await approve(page());
    write(PALETTE, ":root { --brand: blue; }\n");
    expect(await warnings()).toEqual([
      `Button is not the version that Ada Lovelace approved: ${PALETTE} changed.`,
    ]);
  });

  it("is missing, and doctor says what to do", async () => {
    await approve(page());
    rmSync(join(dir, PALETTE));
    expect(await warnings()).toEqual([
      "The approval of Button cannot be checked. packages/sdk/dist/palette.css is missing. Build @acme/sdk, and the approval counts again.",
    ]);
    write(PALETTE, CSS);
    expect(await warnings()).toEqual([]);
  });

  it("stops an approval while it is missing", async () => {
    const home = page();
    const draft = component(DRAFT, "card", {
      code: 'import "@acme/sdk/palette.css";\n',
    });
    rmSync(join(dir, PALETTE));
    expect((await expectFailure(home)).error).toBe(MISSING);
    expect((await expectFailure(draft)).error).toBe(MISSING);
    expect(
      await planApproval(options(), draft, { runCommand: runner() }),
    ).toEqual({ files: [], problem: MISSING });
  });

  it("changes during the approval, and stops it", async () => {
    const home = page();
    const { outcome } = await approve(
      home,
      undefined,
      {},
      {
        confirm: async () => {
          write(PALETTE, ":root {}\n");
          return null;
        },
      },
    );
    expect(outcome).toMatchObject({
      ok: false,
      error: expect.stringContaining(`${PALETTE} changed during the approval`),
    });
  });

  it("follows the rules of the theme in the theme", async () => {
    write("src/app.css", '@import "@acme/sdk/palette.css";\n');
    write("src/design/Foundations.mdx", "# Foundations\n");
    write("src/design/Colors.mdx", "# Colors\n");
    const home = component("src/routes", "home", {
      code: 'const box = "bg-brand";\n',
    });
    const other = component("src/routes", "other");
    const docs = item(
      "src/design/Foundations.mdx",
      "foundations--docs",
      "docs",
    );
    const items = [
      home,
      other,
      docs,
      item("src/design/Colors.mdx", "colors", "docs"),
    ];
    for (const target of [home, docs]) {
      const { outcome } = await approve(target, undefined, {}, { items });
      if (!outcome.ok) throw new Error(outcome.error);
    }
    // The hash of a theme file is not the one of its bytes.
    expect(await warnings()).toEqual([]);
    write(PALETTE, ":root { --brand: red; --other: blue; }\n");
    expect(await warnings()).toEqual([
      `Button is not the version that Ada Lovelace approved: ${PALETTE} changed.`,
    ]);
    rmSync(join(dir, "design-approvals/foundations--docs.json"));
    rmSync(join(dir, PALETTE));
    // Without the palette, the theme gives this item other parts.
    expect(await warnings()).toEqual([
      "The approval of Button cannot be checked. packages/sdk/dist/palette.css is missing. Build @acme/sdk, and the approval counts again.",
    ]);
  });

  it("is refused when the path leaves the repository", async () => {
    await approve(page());
    const path = "design-approvals/routes-home.json";
    const secret = `${root}-secret`;
    write(path, read(path).replace(PALETTE, `../../../${basename(secret)}`));
    expect((await readApprovals(dir)).problems).toEqual([
      expect.stringContaining(
        "files must be relative paths in this repository",
      ),
    ]);
  });
});

it("keeps the approval of a page when a promotion changes the theme", async () => {
  write(
    "src/app.css",
    `@source "./components/ui-draft/button.tsx";\n:root { --brand: red; }\n`,
  );
  const draft = component(DRAFT, "button");
  const home = component("src/routes", "home", {
    code: 'import "~/components/ui-draft/button";\nconst box = "bg-brand";\n',
  });
  const items = [home, draft];
  const { outcome } = await approve(home, undefined, {}, { items });
  if (!outcome.ok) throw new Error(outcome.error);
  expect(await approve(draft, undefined, {}, { items })).toMatchObject({
    outcome: { ok: true },
  });
  expect(read("src/app.css")).toContain("./components/ui/button.tsx");
  expect(await warnings()).toEqual([]);
});

describe("a listed ui component", () => {
  const listed = () => {
    configure([`${UI}/button.tsx`]);
    return component(UI, "button");
  };

  it("keeps its place and its id, and leaves the list", async () => {
    const button = listed();
    const { outcome, steps } = await approve(button, () => {
      throw new Error("Nothing moved, so nobody asks for the items.");
    });
    expect(outcome).toMatchObject({ ok: true, item: "ui-button" });
    expect(steps).not.toContain("Waiting for Storybook");
    expect(readDesignKitConfig(dir).storyCoverage).toBeUndefined();
    expect(read(`${UI}/button.stories.tsx`)).toContain('"agreed"');
  });

  it("can be approved again with the config from before", async () => {
    const button = listed();
    const old = options();
    await approve(button);
    write(`${UI}/button.tsx`, "export const Button = () => 1;\n");
    const outcome = await runApproval(
      {
        ...old,
        planned: (await planApproval(old, button)).files,
        item: button,
        record,
        onStep: () => {},
        listItems: async () => [],
        items: [button],
        reviewed: await reviewOf(button),
        confirm: async () => null,
      },
      { runCommand: runner() },
    );
    expect(outcome.ok && outcome.approval.files).toEqual({
      [`${UI}/button.stories.tsx`]: sha256(read(`${UI}/button.stories.tsx`)),
      [`${UI}/button.tsx`]: sha256("export const Button = () => 1;\n"),
    });
  });
});

describe("a component that was promoted without a review", () => {
  const FILE = "design-approvals/components-ui-button.json";
  const promoted = async (id = "ui-button") => {
    component(DRAFT, "button");
    const result = await runPromote(
      {
        ...{ cwd: dir, components: ["button"], yes: true, json: true },
        ...{ dryRun: false, withDeps: false, skipChecks: false },
      },
      { runCommand: runner(), log: () => {} },
    );
    expect(result.created).toEqual([FILE]);
    return item(`${UI}/button.stories.tsx`, id);
  };

  it("has no approval", async () => {
    await promoted();
    expect(await readApprovals(dir)).toMatchObject({
      approvals: {},
      promoted: [{ proposedBy: "Ada Lovelace", reviewed: false }],
      problems: [],
    });
  });

  it("gets an approval in the same file", async () => {
    const button = await promoted("components-ui-button");
    expect((await planApproval(options(), button)).files).toEqual([
      { path: FILE, change: "update" },
    ]);
    const { outcome } = await approve(button);
    expect(outcome.ok).toBe(true);
    expect(read(FILE)).not.toContain("reviewed");
    expect(Object.keys((await readApprovals(dir)).approvals)).toEqual([
      "components-ui-button",
    ]);
  });

  it("gets an approval under the id that Storybook has", async () => {
    const button = await promoted();
    expect((await planApproval(options(), button)).files).toEqual([
      { path: "design-approvals/ui-button.json", change: "create" },
      { path: FILE, change: "delete" },
    ]);
    await expectFailure(button, undefined, {}, { confirm: async () => "Stop" });
    expect(exists(FILE)).toBe(true);

    const { outcome } = await approve(button);
    expect(outcome.ok).toBe(true);
    expect(exists(FILE)).toBe(false);
    expect(await readApprovals(dir)).toMatchObject({
      approvals: { "ui-button": { storyFile: button.file } },
      promoted: [],
    });
  });
});

describe("planApproval", () => {
  it("lists every change of a draft, and makes none", async () => {
    const draft = component(DRAFT, "button");
    write("src/routes/index.tsx", 'import "~/components/ui-draft/button";\n');
    const before = readTree();
    expect(await planApproval(options(), draft)).toEqual({
      files: [
        {
          path: `${DRAFT}/button.stories.tsx`,
          change: "move",
          to: `${UI}/button.stories.tsx`,
        },
        {
          path: `${DRAFT}/button.tsx`,
          change: "move",
          to: `${UI}/button.tsx`,
        },
        { path: "src/routes/index.tsx", change: "update" },
        { path: "design-approvals/ui-button.json", change: "create" },
      ],
      problem: null,
    });
    expect(readTree()).toEqual(before);
  });

  it("updates an approval that exists", async () => {
    const page = component("src/routes", "home");
    await approve(page);
    expect(await planApproval(options(), page)).toEqual({
      files: [{ path: "design-approvals/routes-home.json", change: "update" }],
      problem: null,
    });
  });

  it("says that the story tests are not set up", async () => {
    const draft = component(DRAFT, "button");
    rmSync(join(dir, "vitest.config.ts"));
    expect((await planApproval(options(), draft)).problem).toContain(
      "the story tests cannot run",
    );
  });

  it("refuses an item that is not built, or that is gone", async () => {
    const page = component("src/routes", "home");
    expect(
      (await planApproval(options(), { ...page, isBuilt: false })).problem,
    ).toBe("Button is not built yet.");
    rmSync(join(dir, page.file));
    expect((await planApproval(options(), page)).problem).toContain(
      "does not exist",
    );
  });
});

describe("the reviewer", () => {
  it("must have a name in Git", async () => {
    const page = component("src/routes", "home");
    git("config", "--unset", "user.name");
    const { problem } = await planApproval(options(), page);
    expect(problem).toBe(
      'Git has no user name. Run git config --global user.name "Your Name".',
    );
    expect((await expectFailure(page)).error).toBe(problem);
  });

  it("may not be an email address", async () => {
    git("config", "user.name", "ada@example.com");
    const reviewer = await readReviewer(dir);
    expect(reviewer).toEqual({
      ok: false,
      error: expect.stringContaining("email address"),
    });
    expect(JSON.stringify(reviewer)).not.toContain("example.com");
  });

  it("needs Git", async () => {
    const reviewer = await readReviewer(dir, () => ({
      ...OK,
      status: null,
      error: new Error("spawn git ENOENT"),
    }));
    expect(reviewer).toMatchObject({
      ok: false,
      error: expect.stringContaining("Git did not start"),
    });
  });
});

/** A program opens the file now, and saves through that handle later. */
function openEarly(path: string) {
  const descriptor = openSync(join(dir, path), "r+");
  return () => {
    writeSync(descriptor, "// ed", 0);
    closeSync(descriptor);
  };
}

it("stops when a program saves the open draft during the checks", async () => {
  const draft = component(DRAFT, "button");
  const file = `${DRAFT}/button.tsx`;
  const save = openEarly(file);
  let isSaved = false;
  const { outcome } = await approve(draft, undefined, {
    runCommand: runner(() => {
      if (!isSaved) save();
      isSaved = true;
      return OK;
    }),
  });
  expect(outcome).toMatchObject({
    ok: false,
    error: expect.stringContaining(file),
  });
  expect(read(file)).toMatch(/^\/\/ ed/);
  expect(exists(`${UI}/button.tsx`)).toBe(false);
  expect(exists("design-approvals/ui-button.json")).toBe(false);
});

/** Withdraws the approval that the item has now. */
async function withdraw(
  target: ReviewItem,
  beforeCommit: Parameters<typeof removeApproval>[4] = async () => {},
) {
  const { [target.id]: approval } = (await readApprovals(dir)).approvals;
  const { version } = await planWithdrawal(options(), target, approval!);
  return removeApproval(options(), target, approval!, version, beforeCommit);
}

describe("a withdrawal", () => {
  const STORY = `${UI}/button.stories.tsx`;
  const APPROVAL = "design-approvals/ui-button.json";
  const button = item(STORY, "ui-button");
  const approveDraft = async () => {
    const { outcome } = await approve(component(DRAFT, "button"));
    if (!outcome.ok) throw new Error(outcome.error);
    return outcome.approval;
  };
  const plan = async (target: ReviewItem) => {
    const { [target.id]: approval } = (await readApprovals(dir)).approvals;
    return planWithdrawal(options(), target, approval!);
  };

  it("takes back the tag, and the component is not approved yet again", async () => {
    await approveDraft();
    const before = readTree();
    const files = [
      { path: STORY, change: "update" },
      { path: "design-kit.json", change: "update" },
      { path: APPROVAL, change: "delete" },
    ];
    const version = expect.stringMatching(/^[0-9a-f]{64}$/);
    expect(await plan(button)).toEqual({ files, problem: null, version });
    expect(readTree()).toEqual(before);

    let changes: readonly FileChange[] = [];
    expect(
      await withdraw(button, async (found) => void (changes = found)),
    ).toBeNull();
    expect(read(STORY)).toBe(before[STORY]!.replace("agreed", "proposed"));
    expect(changes).toEqual([
      {
        ...{ from: STORY, to: STORY },
        before: hashSource(Buffer.from(before[STORY]!)),
        after: hashSource(Buffer.from(read(STORY))),
      },
    ]);
    expect(exists(APPROVAL)).toBe(false);
    expect(exists(`${UI}/button.tsx`)).toBe(true);
    expect(checkStoryCoverage({ rootDir: dir })).toMatchObject({
      excluded: [`${UI}/button.tsx`],
      failures: [],
    });
  });

  it("works without components.json, as Approve does", async () => {
    rmSync(join(dir, "components.json"));
    const approval = await approveDraft();
    expect(approval.item).toBe("ui-button");
    expect(await warnings()).toEqual([]);
    expect(await withdraw(button)).toBeNull();
    expect(read(STORY)).toContain("proposed");
    expect(exists(APPROVAL)).toBe(false);
  });

  it.each(["vue", "dart"])(
    "works for a .%s component that Approve moved",
    async (type) => {
      write(`${DRAFT}/button.${type}`, "text\n");
      write(
        `${DRAFT}/button.stories.ts`,
        `import X from "./button.${type}";\nexport default { component: X, tags: ["proposed"] };\nexport const Default = {};\n`,
      );
      const story = `${UI}/button.stories.ts`;
      const { outcome } = await approve(
        item(`${DRAFT}/button.stories.ts`, "ui-draft-button"),
        () => [item(story, "ui-button")],
      );
      if (!outcome.ok) throw new Error(outcome.error);
      expect(Object.keys(outcome.approval.files)).toContain(
        `${UI}/button.${type}`,
      );
      expect(await withdraw(item(story, "ui-button"))).toBeNull();
      expect(read(story)).toContain('"proposed"');
      expect(read("design-kit.json")).toContain(`${UI}/button.${type}`);
      expect(checkStoryCoverage({ rootDir: dir }).failures).toEqual([]);
    },
  );

  it.each(["vue", "svelte", "astro"])(
    "refuses a story that is a .%s file, and changes nothing",
    async (type) => {
      const file = `src/components/panel.stories.${type}`;
      write(file, "<p>agreed</p>\n");
      const panel = item(file, "components-panel");
      const { outcome } = await approve(panel, () => [panel]);
      if (!outcome.ok) throw new Error(outcome.error);
      const before = readTree();
      await expect(plan(panel)).resolves.toMatchObject({
        problem: expect.stringContaining(`"agreed" in ${file}`),
      });
      expect(readTree()).toEqual(before);
    },
  );

  it("can be approved again, and the files are then as before", async () => {
    await approveDraft();
    const { [APPROVAL]: _, ...before } = readTree();
    await withdraw(button);
    const { outcome } = await approve(button, () => [button]);
    expect(outcome.ok).toBe(true);
    const { [APPROVAL]: again, ...after } = readTree();
    expect(after).toEqual(before);
    expect(again).toBeDefined();
  });

  it("changes only the tag outside the ui folder", async () => {
    const page = component("src/routes", "home", { status: "agreed" });
    await approve(page);
    expect((await plan(page)).files).toEqual([
      { path: "src/routes/home.stories.tsx", change: "update" },
      { path: "design-approvals/routes-home.json", change: "delete" },
    ]);
    const config = read("design-kit.json");
    expect(await withdraw(page)).toBeNull();
    expect(read("src/routes/home.stories.tsx")).toContain('"proposed"');
    expect(read("design-kit.json")).toBe(config);
  });

  it.each(["open", "proposed"])("leaves the tag %s as it is", async (tag) => {
    const page = component("src/routes", "home", { status: tag });
    await approve(page);
    const text = read(page.file);
    expect(await withdraw(page)).toBeNull();
    expect(read(page.file)).toBe(text);
  });

  it("leaves an MDX page as it is", async () => {
    write("src/design/Foundations.mdx", '<Meta tags={["agreed"]} />\n');
    const page = item(
      "src/design/Foundations.mdx",
      "foundations--docs",
      "docs",
    );
    await approve(page);
    expect((await plan(page)).files).toEqual([
      { path: "design-approvals/foundations--docs.json", change: "delete" },
    ]);
    expect(await withdraw(page)).toBeNull();
    expect(read(page.file)).toContain("agreed");
  });

  it("lists a component only once", async () => {
    await approveDraft();
    configure([`./${UI}/button.tsx`]);
    const config = read("design-kit.json");
    expect(await withdraw(button)).toBeNull();
    expect(read("design-kit.json")).toBe(config);
  });

  it("keeps the approval of an item that imports the story", async () => {
    await approveDraft();
    const page = component("src/routes", "home", {
      code: 'import * as stories from "~/components/ui/button.stories";\nexport { stories };\n',
    });
    await approve(page);
    const path = "design-approvals/routes-home.json";
    expect((await plan(button)).files).toContainEqual({
      path,
      change: "update",
    });
    expect(await withdraw(button)).toBeNull();
    const { "routes-home": home } = (await readApprovals(dir)).approvals;
    expect(home?.files).toEqual(await reviewOf(page));
  });

  it("changes nothing when the review cannot be saved", async () => {
    await approveDraft();
    const before = readTree();
    const text = await withdraw(button, async () => {
      expect(read(STORY)).toContain('"proposed"');
      throw new Error("The disk is full.");
    });
    expect(text).toContain("The disk is full.");
    expect(readTree()).toEqual(before);
  });

  it.each([STORY, "design-kit.json"])(
    "keeps an edit that a program saves in %s at the end",
    async (path) => {
      await approveDraft();
      const { [path]: _, ...before } = readTree();
      const save = openEarly(path);
      expect(await withdraw(button, async () => save())).toContain(
        `${path} changed`,
      );
      // The recovery folder keeps the text from before that edit.
      rmSync(join(dir, ".design-kit"), { recursive: true });
      const { [path]: edited, ...after } = readTree();
      expect(edited).toMatch(/^\/\/ ed/);
      expect(after).toEqual(before);
    },
  );

  it("keeps what someone wrote in the story before", async () => {
    await approveDraft();
    write(STORY, `${read(STORY)}// A note.\n`);
    expect(await withdraw(button)).toBeNull();
    expect(read(STORY)).toContain('"proposed"');
    expect(read(STORY)).toContain("// A note.");
  });

  const storyWith = (meta: string) => {
    const page = component("src/routes", "home");
    write(
      page.file,
      `import { Button } from "./home";\nconst base = { tags: ["agreed"] };\nexport default { ${meta}, component: Button };\nexport const Default = {};\n`,
    );
    return page;
  };

  it("says when it cannot change the tag, and changes nothing", async () => {
    const page = storyWith("...base");
    await approve(page);
    const before = readTree();
    const { files, problem } = await plan(page);
    expect(files).toEqual([]);
    expect(problem).toContain(`Set the tag in ${page.file} to "proposed"`);
    expect(await withdraw(page)).toBe(problem);
    expect(readTree()).toEqual(before);
  });

  it("stops when nobody can read the tags, and names the file to delete", async () => {
    const page = storyWith("tags: readTags()");
    await approve(page);
    const before = readTree();
    const { files, problem } = await plan(page);
    expect(files).toEqual([]);
    expect(problem).toContain("cannot read the tags of the story");
    expect(problem).toContain(
      `Correct the tags in ${page.file} and try again, or delete design-approvals/routes-home.json yourself.`,
    );
    expect(await withdraw(page)).toBe(problem);
    expect(readTree()).toEqual(before);
  });

  it("keeps a constant that the story uses for more than the tags", async () => {
    const page = component("src/routes", "home");
    write(
      page.file,
      'import { Button } from "./home";\nconst status = "agreed";\nexport default { component: Button, tags: [status], title: status };\nexport const Default = {};\n',
    );
    await approve(page);
    const before = readTree();
    const { problem } = await plan(page);
    expect(problem).toContain('The tag comes from the constant "status"');
    expect(await withdraw(page)).toBe(problem);
    expect(readTree()).toEqual(before);
  });

  it("stops when the list of files is another one than the person saw", async () => {
    const page = component("src/routes", "home");
    await approve(page);
    const { "routes-home": home } = (await readApprovals(dir)).approvals;
    const { version } = await plan(page);
    const agreed = read(page.file).replace('"proposed"', '"agreed"');
    write(page.file, agreed);
    const before = readTree();
    expect((await plan(page)).version).not.toBe(version);
    expect(
      await removeApproval(options(), page, home!, version, async () => {}),
    ).toContain("Open the list again.");
    expect(readTree()).toEqual(before);
  });
});

describe("removeApproval", () => {
  it("keeps an approval that a program saves until the last step", async () => {
    const page = component("src/routes", "home");
    await approve(page);
    const file = "design-approvals/routes-home.json";
    const save = openEarly(file);
    expect(await withdraw(page, async () => save())).toContain(
      `${file} changed`,
    );
    expect(read(file)).toMatch(/^\/\/ ed/);
  });

  it("names the file with an edit that has no other place", async () => {
    const page = component("src/routes", "home");
    await approve(page);
    const file = "design-approvals/routes-home.json";
    const save = openEarly(file);
    const text = await withdraw(page, async () => {
      save();
      write(file, "saved");
    });
    const copy = /The file with that change is (\S+)\. Try/.exec(text!)?.[1];
    expect(read(copy!)).toMatch(/^\/\/ ed/);
    expect(read(file)).toBe("saved");
  });

  it("deletes one file, and only in design-approvals", async () => {
    const page = component("src/routes", "home");
    await approve(page);
    await approve(component("src/routes", "about"));
    const { "routes-home": home } = (await readApprovals(dir)).approvals;
    const saved: string[] = [];
    const { version } = await planWithdrawal(options(), page, home!);
    const remove = (approval: ApprovalFile) =>
      removeApproval(options(), page, approval, version, async () => {
        expect(exists("design-approvals/routes-home.json")).toBe(false);
        saved.push(approval.item);
      });
    expect(await remove(home!)).toBeNull();
    expect(await remove(home!)).toContain("changed");
    expect(saved).toEqual(["routes-home"]);
    expect(Object.keys((await readApprovals(dir)).approvals)).toEqual([
      "routes-about",
    ]);
    expect(exists(".design-kit")).toBe(false);
    write("secret.json", "{}");
    await expect(remove({ ...home!, item: "../secret" })).rejects.toThrow(
      "is not a Storybook component id",
    );
    expect(exists("secret.json")).toBe(true);
  });
});
