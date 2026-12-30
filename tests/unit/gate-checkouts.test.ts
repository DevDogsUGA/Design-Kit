import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withCheckouts } from "../../src/gate/checkouts";

let folder: string;
let repository: string;
let temporary: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-C", repository, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const write = (path: string, text: string) =>
  writeFileSync(join(repository, path), text);
const commit = (message: string) => {
  git("add", "--all");
  git("commit", "--allow-empty", "--no-gpg-sign", "-m", message);
  return git("rev-parse", "HEAD");
};
const worktrees = () =>
  git("worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "));

/** A command that leaves a file when something runs it. */
const markerOf = (name: string) => join(folder, `ran-${name}`);
const ran = () => readdirSync(folder).filter((name) => name.startsWith("ran-"));

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-checkouts-")));
  repository = join(folder, "repository");
  temporary = join(folder, "temporary");
  mkdirSync(repository);
  mkdirSync(temporary);
  vi.stubEnv("TMPDIR", temporary);
  vi.stubEnv("TEMP", temporary);
  vi.stubEnv("TMP", temporary);
  git("init", "--initial-branch=main");
  git("config", "user.name", "Ada");
  git("config", "user.email", "ada@example.com");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

function twoCommits() {
  write("a.txt", "one\n");
  const base = commit("One");
  write("a.txt", "two\n");
  write("b.txt", "new\n");
  return { base, head: commit("Two") };
}

