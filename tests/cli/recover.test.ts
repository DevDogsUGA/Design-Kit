import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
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
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDoctor } from "../../src/cli/doctor";
import { type PromoteOptions, runPromote } from "../../src/cli/promote";
import { recoverProject, withFilesLock } from "../../src/cli/recover";
import { runReview } from "../../src/cli/review";
import type { CommandResult } from "../../src/core/cli-types";
import { DEFAULT_PATHS, readDesignKitConfig } from "../../src/core/config";
import { toPosixPath } from "../../src/core/stories";
import type { CommandOutput } from "../../src/core/transaction";
import { runApproval } from "../../src/review/approvals";
import { createReviewBook } from "../../src/review/book";
import type { ReviewAction } from "../../src/review/contract";
import type { ReviewItem } from "../../src/review/items";
import { takeLock } from "../../src/review/lock";
import { mergeDevices } from "../../src/review/project";
import { createSourceReader } from "../../src/review/sources";

const { draft: DRAFT, ui: UI } = DEFAULT_PATHS;
const ROUTE = "src/routes/index.tsx";
const RECOVERY = ".design-kit/recovery";
const LOCK = ".design-kit/files-lock";

let dir: string;
let before: Record<string, string>;
const children: ReturnType<typeof spawn>[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "design-kit-recover-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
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
    '{ "style": "radix-nova", "tailwind": { "css": "src/app.css" }, "aliases": { "ui": "~/components/ui", "hooks": "~/hooks" } }',
  );
  write("src/app.css", "");
  write(
    "design-kit.json",
    JSON.stringify({
      schemaVersion: 1,
      kitVersion: "0.4.1",
      framework: "vite",
      paths: { ...DEFAULT_PATHS, theme: "src/app.css" },
    }),
  );
  write(`${DRAFT}/button.tsx`, "export const Button = () => null;\n");
  write(
    `${DRAFT}/button.stories.tsx`,
    'import { Button } from "./button";\nexport default { component: Button, tags: ["proposed"] };\nexport const Default = {};\n',
  );
  write(`${UI}/old.tsx`, "export const Old = 1;\n");
  write(ROUTE, 'import "~/components/ui-draft/button";\n');
  before = readTree();
});
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const ended = once(child, "exit");
    child.kill("SIGKILL");
    // Windows cannot delete the folder that a process works in.
    await ended;
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const read = (path: string) => readFileSync(join(dir, path), "utf8");
const exists = (path: string) => existsSync(join(dir, path));

function write(path: string, content: string): void {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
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
      .filter(({ path }) => path !== ".git" && !path.startsWith(".git/"))
      .map(({ entry, path }) => [path, entry.isDirectory() ? "" : read(path)]),
  );
}

