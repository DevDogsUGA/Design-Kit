/**
 * The job against a bare repository on this computer. A pull request opens,
 * closes or gets a commit while a try runs, because the fake host calls back.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSiteBranch } from "../../src/publish/branch";
import { checkBundle } from "../../src/publish/bundle-check";
import { PUBLISH_LIMITS } from "../../src/publish/files";
import {
  type NewPreview,
  runPublishJob,
  type Sweep,
} from "../../src/publish/job";
import { createGitHubPulls, type PullSource } from "../../src/publish/pulls";
import { readGate, readPage } from "../../src/publish/site";
import {
  gateFile,
  HEAD,
  write,
  writeBundle,
  writePage,
} from "./publish-samples";

const BRANCH = "design-review-pages";
const NEWER = "c".repeat(40);

let root: string;
let remote: string;
/** The number and the newest commit of each open pull request. */
let open: Map<number, string>;
let closed: Set<number>;

const git = (...args: string[]) =>
  execFileSync("git", ["-C", remote, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const filesOf = (ref = BRANCH) =>
  git("ls-tree", "-r", "--name-only", ref)
    .replace(/storybook-[0-9a-f]{16}/g, "storybook-*")
    .split("\n");
const pullsOf = () => [
  ...new Set(
    filesOf()
      .filter((path) => path.startsWith("pr/"))
      .map((path) => Number(path.split("/")[1])),
  ),
];
const read = (path: string) => git("show", `${BRANCH}:${path}`);
/** The first page of the only app of a pull request. */
const readStory = (pull: number) => {
  const app = `pr/${pull}/bundle/root/`;
  const names = git("ls-tree", "--name-only", BRANCH, app).split("\n");
  return read(
    `${names.find((name) => name.includes("/storybook-"))}/iframe.html`,
  );
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-publish-")));
  remote = join(root, "remote.git");
  mkdirSync(remote);
  git("init", "--quiet", "--bare", "--initial-branch=main");
  const tree = git("hash-object", "-t", "tree", "-w", "/dev/null");
  const start = git(
    ...["-c", "user.name=Ada", "-c", "user.email=ada@example.com"],
    ...["commit-tree", tree, "-m", "Start"],
  );
  git("update-ref", "refs/heads/main", start);
  git("tag", "v1", start);
  writePage(join(root, "page"));
  open = new Map([
    [12, HEAD],
    [13, HEAD],
  ]);
  closed = new Set();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

interface Fake {
  /** Runs before each answer, with the number of the request. */
  onList?: (count: number) => void | Promise<void>;
}

function fakeHost({ onList }: Fake = {}): PullSource {
  let count = 0;
  return {
    listOpen: async () => {
      count += 1;
      await onList?.(count);
      return [...open].map(([number, head]) => ({ number, head }));
    },
    readState: async (pull) =>
      open.has(pull) ? "open" : closed.has(pull) ? "closed" : "unknown",
    requestBuild: async () => {},
  };
}

function preview(pull: number, text = "story", runHead = HEAD): NewPreview {
  const folder = join(root, `build-${pull}`);
  rmSync(folder, { recursive: true, force: true });
  writeBundle(join(folder, "bundle"), { text });
  write(folder, "gate.json", JSON.stringify(gateFile(pull)));
  const { gate, text: gateText } = readGate(join(folder, "gate.json"));
  const { apps, change } = gate;
  const bundle = checkBundle(
    join(folder, "bundle"),
    { apps, head: change.head, base: change.base.commit },
    PUBLISH_LIMITS,
  );
  const page = readPage(join(root, "page"));
  return { kind: "publish", runHead, files: { gate, gateText, page, bundle } };
}

const sweep = (remove: number | null = null): Sweep => ({
  kind: "sweep",
  remove,
});

let runs = 0;
async function run(work: NewPreview | Sweep, fake: Fake = {}, limits = {}) {
  runs += 1;
  const folder = join(root, `run-${runs}`);
  mkdirSync(folder);
  const branch = await createSiteBranch({ remote, folder });
  return runPublishJob({
    pulls: fakeHost(fake),
    branch,
    limits: { ...PUBLISH_LIMITS, ...limits },
    work,
  });
}

describe("runPublishJob", () => {
  it("makes the branch with one commit, and pushes nothing else", async () => {
    const before = git("for-each-ref");
    expect(await run(preview(12))).toEqual({
      ...{ isPushed: true, needsBuild: true },
      preview: { kind: "published", pull: 12, isNew: true },
      removed: [],
      unknown: [],
    });
    expect(filesOf()).toEqual([
      ".nojekyll",
      "pr/12/assets/page.js",
      "pr/12/bundle/root/review.json",
      "pr/12/bundle/root/storybook-*/iframe.html",
      "pr/12/gate.json",
      "pr/12/index.html",
      "pr/12/shown.json",
    ]);
    const others = git("for-each-ref")
      .split("\n")
      .filter((line) => !line.endsWith(`refs/heads/${BRANCH}`))
      .join("\n");
    expect(others).toBe(before);
    expect(git("log", "-1", "--format=%an|%s", BRANCH)).toBe(
      "github-actions[bot]|Publish the design review of pull request 12",
    );
  });

  it("replaces the branch, so its history does not grow", async () => {
    await run(preview(12, "one"));
    await run(preview(13, "two"));
    await run(preview(12, "three"));
    expect(git("rev-list", "--count", BRANCH)).toBe("1");
    expect(pullsOf()).toEqual([12, 13]);
    expect(readStory(12)).toBe("three");
    expect(readStory(13)).toBe("two");
  });

  it("keeps the files that people put on the branch", async () => {
    await run(preview(12, "a\n$Id$\n"));
    const store = (input: string) =>
      execFileSync("git", ["-C", remote, "hash-object", "-w", "--stdin"], {
        input,
        encoding: "utf8",
      }).trim();
    const blob = store("a\r\nb\n");
    const entries = [
      git("ls-tree", BRANCH),
      `100644 blob ${blob}\tCNAME`,
      // It would change the bytes of every file on the branch.
      `100644 blob ${store("* text eol=crlf ident\n")}\t.gitattributes`,
    ];
    const before = git("rev-parse", `${BRANCH}:pr/12`);
    const tree = execFileSync("git", ["-C", remote, "mktree"], {
      input: `${entries.join("\n")}\n`,
      encoding: "utf8",
    }).trim();
    const commit = git(
      ...["-c", "user.name=Ada", "-c", "user.email=ada@example.com"],
      ...["commit-tree", tree, "-m", "Name"],
    );
    git("update-ref", `refs/heads/${BRANCH}`, commit);
    await run(preview(13));
    expect(git("rev-parse", `${BRANCH}:CNAME`)).toBe(blob);
    expect(git("rev-parse", `${BRANCH}:pr/12`)).toBe(before);
    expect(pullsOf()).toEqual([12, 13]);
  });

  it("pushes nothing when nothing changed", async () => {
    await run(preview(12));
    const tip = git("rev-parse", BRANCH);
    expect((await run(preview(12))).isPushed).toBe(false);
    expect((await run(sweep())).isPushed).toBe(false);
    expect(git("rev-parse", BRANCH)).toBe(tip);
  });

  it("makes no branch for a sweep", async () => {
    expect(await run(sweep())).toMatchObject({ isPushed: false, removed: [] });
    expect(git("branch", "--list", BRANCH)).toBe("");
  });

  describe("two jobs at once", () => {
    it.each([
      ["when the branch is new", false],
      ["when the branch is there", true],
    ])("keep both previews %s", async (_, exists) => {
      if (exists) {
        open.set(7, HEAD);
        await run(preview(7));
      }
      const seen: number[] = [];
      const result = await run(preview(12), {
        // The second answer comes after the checkout and right before the push.
        onList: async (count) => {
          seen.push(count);
          if (count === 2) await run(preview(13));
        },
      });
      expect(result.isPushed).toBe(true);
      expect(seen).toEqual([1, 2, 3, 4]);
      expect(pullsOf()).toEqual(exists ? [12, 13, 7] : [12, 13]);
      expect(git("rev-list", "--count", BRANCH)).toBe("1");
    });

    it("keep both previews when they really run at the same time", async () => {
      const results = await Promise.all([run(preview(12)), run(preview(13))]);
      expect(results.map(({ isPushed }) => isPushed)).toEqual([true, true]);
      expect(pullsOf()).toEqual([12, 13]);
    });

    it("end with an error after three lost races", async () => {
      let other = 100;
      await expect(
        run(preview(12), {
          onList: async (count) => {
            if (count % 2 !== 0) return;
            other += 1;
            open.set(other, HEAD);
            await run(preview(other));
          },
        }),
      ).rejects.toMatchObject({ problem: "push-failed" });
      expect(pullsOf()).toEqual([101, 102, 103]);
    });
  });

  it("removes a closed pull request with the next build, or in a sweep", async () => {
    await run(preview(12));
    await run(preview(13));
    open.delete(12);
    closed.add(12);
    expect(await run(preview(13, "new"))).toMatchObject({ removed: [12] });
    expect(pullsOf()).toEqual([13]);
    open.delete(13);
    closed.add(13);
    expect(await run(sweep())).toMatchObject({
      isPushed: true,
      removed: [13],
    });
    expect(filesOf()).toEqual([".nojekyll"]);
  });

  it("does not trust a list without a pull request that is open", async () => {
    await run(preview(12));
    const wrong = fakeHost();
    const folder = join(root, "wrong");
    mkdirSync(folder);
    const branch = await createSiteBranch({ remote, folder });
    const result = await runPublishJob({
      ...{ branch, limits: PUBLISH_LIMITS, work: sweep() },
      pulls: { ...wrong, listOpen: async () => [] },
    });
    expect(result.removed).toEqual([]);
    expect(pullsOf()).toEqual([12]);
  });

  it("removes nothing when the host fails, or does not know a number", async () => {
    await run(preview(12));
    await expect(
      run(sweep(), { onList: () => Promise.reject(new Error("Down")) }),
    ).rejects.toThrow("Down");
    open.clear();
    expect(await run(sweep())).toMatchObject({ removed: [], unknown: [12] });
    expect(pullsOf()).toEqual([12]);
  });

  it("removes the preview of an open pull request by hand", async () => {
    await run(preview(12));
    await run(preview(13));
    expect(await run(sweep(12))).toMatchObject({ removed: [12] });
    expect(pullsOf()).toEqual([13]);
  });

  describe("a pull request that changes during the build", () => {
    it("publishes nothing after a close, and sweeps what came late", async () => {
      await run(preview(12));
      open.delete(12);
      closed.add(12);
      // The build of 12 ends after the close.
      expect(await run(preview(12, "late"))).toMatchObject({
        preview: { kind: "closed", pull: 12 },
        removed: [12],
      });
      expect(pullsOf()).toEqual([]);
    });

    it("sweeps a preview whose push came after the last look", async () => {
      // The job for "closed" sweeps while the push of the build is on its way.
      await run(preview(12));
      open.delete(12);
      closed.add(12);
      expect(pullsOf()).toEqual([12]);
      expect(await run(sweep())).toMatchObject({ removed: [12] });
      expect(pullsOf()).toEqual([]);
    });

    it("sees a close and a new commit right before the push", async () => {
      open.set(7, HEAD);
      await run(preview(7));
      const closing = await run(preview(12), {
        onList: (count) => {
          if (count === 2) {
            open.delete(12);
            closed.add(12);
          }
        },
      });
      expect(closing.preview).toEqual({ kind: "closed", pull: 12 });
      const pushing = await run(preview(13), {
        onList: (count) => {
          if (count === 2) open.set(13, NEWER);
        },
      });
      expect(pushing.preview).toEqual({ kind: "outdated", pull: 13 });
      expect(pullsOf()).toEqual([7]);
    });

    it("publishes no build of an older commit", async () => {
      open.set(12, NEWER);
      expect(await run(preview(12))).toMatchObject({
        isPushed: false,
        preview: { kind: "outdated" },
      });
    });
  });

  it("stops when gate.json is for another commit than the run", async () => {
    await expect(run(preview(12, "story", NEWER))).rejects.toMatchObject({
      problem: "wrong-head",
    });
    expect(git("branch", "--list", BRANCH)).toBe("");
  });

  it("pushes the sweep when the site is full, and reports the rest", async () => {
    await run(preview(12, "x".repeat(20_000)));
    open.set(7, HEAD);
    await run(preview(7, "x".repeat(20_000)));
    open.delete(7);
    closed.add(7);
    const result = await run(
      preview(13, "x".repeat(20_000)),
      {},
      {
        siteBytes: 30_000,
      },
    );
    expect(result).toMatchObject({
      isPushed: true,
      removed: [7],
      preview: { kind: "refused", error: { problem: "site-full" } },
    });
    expect(pullsOf()).toEqual([12]);
  });
});

describe("createSiteBranch", () => {
  it.skipIf(process.platform === "win32")(
    "uses no setting, hook or filter of this computer",
    async () => {
      const evil = join(root, "evil.sh");
      writeFileSync(evil, `#!/bin/sh\ntouch ${join(root, "ran")}\ncat\n`);
      chmodSync(evil, 0o755);
      const hooks = join(root, "hooks");
      mkdirSync(hooks);
      for (const name of ["pre-push", "reference-transaction", "post-commit"]) {
        writeFileSync(join(hooks, name), `#!/bin/sh\n${evil}\nexit 1\n`);
        chmodSync(join(hooks, name), 0o755);
      }
      const config = join(root, "gitconfig");
      writeFileSync(
        config,
        `[core]\n hooksPath = ${hooks}\n fsmonitor = ${evil}\n attributesFile = ${root}/attributes\n[filter "evil"]\n clean = ${evil}\n smudge = ${evil}\n[commit]\n gpgSign = true\n`,
      );
      writeFileSync(join(root, "attributes"), "* filter=evil\n");
      vi.stubEnv("GIT_CONFIG_GLOBAL", config);
      vi.stubEnv("GIT_DIR", join(root, "nowhere"));
      await run(preview(12));
      await run(preview(13));
      vi.unstubAllEnvs();
      expect(readdirSync(root)).not.toContain("ran");
      expect(pullsOf()).toEqual([12, 13]);
    },
  );

  it("names the reason of a push that the host refuses", async () => {
    const hook = join(remote, "hooks/pre-receive");
    mkdirSync(join(remote, "hooks"), { recursive: true });
    writeFileSync(hook, "#!/bin/sh\necho 'No force push here' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    await expect(run(preview(12))).rejects.toMatchObject({
      problem: "push-failed",
      message: expect.stringContaining("No force push here"),
    });
  });

  it("needs an https address for a token, and never shows the token", async () => {
    const folder = join(root, "token");
    mkdirSync(folder);
    await expect(
      createSiteBranch({ remote, folder, token: "s3cret" }),
    ).rejects.toThrow("https://");
    // A port without a server can leave Git waiting, so this one hangs up.
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    const port = typeof address === "object" ? address?.port : undefined;
    try {
      const branch = await createSiteBranch({
        remote: `https://127.0.0.1:${port}/s3cret/x.git`,
        folder,
        token: "s3cret",
      });
      const error = await branch.checkOut().catch((caught: unknown) => caught);
      expect(String(error)).toContain("git ls-remote");
      expect(String(error)).not.toContain("s3cret");
    } finally {
      server.close();
    }
  });
});

describe("createGitHubPulls", () => {
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  const host = (
    answers: Record<string, { status?: number; body: unknown }>,
  ) => {
    requests.length = 0;
    return createGitHubPulls({
      ...{ owner: "DevDogsUGA", repo: "x", token: "t0ken" },
      fetch: async (input, init) => {
        const url = String(input).replace("https://api.github.com", "");
        requests.push({ url, init });
        const { status = 200, body } = answers[url] ?? {
          status: 404,
          body: { message: "Not Found" },
        };
        return new Response(JSON.stringify(body), { status });
      },
    });
  };
  const LIST = "/repos/DevDogsUGA/x/pulls?state=open&per_page=100&page=1";
  const pull = (number: number, more = {}) => ({
    ...{ number, state: "open", head: { sha: HEAD, ref: "$(id)" } },
    ...more,
  });

  it("takes the number and the commit of each open pull request", async () => {
    const pulls = host({ [LIST]: { body: [pull(12), pull(13)] } });
    expect(await pulls.listOpen()).toEqual([
      { number: 12, head: HEAD },
      { number: 13, head: HEAD },
    ]);
  });

  it.each([
    ["an error", { status: 500, body: {} }],
    ["no list", { body: {} }],
    ["a closed one", { body: [pull(12, { state: "closed" })] }],
    ["no commit", { body: [pull(12, { head: { sha: "main" } })] }],
    ["a wrong number", { body: [pull(12, { number: "../13" })] }],
  ])("rejects %s", async (_, answer) => {
    await expect(host({ [LIST]: answer }).listOpen()).rejects.toThrow();
  });

  it("reads the state of one pull request", async () => {
    const path = "/repos/DevDogsUGA/x/pulls";
    const pulls = host({
      [`${path}/12`]: { body: { state: "closed" } },
      [`${path}/13`]: { body: { state: "open" } },
      [`${path}/14`]: { body: { state: "merged" } },
      [`${path}/15`]: { status: 502, body: {} },
    });
    expect(await pulls.readState(12)).toBe("closed");
    expect(await pulls.readState(13)).toBe("open");
    expect(await pulls.readState(99)).toBe("unknown");
    await expect(pulls.readState(14)).rejects.toThrow("no known state");
    await expect(pulls.readState(15)).rejects.toThrow("502");
  });

  it("asks for a build of GitHub Pages", async () => {
    const path = "/repos/DevDogsUGA/x/pages/builds";
    await host({ [path]: { status: 201, body: {} } }).requestBuild();
    expect(requests).toMatchObject([{ url: path, init: { method: "POST" } }]);
  });
});
