import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDoctor } from "../../src/cli/doctor";
import { type PromoteOptions, runPromote } from "../../src/cli/promote";
import { runReview } from "../../src/cli/review";
import type { CommandResult } from "../../src/core/cli-types";
import { DEFAULT_PATHS } from "../../src/core/config";
import { toPosixPath } from "../../src/core/stories";

const { draft: DRAFT, ui: UI } = DEFAULT_PATHS;
const ROUTE = "src/routes/index.tsx";
const RECOVERY = ".design-kit/recovery";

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
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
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

/**
 * Starts a real process that runs a command until its child process would
 * start, and returns the function that kills it. Node alone does not find a
 * source file without its extension, so Vite loads it.
 */
async function startCommand(
  module: "promote" | "add",
  call: string,
): Promise<() => Promise<void>> {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
        import { mkdirSync, writeFileSync } from "node:fs";
        import { runnerImport } from ${JSON.stringify(import.meta.resolve("vite"))};
        const { module } = await runnerImport(${JSON.stringify(resolve(import.meta.dirname, `../../src/cli/${module}.ts`))});
        const options = { cwd: process.cwd(), components: ["button"], yes: true, json: true, dryRun: false };
        const hang = () => {
          process.stdout.write("waiting");
          setInterval(() => {}, 1000);
          return new Promise(() => {});
        };
        ${call}
      `,
    ],
    { cwd: dir, stdio: ["ignore", "pipe", "pipe"] },
  );
  children.push(child);
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const closed = new Promise((done) => child.on("close", done));
  await vi.waitFor(() => expect(output).toContain("waiting"), {
    timeout: 20_000,
  });
  return async () => {
    child.kill("SIGKILL");
    await closed;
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

function promote(options: Partial<PromoteOptions> = {}, tools: string[] = []) {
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
        return { status: 1, signal: null, stdout: "", stderr: "" };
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

describe("a promote that was killed in the middle of a move", () => {
  const ASIDE = `${DRAFT}/.button.tsx.design-kit-old.tmp`;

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
    expect(exists(ASIDE)).toBe(true);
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
    write(ASIDE, "// edited\n");
    const { diagnostics } = await promote();
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        id: "recovery.file-kept",
        file: `${DRAFT}/button.tsx`,
      }),
    );
    expect(read(`${DRAFT}/button.tsx`)).toBe("// edited\n");
    expect(exists(ASIDE)).toBe(false);
  }, 30_000);
});

it("deletes the temporary file of a write that never ended", async () => {
  await killPromote();
  write("src/routes/.index.tsx.design-kit-new.tmp", 'import "~/comp');
  await promote();
  expect(readTree()).toEqual(before);
}, 30_000);

it("keeps a file that someone emptied after the kill", async () => {
  await killPromote();
  write(ROUTE, "");
  await promote();
  expect(read(ROUTE)).toBe("");
}, 30_000);

it("leaves the files of a command that still runs", async () => {
  await startPromote();
  const running = readTree();
  expect(await doctor()).toEqual([]);
  expect(ids(await promote())).not.toContain("recovery.restored");
  expect(readTree()).toEqual(running);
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