/** Runs code in a real process. `module` is a source file of the kit. */
function startProcess(file: string, code: string) {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
        import { runnerImport } from ${JSON.stringify(import.meta.resolve("vite"))};
        const { module } = await runnerImport(${JSON.stringify(resolve(import.meta.dirname, "../../src", file))});
        ${code}
      `,
    ],
    { cwd: dir, stdio: ["ignore", "pipe", "pipe"] },
  );
  children.push(child);
  const running = { child, output: "" };
  child.stdout.on("data", (chunk) => (running.output += chunk));
  child.stderr.on("data", (chunk) => (running.output += chunk));
  const closed = new Promise((done) => child.on("close", done));
  return Object.assign(running, { closed });
}

/**
 * Starts a real process that runs a command until its child process would
 * start, and returns the function that kills it. Node alone does not find a
 * source file without its extension, so Vite loads it.
 */
async function startCommand(
  module: "promote" | "add",
  call: string,
): Promise<() => Promise<void>> {
  const running = startProcess(
    `cli/${module}.ts`,
    `
        const { mkdirSync, writeFileSync } = await import("node:fs");
        const options = { cwd: process.cwd(), components: ["button"], yes: true, json: true, dryRun: false };
        const hang = () => {
          process.stdout.write("waiting");
          setInterval(() => {}, 1000);
          return new Promise(() => {});
        };
        ${call}
    `,
  );
  await vi.waitFor(() => expect(running.output).toContain("waiting"), {
    timeout: 20_000,
  });
  return async () => {
    running.child.kill("SIGKILL");
    await running.closed;
  };
}

const startPromote = () =>
  startCommand(
    "promote",
    "await module.runPromote({ ...options, withDeps: false, skipChecks: false }, { log() {}, runCommand: hang });",
  );

/** Kills `promote` during ESLint. */
async function killPromote(): Promise<void> {
  const kill = await startPromote();
  await kill();
  // The state that the next command finds.
  expect(exists(`${DRAFT}/button.tsx`)).toBe(false);
  expect(read(`${UI}/button.stories.tsx`)).toContain('"agreed"');
  expect(read(ROUTE)).toContain("~/components/ui/button");
}

function promote(
  options: Partial<PromoteOptions> = {},
  tools: string[] = [],
  answer = (): CommandOutput => ({
    status: 1,
    signal: null,
    stdout: "",
    stderr: "",
  }),
) {
  return runPromote(
    {
      cwd: dir,
      components: ["button"],
      yes: true,
      json: true,
      dryRun: false,
      withDeps: false,
      skipChecks: false,
      ...options,
    },
    {
      log: () => {},
      runCommand: (command, args) => {
        tools.push([command, ...args].join(" "));
        return answer();
      },
    },
  );
}

const ids = ({ diagnostics }: CommandResult) => diagnostics.map(({ id }) => id);

const doctor = async () => {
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
  return diagnostics.filter(({ id }) => id.startsWith("recovery."));
};

describe("a promote that was killed", () => {
  it("leaves the originals on disk, and the next promote restores the files", async () => {
    await killPromote();
    const [folder] = readdirSync(join(dir, RECOVERY));
    const saved = `${RECOVERY}/${folder}/originals`;
    expect(read(`${saved}/${DRAFT}/button.tsx`)).toBe(
      before[`${DRAFT}/button.tsx`],
    );
    expect(read(`${saved}/${ROUTE}`)).toBe(before[ROUTE]);
    // This app never ran the studio, and Git still ignores the folder.
    const status = execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd: dir,
      encoding: "utf8",
    });
    expect(status).toContain(ROUTE);
    expect(status).not.toContain(".design-kit/");

    const tools: string[] = [];
    // ESLint fails this time, so nothing of the second run stays either.
    const result = await promote({}, tools);
    expect(ids(result)).toEqual(["recovery.restored", "promote.checks-failed"]);
    expect(result.diagnostics[0]).toMatchObject({ severity: "warning" });
    for (const path of [
      `${UI}/button.tsx`,
      `${UI}/button.stories.tsx`,
      `${DRAFT}/button.tsx`,
      `${DRAFT}/button.stories.tsx`,
      ROUTE,
    ]) {
      expect(result.diagnostics[0]?.message).toContain(path);
    }
    expect(tools).toHaveLength(1);
    expect(readTree()).toEqual(before);
  }, 30_000);

  it("is undone before the studio looks for Storybook", async () => {
    await killPromote();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await runReview({
      cwd: dir,
      yes: true,
      json: true,
      dryRun: false,
      port: undefined,
      open: false,
    });
    expect(ids(result)).toEqual(["review.no-storybook"]);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(`${DRAFT}/button.tsx`),
    );
    log.mockRestore();
    expect(readTree()).toEqual(before);
  }, 30_000);

  it("keeps the edits from after the kill, and the original of each file", async () => {
    await killPromote();
    write(`${UI}/button.tsx`, "// edited later\n");
    write(ROUTE, "// edited later\n");
    write(`${UI}/new.tsx`, "// new\n");
    const { diagnostics } = await promote();
    const kept = diagnostics.filter(({ id }) => id === "recovery.file-kept");
    expect(kept.map(({ file }) => file).sort()).toEqual([
      `${UI}/button.tsx`,
      ROUTE,
    ]);
    const copy = /is in (.+)\.$/.exec(
      kept.find(({ file }) => file === ROUTE)?.message ?? "",
    )?.[1];
    expect(read(copy!)).toBe(before[ROUTE]);
    expect(readTree()).toMatchObject({
      [`${UI}/button.tsx`]: "// edited later\n",
      [`${UI}/new.tsx`]: "// new\n",
      [ROUTE]: "// edited later\n",
      [`${DRAFT}/button.tsx`]: before[`${DRAFT}/button.tsx`],
      [`${DRAFT}/button.stories.tsx`]: before[`${DRAFT}/button.stories.tsx`],
    });
    expect(exists(`${UI}/button.stories.tsx`)).toBe(false);
    // The recovery is over, and only the original that someone may need stays.
    expect(await doctor()).toEqual([]);
    expect(ids(await promote())).toEqual(["promote.target-exists"]);
    expect(read(copy!)).toBe(before[ROUTE]);
    expect(
      Object.keys(readTree())
        .filter((path) => path.endsWith("button.tsx"))
        .sort(),
    ).toEqual([`${DRAFT}/button.tsx`, `${UI}/button.tsx`]);
  }, 30_000);

  it("is only reported by doctor and by a dry run", async () => {
    await killPromote();
    const half = readTree();
    expect(await doctor()).toEqual([
      expect.objectContaining({
        id: "recovery.open",
        severity: "warning",
        message: expect.stringContaining(ROUTE),
      }),
    ]);
    expect(ids(await promote({ dryRun: true }))).toContain("recovery.open");
    expect(readTree()).toEqual(half);
  }, 30_000);

  it("is undone when the system gave its process id to another program", async () => {
    await killPromote();
    const [name] = readdirSync(join(dir, RECOVERY));
    const folder = join(dir, RECOVERY, name!);
    appendFileSync(
      join(folder, "journal.jsonl"),
      `${JSON.stringify({ type: "owner", pid: process.ppid, start: "earlier" })}\n`,
    );
    renameSync(folder, folder.replace(/_\d+_/, `_${process.ppid}_`));
    const isKnown = process.platform !== "win32";
    expect(ids(await promote()).includes("recovery.restored")).toBe(isKnown);
  }, 30_000);
});

it("brings design-kit.json back after a kill, also when someone deleted it", async () => {
  const config = JSON.stringify({
    ...JSON.parse(read("design-kit.json")),
    storyCoverage: { exclude: [`${UI}/button.tsx`] },
  });
  write("design-kit.json", config);
  const kill = await startPromote();
  expect(read("design-kit.json")).not.toBe(config);
  rmSync(join(dir, "design-kit.json"));
  await kill();
  const { diagnostics } = await promote({ dryRun: true });
  expect(diagnostics.map(({ id }) => id)).toContain("recovery.open");
  expect(exists("design-kit.json")).toBe(false);
  expect(ids(await promote())).toContain("recovery.restored");
}, 30_000);

describe("a promote that was killed in the middle of a move", () => {
  /** The present name of the draft. */
  const findAside = () =>
    Object.keys(readTree()).filter((path) => /button\.tsx.*\.tmp$/.test(path));

  /** The draft is under another name, and nothing is at the new place yet. */
  async function killMove(): Promise<void> {
    const kill = await startCommand(
      "promote",
      `
        const { writeSync } = await import("node:fs");
        const transaction = {
          beforeChange(path) {
            if (!path.replaceAll("\\\\", "/").endsWith("${UI}/button.tsx")) return;
            writeSync(1, "waiting");
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
          },
        };
        await module.runPromote({ ...options, withDeps: false, skipChecks: false }, { log() {}, transaction });
      `,
    );
    await kill();
    expect(exists(`${DRAFT}/button.tsx`)).toBe(false);
    expect(findAside()).toHaveLength(1);
  }

  it("gets the draft back", async () => {
    await killMove();
    const { diagnostics } = await promote();
    expect(diagnostics[0]).toMatchObject({
      id: "recovery.restored",
      message: expect.stringContaining(`${DRAFT}/button.tsx`),
    });
    expect(readTree()).toEqual(before);
  }, 30_000);

  it("keeps an edit that the kill left under the other name", async () => {
    await killMove();
    write(findAside()[0]!, "// edited\n");
    const { diagnostics } = await promote();
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        id: "recovery.file-kept",
        file: `${DRAFT}/button.tsx`,
      }),
    );
    expect(read(`${DRAFT}/button.tsx`)).toBe("// edited\n");
    expect(findAside()).toEqual([]);
  }, 30_000);

  it.each([
    ["the checks", ROUTE],
    ["the checks", `${DRAFT}/button.tsx`],
  ])(
    "keeps an edit from %s through an open %s",
    async (_when, path) => {
      const descriptor = openSync(join(dir, path), "r+");
      const kill = await startPromote();
      writeSync(descriptor, "// ed", 0);
      closeSync(descriptor);
      await kill();
      const { diagnostics } = await promote();
      expect(diagnostics).toContainEqual(
        expect.objectContaining({ id: "recovery.file-kept", file: path }),
      );
      expect(read(path)).toMatch(/^\/\/ ed/);
      expect(findAside()).toEqual([]);
    },
    30_000,
  );

  it("keeps both edits when the draft was saved at its old place too", async () => {
    await killMove();
    write(findAside()[0]!, "// through an open file\n");
    write(`${DRAFT}/button.tsx`, "// saved\n");
    const { diagnostics } = await promote();
    expect(read(`${DRAFT}/button.tsx`)).toBe("// saved\n");
    const [copy] = findAside();
    expect(read(copy!)).toBe("// through an open file\n");
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        id: "recovery.file-kept",
        message: expect.stringContaining(copy!),
      }),
    );
  }, 30_000);
});

it("does not turn finished work into an error when it cannot tidy up", async () => {
  const result = await withFilesLock(dir, "test", async () => {
    // Nobody can read a folder as a file.
    const ignore = join(dir, ".design-kit/.gitignore");
    rmSync(ignore);
    mkdirSync(ignore);
    return "done";
  });
  expect(result).toBe("done");
});

it("deletes the temporary file of a write that never ended, and no other", async () => {
  await killPromote();
  const [folder] = readdirSync(join(dir, RECOVERY));
  const start: unknown = JSON.parse(
    read(`${RECOVERY}/${folder}/journal.jsonl`).split("\n", 1)[0]!,
  );
  expect(start).toMatchObject({ id: expect.stringMatching(/^[0-9a-f]{12}$/) });
  const { id } = start as { id: string };
  write(`src/routes/.index.tsx.${id}-new.tmp`, 'import "~/comp');
  write("src/routes/.index.tsx.design-kit-new.tmp", "of someone else");
  await promote();
  expect(readTree()).toEqual({
    ...before,
    "src/routes/.index.tsx.design-kit-new.tmp": "of someone else",
  });
}, 30_000);

it("keeps a file that someone emptied after the kill", async () => {
  await killPromote();
  write(ROUTE, "");
  await promote();
  expect(read(ROUTE)).toBe("");
}, 30_000);

describe("while another process works", () => {
  it("leaves the files of a command that still runs", async () => {
    await startPromote();
    const running = readTree();
    expect(await doctor()).toEqual([]);
    expect(await recoverProject(dir)).toEqual([]);
    const refused = await promote();
    expect(refused.exitCode).toBe(1);
    expect(ids(refused)).toEqual(["files.busy"]);
    expect(readTree()).toEqual(running);
  }, 30_000);

  it("restores the files once when three studios find them", async () => {
    await killPromote();
    const studios = [1, 2, 3].map(() =>
      startProcess(
        "cli/recover.ts",
        'console.log("ids", JSON.stringify((await module.recoverProject(process.cwd())).map(({ id }) => id)));',
      ),
    );
    await Promise.all(studios.map(({ closed }) => closed));
    expect(studios.map(({ output }) => output.trim()).sort()).toEqual([
      'ids ["recovery.restored"]',
      "ids []",
      "ids []",
    ]);
    expect(readTree()).toEqual(before);
  }, 30_000);

  it("needs no lock when only an original is left from a recovery", async () => {
    await killPromote();
    write(ROUTE, "// edited later\n");
    expect((await recoverProject(dir)).map(({ id }) => id)).toContain(
      "recovery.file-kept",
    );
    expect(readdirSync(join(dir, RECOVERY))).toHaveLength(1);
    const lock = await takeLock(join(dir, LOCK));
    expect(await recoverProject(dir)).toEqual([]);
    await lock?.release();
  }, 30_000);

  it.each([
    ["promote", "during the checks"],
    ["an approval", "before the approval is written"],
  ])("stops %s that lost its lock %s", async (who) => {
    execFileSync("git", ["config", "user.name", "Ada"], { cwd: dir });
    const loseLock = () =>
      rmSync(join(dir, LOCK), { recursive: true, force: true });
    if (who === "promote") {
      const result = await promote({}, [], () => {
        loseLock();
        return { status: 0, signal: null, stdout: "", stderr: "" };
      });
      expect(result.exitCode).toBe(1);
      expect(result.diagnostics[0]?.message).toContain("files-lock");
      expect(readTree()).toEqual(before);
    } else {
      write(`${UI}/old.stories.tsx`, 'import "./old";\nexport default {};\n');
      const outcome = await approve(`${UI}/old.stories.tsx`, async () => {
        loseLock();
        return null;
      });
      expect(outcome).toMatchObject({
        ok: false,
        error: expect.stringContaining("files-lock"),
      });
      expect(exists("design-approvals")).toBe(false);
    }
  });

  it("waits for a short recovery, and then goes on", async () => {
    mkdirSync(join(dir, ".design-kit"));
    const lock = await takeLock(join(dir, LOCK));
    setTimeout(() => void lock?.release(), 200);
    expect(ids(await promote({ skipChecks: true }))).toEqual([
      "promote.checks-skipped",
    ]);
  });

  // A file without permissions stands in for one that Windows is deleting.
  describe.skipIf(process.platform === "win32")(
    "while Windows deletes the file of a lock",
    () => {
      const platform = process.platform;
      const setPlatform = (value: string) =>
        Object.defineProperty(process, "platform", { value });
      beforeEach(() => {
        write(`${LOCK}/${process.ppid}-0a`, "");
        chmodSync(join(dir, `${LOCK}/${process.ppid}-0a`), 0);
        setPlatform("win32");
      });
      afterEach(() => setPlatform(platform));

      it("waits longer than one read of it does", async () => {
        const remove = () => rmSync(join(dir, LOCK), { recursive: true });
        setTimeout(remove, 700);
        expect(
          await withFilesLock(dir, "add", async (_, isHeld) => isHeld()),
        ).toBe(true);
      });

      it("says what is wrong when that takes too long", async () => {
        await expect(
          withFilesLock(dir, "add", async () => null),
        ).rejects.toThrow("EACCES");
      });
    },
  );

  it("does not wait for a lock whose owner is dead", async () => {
    const start = process.platform === "win32" ? "" : "earlier";
    // Another program can have the id of the owner now.
    const pid = process.platform === "win32" ? 2 ** 22 + 1 : process.ppid;
    write(`${LOCK}/${pid}-0a`, start);
    expect(ids(await promote({ skipChecks: true }))).toEqual([
      "promote.checks-skipped",
    ]);
    expect(exists(".design-kit")).toBe(false);
  });
});

describe("the studio while another process promotes", () => {
  const SENTENCE = '"design-kit promote" is changing the files of this app.';
  const reviewer = { role: "reviewer" } as const;
  const ITEM = "ui-draft-button";

  /** Storybook lists the story where it is at the moment. */
  function openBook() {
    return createReviewBook({
      appDir: dir,
      config: readDesignKitConfig(dir),
      readIndex: async () => {
        const isMoved = !exists(`${DRAFT}/button.stories.tsx`);
        const id = isMoved ? "ui-button" : ITEM;
        return {
          entries: {
            [`${id}--default`]: {
              id: `${id}--default`,
              type: "story",
              title: id,
              name: "Default",
              importPath: `./${isMoved ? UI : DRAFT}/button.stories.tsx`,
              tags: ["proposed"],
            },
          },
        };
      },
    });
  }
  const answers = ({ source }: { source: string }): ReviewAction[] => {
    const variation = "default/phone/light";
    return [
      {
        type: "mark-variations",
        item: ITEM,
        source,
        variations: [variation],
        isApproved: true,
      },
      {
        type: "report-checks",
        item: ITEM,
        source,
        results: [{ variation, issues: [] }],
      },
    ];
  };

  it("keeps the last review, refuses answers, and goes on after a kill", async () => {
    const book = openBook();
    const { items } = await book.readState();
    const item = items[ITEM]!;
    const kill = await startPromote();

    const state = await book.readState();
    expect(state.items).toEqual(items);
    expect(state.problems).toEqual([expect.stringContaining(SENTENCE)]);
    const refused: ReviewAction[] = [
      ...answers(item),
      { type: "approve", item: ITEM, source: item.source, plan: "p" },
    ];
    for (const answer of refused)
      expect(await book.act(answer, reviewer)).toMatchObject({
        ok: false,
        error: expect.stringContaining(SENTENCE),
      });
    expect((await book.planApproval(ITEM))?.problem).toContain(SENTENCE);

    await kill();
    for (const answer of answers(item))
      expect(await book.act(answer, reviewer)).toMatchObject({ ok: true });
    const after = await book.readState();
    expect(after.problems).toEqual([
      expect.stringContaining("are back to their state"),
    ]);
    expect(readTree()).toMatchObject(before);
    await book.close();
  }, 30_000);

  it("does not keep a review that it began to read during the command", async () => {
    const lock = await lockAs("promote");
    const book = openBook();
    expect((await book.readState()).problems).toEqual([
      expect.stringContaining(SENTENCE),
    ]);
    for (const name of ["button.tsx", "button.stories.tsx"])
      renameSync(join(dir, DRAFT, name), join(dir, UI, name));
    await lock.release();
    const { items, problems } = await book.readState();
    expect(Object.keys(items)).toEqual(["ui-button"]);
    expect(problems).toEqual([]);
    await book.close();
  });

  it("does not start, and says so after two seconds", async () => {
    await startPromote();
    const start = Date.now();
    const result = await runReview({
      cwd: dir,
      yes: true,
      json: true,
      dryRun: false,
      port: undefined,
      open: false,
    });
    expect(ids(result)).toEqual(["files.busy"]);
    expect(result.exitCode).toBe(1);
    expect(Date.now() - start).toBeGreaterThanOrEqual(2000);
  }, 30_000);
});

/** Holds the lock as a command of this process does. */
async function lockAs(command: string) {
  mkdirSync(join(dir, ".design-kit"), { recursive: true });
  const lock = await takeLock(join(dir, LOCK), `\n${command}`);
  if (!lock) throw new Error("The files have a lock already.");
  return lock;
}

/** Approves an item that stays in its place. */
async function approve(
  file: string,
  confirm: () => Promise<string | null> = async () => null,
) {
  const options = { appDir: dir, config: readDesignKitConfig(dir) };
  const item: ReviewItem = {
    id: "ui-button",
    name: "Button",
    group: "UI components",
    kind: "component",
    file,
    status: "agreed",
    stories: [{ id: "ui-button--default", slug: "default", name: "Default" }],
    otherFiles: [],
    isBuilt: true,
    versions: [],
  };
  const sources = await createSourceReader(options).read([item]);
  return runApproval({
    ...options,
    item,
    items: [item],
    record: {
      decisions: [],
      variations: [],
      devices: mergeDevices(),
      waived: [],
    },
    planned: [],
    reviewed: sources[item.id]!.files,
    onStep: () => {},
    listItems: async () => [item],
    confirm,
  });
}

it("says who has the lock when a page cannot be approved", async () => {
  execFileSync("git", ["config", "user.name", "Ada"], { cwd: dir });
  mkdirSync(join(dir, ".design-kit"));
  const lock = await takeLock(join(dir, LOCK));
  write(`${UI}/old.stories.tsx`, 'import "./old";\nexport default {};\n');
  const outcome = await approve(`${UI}/old.stories.tsx`);
  expect(outcome).toMatchObject({
    ok: false,
    error: expect.stringMatching(/^Another Design-Kit command.*files-lock\.$/),
  });
  expect(exists("design-approvals")).toBe(false);
  await lock?.release();
}, 30_000);

it("does not approve the files of a promote that was killed", async () => {
  execFileSync("git", ["config", "user.name", "Ada"], { cwd: dir });
  await killPromote();
  const outcome = await approve(`${UI}/button.stories.tsx`);
  expect(outcome).toMatchObject({
    ok: false,
    error: expect.stringContaining("changed after the review"),
  });
  expect(readTree()).toEqual(before);
}, 30_000);

it("undoes an add that was killed after shadcn wrote its files", async () => {
  rmSync(join(dir, DRAFT), { recursive: true });
  before = readTree();
  const kill = await startCommand(
    "add",
    `
      await module.runAdd({ ...options, withStoryDeps: false, stories: true }, {
        log() {},
        fetch: hang,
        runCommand() {
          writeFileSync("package.json", "{}");
          mkdirSync("${DRAFT}", { recursive: true });
          writeFileSync("${DRAFT}/button.tsx", "export const Button = () => null;\\n");
          return { status: 0, signal: null, stdout: "", stderr: "" };
        },
      });
    `,
  );
  await kill();
  expect(exists(`${DRAFT}/button.tsx`)).toBe(true);
  const result = await promote();
  expect(ids(result)).toEqual(["recovery.restored", "promote.no-draft"]);
  expect(readTree()).toEqual(before);
}, 30_000);
