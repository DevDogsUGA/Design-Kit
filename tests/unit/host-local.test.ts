import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
import { type RunCommand, runCommand } from "../../src/core/transaction";
import {
  commentFileName,
  createLocalClient,
  createLocalGatekeeper,
  listLocalBelow,
  type LocalOptions,
} from "../../src/host/local";
import { expectProblem, failureOf } from "./fake-host";

let app: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-C", app, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
const commit = (message: string) => {
  git("commit", "--allow-empty", "--no-gpg-sign", "-m", message);
  return git("rev-parse", "HEAD");
};
const open = (options: Partial<LocalOptions> = {}) =>
  createLocalClient({ appDir: app, ...options });
const add = (client: ReturnType<typeof open>, body: string) => {
  if (!client.addComment) throw new Error("It cannot add a comment.");
  return client.addComment(body);
};
const reviews = () => join(app, ".design-kit/reviews");
const fileOf = (change: string) => join(reviews(), commentFileName(change));

beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), "design-kit-local-"));
  git("init", "--initial-branch=main");
  git("config", "user.name", "Ada");
  git("config", "user.email", "ada@example.com");
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(app, { recursive: true, force: true, maxRetries: 5 });
});

describe("The change", () => {
  it("is HEAD against the merge base with the default branch", async () => {
    const base = commit("Start");
    git("switch", "--create", "feat/card");
    const head = commit("Card");
    git("switch", "main");
    commit("Later");
    git("switch", "feat/card");
    expect(await open().getChange()).toEqual({
      id: "feat/card",
      url: null,
      head,
      base: { branch: "main", commit: base },
      author: null,
      fromFork: false,
    });
  });

  it("has no head for uncommitted work", async () => {
    commit("Start");
    const change = await open({ uncommitted: true }).getChange();
    expect(change.head).toBe(null);
    expect(change.id).toBe("main");
  });

  it("takes the default branch of origin before the local ones", async () => {
    const pushed = commit("Start");
    git("update-ref", "refs/remotes/origin/trunk", pushed);
    git(
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/trunk",
    );
    commit("Not pushed");
    expect((await open().getChange()).base).toEqual({
      branch: "trunk",
      commit: pushed,
    });
    // Without that link, a branch with a usual name on origin counts.
    git("symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    git("update-ref", "refs/remotes/origin/master", pushed);
    expect((await open().getChange()).base).toEqual({
      branch: "master",
      commit: pushed,
    });
  });

  it("goes on when origin/HEAD leads to a deleted branch", async () => {
    const start = commit("Start");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/gone");
    expect((await open().getChange()).base).toEqual({
      branch: "main",
      commit: start,
    });
  });

  it("asks for the default branch when it finds none", async () => {
    const start = commit("Start");
    git("branch", "--move", "trunk");
    const { message, problem } = await failureOf(open().getChange());
    expect(problem).toEqual({ kind: "invalid", reason: "other" });
    expect(message).toContain("Name it");
    const named = open({ defaultBranch: "trunk" });
    expect((await named.getChange()).base.commit).toBe(start);
    const missing = open({ defaultBranch: "other" });
    expect((await failureOf(missing.getChange())).message).toContain("other");
  });

  it("fails without a commit, a shared commit or a repository", async () => {
    await expectProblem(open().getChange(), { kind: "invalid" });
    commit("Start");
    git("switch", "--orphan", "alone");
    commit("Alone");
    expect((await failureOf(open().getChange())).message).toContain(
      "share no commit",
    );
    rmSync(join(app, ".git"), { recursive: true });
    await expectProblem(open().getChange(), { kind: "not-found" });
  });
});

describe("A switch of the branch during a call", () => {
  /** Switches once, right before the first command that `when` accepts. */
  const switchBefore = (when: (args: readonly string[]) => boolean) => {
    let isDone = false;
    const run: RunCommand = (command, args, options) => {
      if (!isDone && when(args)) {
        isDone = true;
        git("switch", "other");
      }
      return runCommand(command, args, options);
    };
    return run;
  };

  it("never mixes the head and the base of two branches", async () => {
    const base = commit("Start");
    git("switch", "--create", "other");
    commit("Other");
    git("switch", "--create", "feat/card", "main");
    const head = commit("Card");
    // `main` moves to the other branch, so the two have different merge bases.
    git("branch", "--force", "main", "other");
    const calls: ((args: readonly string[]) => boolean)[] = [
      (args) => args[0] === "rev-parse",
      (args) => args[0] === "merge-base",
    ];
    for (const when of calls) {
      git("switch", "feat/card");
      const client = open({ runCommand: switchBefore(when) });
      expect(await client.getChange()).toMatchObject({
        id: "feat/card",
        head,
        base: { commit: base },
      });
    }
  });

  it("fails for uncommitted work, whose files are others now", async () => {
    commit("Start");
    git("branch", "other");
    const client = open({
      uncommitted: true,
      runCommand: switchBefore((args) => args[0] === "merge-base"),
    });
    await expectProblem(client.getChange(), {
      kind: "invalid",
      reason: "outdated",
    });
  });

  it("fails when it comes while the branch is read again", async () => {
    commit("Start");
    git("branch", "other");
    let hasBase = false;
    const client = open({
      uncommitted: true,
      runCommand: switchBefore((args) => {
        hasBase ||= args[0] === "merge-base";
        return hasBase && args[0] === "rev-parse";
      }),
    });
    await expectProblem(client.getChange(), {
      kind: "invalid",
      reason: "outdated",
    });
  });

  it("saves no comment after it", async () => {
    commit("Start");
    git("branch", "other");
    const client = open({
      runCommand: switchBefore((args) => args[0] === "config"),
    });
    await expectProblem(add(client, "For main."), {
      kind: "invalid",
      reason: "outdated",
    });
    expect(existsSync(fileOf("main"))).toBe(false);
  });

  it("saves no comment when it comes while the file is written", async () => {
    commit("Start");
    git("branch", "other");
    const client = open({
      // The file for the new comments is there only right before the end.
      runCommand: switchBefore(
        () =>
          existsSync(reviews()) &&
          readdirSync(reviews()).some((name) => name.endsWith(".tmp")),
      ),
    });
    await expectProblem(add(client, "For main."), {
      kind: "invalid",
      reason: "outdated",
    });
    expect(readdirSync(reviews())).toEqual([]);
  });
});

describe("A new commit during a call", () => {
  it("gives uncommitted work the base of the new commit", async () => {
    commit("Start");
    git("switch", "--create", "feat/card");
    let later = "";
    const run: RunCommand = (command, args, options) => {
      if (later === "" && args[0] === "merge-base") {
        git("switch", "main");
        later = commit("Later");
        git("switch", "feat/card");
        git("merge", "--ff-only", "main");
      }
      return runCommand(command, args, options);
    };
    const client = open({ uncommitted: true, runCommand: run });
    expect((await client.getChange()).base.commit).toBe(later);
  });
});

describe("The comments", () => {
  it("are in a private file that Git ignores", async () => {
    commit("Start");
    git("switch", "--create", "feat/card");
    const comment = await add(open(), "Too light.");
    expect(comment).toMatchObject({
      id: "1",
      author: { id: "local", name: "Ada", isBot: false },
    });
    expect(readdirSync(reviews())).toEqual([commentFileName("feat/card")]);
    expect(git("status", "--porcelain", "--untracked-files=all")).toBe("");
  });

  it("have one file for each branch, also for similar names", () => {
    const names = ["feat/a", "feat-a", "Feat/a", "../../a", "con", "ä"].map(
      commentFileName,
    );
    expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(6);
    for (const name of names) expect(name).toMatch(/^[\w.-]+\.json$/);
    expect(commentFileName("x".repeat(250)).length).toBeLessThan(100);
  });

  it("belong to the commit of a detached HEAD", async () => {
    const head = commit("Start");
    git("switch", "--detach");
    const client = open();
    expect((await client.getChange()).id).toBe(head);
    await add(client, "Detached.");
    expect(existsSync(fileOf(`commit ${head}`))).toBe(true);
    git("switch", "main");
    expect(await open().listComments()).toEqual([]);
  });

  it("do not move to another branch after a switch", async () => {
    commit("Start");
    const client = open();
    await add(client, "For main.");
    // A new commit on the same branch changes nothing.
    commit("More");
    expect(await client.listComments()).toHaveLength(1);
    git("switch", "--create", "feat/card");
    const outdated = { kind: "invalid", reason: "outdated" } as const;
    await expectProblem(add(client, "For main too."), outdated);
    await expectProblem(client.listComments(), outdated);
    await expectProblem(client.getChange(), outdated);
    expect(await open().listComments()).toEqual([]);
  });

  it("stay in one file when a tag gets the name of the branch", async () => {
    commit("Start");
    await add(open(), "One.");
    git("tag", "main");
    expect((await open().getChange()).id).toBe("main");
    expect(await open().listComments()).toHaveLength(1);
  });

  it("keep their numbers when someone deletes one", async () => {
    commit("Start");
    await add(open(), "One.");
    await add(open(), "Two.");
    const path = fileOf("main");
    const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof saved !== "object") throw new Error("No review.");
    writeFileSync(path, JSON.stringify({ ...saved, comments: [] }));
    expect((await add(open(), "Three.")).id).toBe("3");
  });

  it("stay in order when the clock goes back", async () => {
    commit("Start");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-12-27T10:00:00Z");
    await add(open(), "One.");
    vi.setSystemTime("2026-12-27T09:00:00Z");
    await add(open(), "Two.");
    const comments = await open().listComments();
    expect(comments.map(({ body }) => body)).toEqual(["One.", "Two."]);
  });

  it("stay on the disk when a file is damaged", async () => {
    commit("Start");
    await add(open(), "One.");
    const path = fileOf("main");
    const text = readFileSync(path, "utf8");
    const damaged = [
      text.slice(0, -20),
      text.replace('"schemaVersion": 1', '"schemaVersion": 2'),
      text.replace('"body"', '"text"'),
      text.replace(/"createdAt": ".+"/, '"createdAt": "yesterday"'),
      "[]",
      "",
    ];
    for (const content of damaged) {
      writeFileSync(path, content);
      const { message, problem } = await failureOf(open().listComments());
      expect(problem).toEqual({ kind: "invalid", reason: "other" });
      expect(message).toContain(path);
      await failureOf(add(open(), "Two."));
      expect(readFileSync(path, "utf8")).toBe(content);
    }
  });

  it("do not follow a link to another review", async () => {
    commit("Start");
    const other = join(app, "other");
    mkdirSync(other);
    symlinkSync(other, join(app, ".design-kit"));
    await expectProblem(open().listComments(), { kind: "invalid" });
    await expectProblem(add(open(), "One."), { kind: "invalid" });
    expect(readdirSync(other)).toEqual([]);
  });

  it("do not come from a file that is a link or is about another branch", async () => {
    commit("Start");
    await add(open(), "For main.");
    git("switch", "--create", "feat/card");
    const path = fileOf("feat/card");
    writeFileSync(path, readFileSync(fileOf("main"), "utf8"));
    await expectProblem(open().listComments(), { kind: "invalid" });
    rmSync(path);
    for (const target of [fileOf("main"), join(reviews(), "missing.json")]) {
      symlinkSync(target, path);
      await expectProblem(open().listComments(), { kind: "invalid" });
      await expectProblem(add(open(), "One."), { kind: "invalid" });
      rmSync(path);
    }
  });

  it("offer no comments on lines, threads or code review", () => {
    const { inline, threads, codeReview } = open();
    expect([inline, threads, codeReview]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("The branches below", () => {
  const list = async () =>
    listLocalBelow({ appDir: app }, await open().getChange());

  it("are those in this one, with a review and not in the default branch", async () => {
    commit("Start");
    git("switch", "--create", "old");
    await add(open(), "Merged already");
    for (const branch of ["feat/one", "no-review", "feat/two"]) {
      git("switch", "--create", branch);
      commit(branch);
      if (branch !== "no-review") await add(open(), `About ${branch}`);
    }
    git("switch", "--create", "beside", "feat/one");
    commit("Beside");
    await add(open(), "Beside");
    git("switch", "feat/two");
    expect(await list()).toMatchObject([
      {
        name: "the branch feat/one",
        author: null,
        comments: [{ body: "About feat/one" }],
      },
    ]);
    // Uncommitted work is on top of the same branches.
    writeFileSync(join(app, "new.txt"), "New\n");
    expect(await list()).toHaveLength(1);
  });

  it("fail with a damaged file, because it could have a request", async () => {
    commit("Start");
    git("switch", "--create", "one");
    commit("One");
    await add(open(), "Review");
    writeFileSync(fileOf("one"), "{");
    git("switch", "--create", "two");
    commit("Two");
    await failureOf(list());
  });
});

describe("Several processes", () => {
  let folder: string;
  const source = `
    import { createLocalClient } from ${JSON.stringify(resolve("src/host/local.ts"))};
    const [appDir, name, count] = process.argv.slice(2);
    const client = createLocalClient({ appDir });
    for (let index = 0; index < Number(count); index++)
      await client.addComment(name + index);
  `;
  beforeAll(async () => {
    // Below node_modules, so that the writer finds the packages.
    const cache = resolve("node_modules/.cache");
    mkdirSync(cache, { recursive: true });
    folder = mkdtempSync(join(cache, "design-kit-host-"));
    writeFileSync(join(folder, "writer.ts"), source);
    await build({
      configFile: false,
      logLevel: "silent",
      build: {
        ssr: join(folder, "writer.ts"),
        outDir: folder,
        emptyOutDir: false,
        rolldownOptions: { output: { entryFileNames: "writer.mjs" } },
      },
    });
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  const write = (name: string, count: number) =>
    new Promise<void>((done, reject) => {
      const child = spawn(
        process.execPath,
        [join(folder, "writer.mjs"), app, name, String(count)],
        { stdio: ["ignore", "ignore", "inherit"] },
      );
      child.once("error", reject);
      child.once("exit", (code) =>
        code === 0 ? done() : reject(new Error(`Exit code ${code}`)),
      );
    });

  it("lose no comment", async () => {
    commit("Start");
    const count = 15;
    await Promise.all([
      write("a", count),
      write("b", count),
      write("c", count),
    ]);
    const comments = await open().listComments();
    expect(comments.map(({ body }) => body).sort()).toEqual(
      ["a", "b", "c"]
        .flatMap((name) =>
          Array.from({ length: count }, (_, index) => `${name}${index}`),
        )
        .sort(),
    );
    expect(comments.map(({ id }) => id)).toEqual(
      comments.map((_, index) => String(index + 1)),
    );
    // No lock and no temporary file stays.
    expect(readdirSync(reviews())).toEqual([commentFileName("main")]);
  }, 30_000);
});

describe("The gate", () => {
  it("is a text and an exit code", async () => {
    const results: { text: string; exitCode: number }[] = [];
    const { setGate } = createLocalGatekeeper((result) => results.push(result));
    const gate = { name: "Design review", text: "No component changed." };
    await setGate(null, { ...gate, state: "passed" });
    await setGate(null, { ...gate, state: "pending", url: "http://x/" });
    await setGate(null, { ...gate, state: "failed" });
    expect(results).toEqual([
      { text: "Design review: passed. No component changed.", exitCode: 0 },
      {
        text: "Design review: pending. No component changed. http://x/",
        exitCode: 1,
      },
      { text: "Design review: failed. No component changed.", exitCode: 1 },
    ]);
  });
});