describe("withCheckouts", () => {
  it("has the files and the index of each commit, and removes both", async () => {
    const commits = twoCommits();
    write("a.txt", "not committed\n");
    const result = await withCheckouts(repository, commits, async (at) => {
      expect(at.base.startsWith(temporary)).toBe(true);
      expect(readFileSync(join(at.base, "a.txt"), "utf8")).toBe("one\n");
      expect(existsSync(join(at.base, "b.txt"))).toBe(false);
      expect(readFileSync(join(at.head, "a.txt"), "utf8")).toBe("two\n");
      return execFileSync("git", ["-C", at.head, "ls-files"], {
        encoding: "utf8",
      });
    });
    expect(result).toBe("a.txt\nb.txt\n");
    expect(worktrees()).toHaveLength(1);
    expect(readdirSync(temporary)).toEqual([]);
    expect(readFileSync(join(repository, "a.txt"), "utf8")).toBe(
      "not committed\n",
    );
  });

  it("removes both after an error of the job and of Git", async () => {
    const commits = twoCommits();
    await expect(
      withCheckouts(repository, commits, () => Promise.reject(new Error("x"))),
    ).rejects.toThrow("x");
    const missing = { ...commits, head: "1".repeat(40) };
    await expect(
      withCheckouts(repository, missing, async () => {}),
    ).rejects.toThrow("git worktree");
    expect(worktrees()).toHaveLength(1);
    expect(readdirSync(temporary)).toEqual([]);
  });

  it("runs no hook of the repository or of the config", async () => {
    const commits = twoCommits();
    const hooks = join(folder, "hooks");
    mkdirSync(hooks);
    for (const name of [
      "post-checkout",
      "post-index-change",
      "reference-transaction",
    ]) {
      const file = join(hooks, name);
      writeFileSync(file, `#!/bin/sh\necho x > '${markerOf(name)}'\n`);
      chmodSync(file, 0o755);
      git("config", "--add", "hook.a=b.event", name);
    }
    git("config", "core.hooksPath", hooks);
    git("config", "hook.a=b.command", `echo x > '${markerOf("config")}' #`);
    git("config", "core.fsmonitor", `echo x > '${markerOf("monitor")}' #`);
    await withCheckouts(repository, commits, async () => {});
    expect(ran()).toEqual([]);
    // Each of them works, so the test above says something. Git before 2.54 has
    // no hooks in the config.
    git("switch", "--detach", commits.base);
    git("status");
    const hasConfigHooks = git("help", "--config").includes("hook.");
    expect(ran().sort()).toEqual(
      [
        ...(hasConfigHooks ? ["ran-config"] : []),
        "ran-monitor",
        "ran-post-checkout",
        "ran-post-index-change",
        "ran-reference-transaction",
      ].sort(),
    );
  });

  it("runs no filter, also a required one", async () => {
    write(".gitattributes", "a.txt filter=x=y\nb.txt filter=long\n");
    const commits = twoCommits();
    git(
      "config",
      "filter.x=y.smudge",
      `echo x > '${markerOf("smudge")}'; cat; echo changed`,
    );
    git("config", "filter.x=y.clean", "cat");
    git("config", "filter.x=y.required", "true");
    git("config", "filter.long.process", `echo x > '${markerOf("process")}'`);
    git("config", "filter.long.required", "true");
    await withCheckouts(repository, commits, async ({ head }) => {
      expect(readFileSync(join(head, "a.txt"), "utf8")).toBe("two\n");
      expect(readFileSync(join(head, "b.txt"), "utf8")).toBe("new\n");
    });
    expect(ran()).toEqual([]);
    for (const name of ["a.txt", "b.txt"]) rmSync(join(repository, name));
    // Both filters work, so the test above says something. The second one always
    // fails, because it does not answer Git.
    expect(() => git("checkout", "--", "b.txt")).toThrow("long");
    git("config", "--remove-section", "filter.long");
    git("checkout", "--", "a.txt");
    expect(ran().sort()).toEqual(["ran-process", "ran-smudge"]);
  });

  it.skipIf(process.platform === "win32")(
    "writes a link as a file",
    async () => {
      symlinkSync("/etc/passwd", join(repository, "link"));
      const commits = twoCommits();
      await withCheckouts(repository, commits, async ({ head }) => {
        expect(lstatSync(join(head, "link")).isFile()).toBe(true);
        expect(readFileSync(join(head, "link"), "utf8")).toBe("/etc/passwd");
      });
    },
  );

  it("has every file when the repository is a sparse checkout", async () => {
    mkdirSync(join(repository, "docs"));
    write("docs/c.txt", "c\n");
    const commits = twoCommits();
    git("sparse-checkout", "set", "--no-cone", "/a.txt");
    expect(existsSync(join(repository, "docs/c.txt"))).toBe(false);
    await withCheckouts(repository, commits, async ({ head }) => {
      expect(existsSync(join(head, "docs/c.txt"))).toBe(true);
    });
  });

  it("uses this repository when a Git hook starts it", async () => {
    const commits = twoCommits();
    vi.stubEnv("GIT_DIR", join(folder, "other"));
    vi.stubEnv("GIT_INDEX_FILE", join(folder, "other-index"));
    await withCheckouts(repository, commits, async ({ head }) => {
      expect(existsSync(join(head, "b.txt"))).toBe(true);
    });
    vi.stubEnv("GIT_DIR", undefined);
    vi.stubEnv("GIT_INDEX_FILE", undefined);
    expect(worktrees()).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32")(
    "removes both when a signal stops the program",
    async () => {
      const commits = twoCommits();
      writeFileSync(
        join(folder, "wait.ts"),
        `import { withCheckouts } from ${JSON.stringify(join(process.cwd(), "src/gate/checkouts.ts"))};
const [repository, base, head] = process.argv.slice(2);
await withCheckouts(repository, { base, head }, async () => {
  console.log("ready");
  await new Promise((done) => setTimeout(done, 20_000));
});
`,
      );
      await build({
        configFile: false,
        logLevel: "silent",
        build: {
          ssr: join(folder, "wait.ts"),
          outDir: folder,
          emptyOutDir: false,
          rolldownOptions: { output: { entryFileNames: "wait.mjs" } },
        },
        ssr: { noExternal: true },
      });
      const child = spawn(
        process.execPath,
        [join(folder, "wait.mjs"), repository, commits.base, commits.head],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      await new Promise((done) => child.stdout.once("data", done));
      expect(worktrees()).toHaveLength(3);
      const ended = new Promise((done) =>
        child.once("exit", (_code, signal) => done(signal)),
      );
      child.kill("SIGTERM");
      expect(await ended).toBe("SIGTERM");
      expect(worktrees()).toHaveLength(1);
      expect(readdirSync(temporary)).toEqual([]);
    },
  );
});
