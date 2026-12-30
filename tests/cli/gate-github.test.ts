/**
 * Plays the trusted job of `design-review.yml`. A bare repository stands in for
 * GitHub's, the head comes from a fork, and the folders come from the script in
 * the template. Only the network and the runner are fakes.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/index";
import type { CommandResult } from "../../src/core/cli-types";
import { DEFAULT_PATHS } from "../../src/core/config";
import { type GateFile, readGateFile } from "../../src/gate/gate-file";
import {
  RUNNING,
  RUNNING_AGAIN,
  TOO_MANY_CHANGES,
} from "../../src/gate/job";
import { formatRecord, type RecordItem } from "../../src/gate/record";
import { recordOf } from "../../src/host/values";
import {
  type FakeAnswer,
  type FakeRequest,
  fakeFetch,
} from "../unit/fake-host";
import { jobsOf, stepsOf } from "../unit/workflow-text";

const CARD = "apps/web/src/ui/card.stories.tsx";
const BADGE = "apps/web/src/ui/badge.stories.tsx";
const REPOSITORY = "acme/site";
const API = `/repos/${REPOSITORY}`;
const TOKEN = "token-of-the-job";
const GONE = "These stories are gone or moved out of the check";

const template = readFileSync(
  fileURLToPath(new URL("../unit/fixtures/design-review.yml", import.meta.url)),
  "utf8",
);
/** The scripts of the template need them, and Windows lacks some. */
const canPlay =
  process.platform !== "win32" &&
  ["bash", "jq"].every((name) => spawnSync(name, ["--version"]).status === 0);

let folder: string;
/** GitHub's copy, the clone of the author, and the checkout of the job. */
let origin: string;
let fork: string;
let trusted: string;
/** RUNNER_TEMP. */
let temporary: string;
/** A file that exists as soon as anything from the pull request ran. */
let marker: string;
let github: FakeGitHub;

interface Commenter {
  id: number;
  login: string;
  permission: string;
  type?: "User" | "Bot";
}
const ADA: Commenter = { id: 1, login: "ada", permission: "write" };
/** They opened the pull request, and may write too. */
const AUTHOR: Commenter = { id: 2, login: "mallory", permission: "write" };
const STRANGER: Commenter = { id: 3, login: "stranger", permission: "read" };

/** The parts of the API that the job uses. */
class FakeGitHub {
  head = "";
  base = "";
  comments: { by: Commenter; body: string; isEdited: boolean }[] = [];
  statuses: {
    commit: string;
    context: string;
    state: string;
    description: string;
    target_url?: string;
  }[] = [];
  /** The other open pull requests. */
  others: { number: number; head: string }[] = [];
  /** The pull request 6, whose branch is then the target of this one. */
  below: { by: Commenter; body: string; isEdited: boolean }[] | null = null;
  /** Runs before each answer. A result replaces the answer. */
  before: (request: FakeRequest, count: number) => FakeAnswer | undefined =
    () => undefined;

  start() {
    const { fetch, requests } = fakeFetch(
      (request, count) => this.before(request, count) ?? this.answer(request),
    );
    vi.stubGlobal("fetch", fetch);
    return requests;
  }

  /** Every status, also the one that a run sets at its start. */
  allStatesOf(commit = this.head) {
    return this.statuses
      .filter((status) => status.commit === commit)
      .map(({ state }) => state);
  }

  /** Only the results. */
  statesOf(commit = this.head) {
    return this.statuses
      .filter(
        ({ commit: own, description }) =>
          own === commit && ![RUNNING, RUNNING_AGAIN].includes(description),
      )
      .map(({ state }) => state);
  }

  pull() {
    const { id, login } = AUTHOR;
    return {
      number: 7,
      html_url: `https://github.com/${REPOSITORY}/pull/7`,
      user: { id, login, type: "User" },
      state: "open",
      head: { ref: "feat/card", sha: this.head, repo: { id: 11 } },
      base: {
        ref: this.below ? "feat/below" : "main",
        repo: { id: 10, default_branch: "main" },
      },
    };
  }

  private pullBelow() {
    return {
      ...{ number: 6, state: "open" },
      user: { id: 9, login: "below", type: "User" },
      head: { ref: "feat/below", sha: "6".repeat(40), repo: { id: 10 } },
      base: { ref: "main", repo: { id: 10, default_branch: "main" } },
    };
  }

  compare() {
    return { merge_base_commit: { sha: this.base } };
  }

  private answer({ method, path, body }: FakeRequest): FakeAnswer {
    const [start = ""] = path.split("?");
    if (path === `${API}/pulls/7`) return { body: this.pull() };
    if (path.startsWith(`${API}/pulls?state=open&head=acme%3Afeat%2Fbelow`))
      return { body: this.below ? [this.pullBelow()] : [] };
    if (start === `${API}/pulls`)
      return {
        body: [
          { number: 7, state: "open", head: { sha: this.head } },
          ...this.others.map(({ number, head }) => ({
            ...{ number, state: "open", head: { sha: head } },
          })),
        ],
      };
    if (start === `${API}/compare/main...${this.head}`)
      return { body: this.compare() };
    if (path === "/graphql") {
      const isBelow = JSON.stringify(body).includes('"number":6');
      return { body: this.page(isBelow ? (this.below ?? []) : this.comments) };
    }
    const login = /\/collaborators\/(.+)\/permission$/.exec(start)?.[1];
    const person = [...this.comments, ...(this.below ?? [])].find(
      ({ by }) => by.login === login,
    )?.by;
    if (person)
      return {
        body: { permission: person.permission, user: { id: person.id } },
      };
    const commit = /\/(?:commits|statuses)\/([0-9a-f]{40})/.exec(start)?.[1];
    if (commit && method === "GET")
      return {
        body: {
          statuses: this.statuses
            .filter((status) => status.commit === commit)
            .slice(-1),
        },
      };
    if (commit && method === "POST") {
      const { context, state, description, target_url } = recordOf(body, "");
      this.statuses.push({
        ...{ commit, context: String(context), state: String(state) },
        description: String(description),
        ...(target_url !== undefined && { target_url: String(target_url) }),
      });
      return { status: 201, body: {} };
    }
    return { status: 404, body: { message: "Not Found" } };
  }

  private page(comments: FakeGitHub["comments"]) {
    return {
      data: {
        repository: {
          pullRequest: {
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: comments.map(({ by, body, isEdited }, index) => ({
                fullDatabaseId: String(index + 1),
                url: `https://github.com/${REPOSITORY}/pull/7#issuecomment-${index + 1}`,
                body,
                createdAt: `2026-12-27T06:${String(index).padStart(2, "0")}:00Z`,
                lastEditedAt: isEdited ? "2026-12-27T07:00:00Z" : null,
                author: {
                  __typename: by.type ?? "User",
                  login: by.login,
                  databaseId: by.id,
                },
              })),
            },
          },
        },
      },
    };
  }
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(fork, path)), { recursive: true });
  writeFileSync(join(fork, path), text);
};
const configOf = (more: object = {}) =>
  JSON.stringify({
    schemaVersion: 1,
    kitVersion: "0.5.0",
    framework: "vite",
    paths: { ...DEFAULT_PATHS, ui: "src/ui", theme: "src/theme.css" },
    ...more,
  });
const writeComponent = (name: string, code: string, app = "apps/web") => {
  write(`${app}/src/ui/${name}.tsx`, `export const ${name} = () => ${code};\n`);
  write(
    `${app}/src/ui/${name}.stories.tsx`,
    `import { ${name} } from "./${name}";\nexport default { component: ${name} };\n`,
  );
};
const writeApp = (app: string) => {
  write(`${app}/package.json`, '{ "name": "app" }');
  write(`${app}/src/theme.css`, "@theme { --color-card: white; }\n");
  write(`${app}/design-kit.json`, configOf());
  writeComponent("card", '"bg-card"', app);
};
const commit = () => {
  git(fork, "add", "--all", "--force");
  git(fork, "commit", "--quiet", "--no-gpg-sign", "-m", "Work");
  return git(fork, "rev-parse", "HEAD");
};
/** A commit of the default branch. The job has it checked out. */
const merge = () => {
  git(fork, "switch", "--quiet", "main");
  const done = commit();
  git(fork, "push", "--quiet", "origin", "main");
  if (existsSync(trusted)) git(trusted, "pull", "--quiet");
  return done;
};
/** Commits the files of the fork as the new head of the pull request. */
const push = () => {
  github.head = commit();
  github.base = git(fork, "merge-base", "origin/main", "HEAD");
  git(fork, "push", "--quiet", "--force", "origin", "HEAD:refs/pull/7/head");
  return github.head;
};

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-job-")));
  origin = join(folder, "origin.git");
  fork = join(folder, "fork");
  trusted = join(folder, "trusted");
  temporary = join(folder, "runner");
  marker = join(folder, "marker");
  mkdirSync(temporary);
  mkdirSync(join(folder, "home"));

  // The runner knows a filter, and a pull request can name it for its files.
  const settings = join(folder, "home/gitconfig");
  const command = `sh -c 'touch "${marker}"; cat'`;
  writeFileSync(
    settings,
    [
      "[user]\n\tname = Mallory\n\temail = mallory@example.com",
      "[init]\n\tdefaultBranch = main",
      `[filter "ran"]\n\tsmudge = ${JSON.stringify(command)}\n\trequired = false`,
      `[diff "ran"]\n\ttextconv = ${JSON.stringify(`touch '${marker}'; cat`)}\n\tcommand = ${JSON.stringify(`touch '${marker}'`)}`,
      "",
    ].join("\n"),
  );
  vi.stubEnv("GIT_CONFIG_GLOBAL", settings);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", "1");
  vi.stubEnv("GITHUB_TOKEN", TOKEN);
  vi.stubEnv("GITHUB_STEP_SUMMARY", join(folder, "summary.md"));
  vi.stubEnv("GITHUB_SERVER_URL", "https://github.com");
  vi.stubEnv("GITHUB_REPOSITORY", REPOSITORY);
  vi.stubEnv("GITHUB_RUN_ID", "99");
  vi.spyOn(console, "error").mockImplementation(() => undefined);

  github = new FakeGitHub();
  execFileSync("git", ["init", "--quiet", "--bare", origin]);
  // GitHub gives every commit that it has.
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  execFileSync("git", ["init", "--quiet", fork]);
  git(fork, "remote", "add", "origin", `file://${origin}`);
  writeApp("apps/web");
  writeComponent("badge", '"p-1"');
  git(fork, "commit", "--quiet", "--no-gpg-sign", "--allow-empty", "-m", "0");
  merge();
  execFileSync("git", ["clone", "--quiet", `file://${origin}`, trusted]);
  git(fork, "switch", "--quiet", "--create", "feat/card");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

// ---- The steps of the template

/** The script of a step with its variables, as the runner gives them. */
function readStep(job: string, name: string) {
  const step = stepsOf(jobsOf(template)[job] ?? "").find(
    (entry) => entry.name === name,
  );
  if (!step?.run) throw new Error(`The template has no step ${name}.`);
  const values: Record<string, string> = {
    "github.token": TOKEN,
    "matrix.pull": "7",
  };
  const env = Object.fromEntries(
    [...step.text.matchAll(/^ {10}([A-Z_]+): (.+)$/gm)].map(
      ([, key = "", value = ""]) => [
        key,
        value
          .replace(/\$\{\{ (.+?) \}\}/g, (_, text) => values[text] ?? "")
          .replace(/^"(.*)"$/, "$1"),
      ],
    ),
  );
  return { script: step.run, env };
}

/** Bash as the runner starts it. `programs` are scripts for the PATH. */
function runStep(
  job: string,
  name: string,
  programs: Record<string, string>,
  variables: Record<string, string> = {},
) {
  const bin = join(folder, "bin");
  mkdirSync(bin, { recursive: true });
  // A step waits between two tries, and no test has to.
  for (const [program, text] of Object.entries({ sleep: "", ...programs })) {
    writeFileSync(join(bin, program), `#!/usr/bin/env bash\n${text}\n`);
    chmodSync(join(bin, program), 0o755);
  }
  const { script, env } = readStep(job, name);
  const file = join(folder, "step.sh");
  writeFileSync(file, script);
  return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", file], {
    cwd: trusted,
    encoding: "utf8",
    env: {
      ...process.env,
      ...{ RUNNER_TEMP: temporary, FAKE: folder },
      ...env,
      ...variables,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
    },
  });
}

/** `gh api`, with the answers of the fake as they are now. */
const GH = `
case "$2" in
  repos/${REPOSITORY}/pulls/7) cat "$FAKE/pull.json" ;;
  repos/${REPOSITORY}/compare/*) jq --raw-output "$4" < "$FAKE/compare.json" ;;
  *) echo "No answer for $2" >&2; exit 1 ;;
esac`;

function fetchFolders() {
  for (const name of ["head", "base"]) {
    rmSync(join(temporary, name), { recursive: true, force: true });
    git(trusted, "worktree", "prune");
  }
  writeFileSync(join(folder, "pull.json"), JSON.stringify(github.pull()));
  writeFileSync(join(folder, "compare.json"), JSON.stringify(github.compare()));
  const { status, stderr } = runStep(
    "gate",
    "Fetch the files of the pull request as data",
    { gh: GH },
  );
  if (status !== 0) throw new Error(stderr);
}

async function check(...args: string[]): Promise<CommandResult> {
  let printed = "";
  vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    printed += String(text);
    return true;
  });
  await runCli([
    ...["gate", "--json", "--host", "github", "--pull", "7"],
    ...["--repository", REPOSITORY, "--cwd", join(trusted, "apps/web")],
    ...["--head-dir", join(temporary, "head")],
    ...["--base-dir", join(temporary, "base"), ...args],
  ]);
  const result: CommandResult = JSON.parse(printed);
  return result;
}

/** The whole job. */
async function run(...args: string[]): Promise<CommandResult> {
  github.start();
  fetchFolders();
  return check(...args);
}

const summary = () => readFileSync(join(folder, "summary.md"), "utf8");
const say = (by: Commenter, body: string, isEdited = false) =>
  github.comments.push({ by, body, isEdited });
function review(by: Commenter, ...items: RecordItem[]) {
  const record = formatRecord({ head: github.head, items });
  if (record.kind !== "text") throw new Error("No record.");
  say(by, record.text);
}
/** What a person gets who runs the gate in their own clone. */
async function hashOf(story: string): Promise<string> {
  let printed = "";
  vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    printed += String(text);
    return true;
  });
  await runCli(["gate", "--json", "--host", "local", "--cwd", fork]);
  const { gate }: CommandResult = JSON.parse(printed);
  const hash = gate?.items.find((item) => item.story === story)?.hash;
  if (!hash) throw new Error(`${story} has no hash.`);
  return hash;
}
const approve = async (by: Commenter, story = CARD) =>
  review(by, { story, verdict: "approved", hash: await hashOf(story) });
const statesOf = ({ gate }: CommandResult) =>
  Object.fromEntries(
    gate?.items.map(({ story, state }) => [story, state]) ?? [],
  );

describe.runIf(canPlay)("design-kit gate --host github", () => {
  it("waits for a review, and passes after one", async () => {
    writeComponent("card", '"bg-card p-2"');
    const head = push();
    const waiting = await run();
    expect(waiting).toMatchObject({
      ok: true,
      exitCode: 0,
      gate: { state: "pending", head, base: github.base },
    });
    const status = {
      commit: head,
      context: "Design review",
      state: "pending",
      target_url: `https://github.com/${REPOSITORY}/actions/runs/99`,
    };
    expect(github.statuses).toEqual([
      { ...status, description: RUNNING },
      {
        ...status,
        description: "1 of 1 component waits for a design review.",
      },
    ]);
    expect(summary()).toContain(`\`${CARD}\`: waits for a review`);
    expect(summary()).toContain("### Components without an approval file");

    await approve(ADA);
    const page = "https://example.github.io/web/pr/7/";
    const passed = await run("--page-url", page);
    expect(statesOf(passed)).toEqual({ [CARD]: "approved" });
    // The status was pending already, so the second run did not set that again.
    expect(github.allStatesOf()).toEqual(["pending", "pending", "success"]);
    expect(github.statuses.at(-1)?.target_url).toBe(page);
  });

  it("passes when no component changed", async () => {
    write("README.md", "# Hello\n");
    push();
    await run();
    expect(github.statuses).toMatchObject([
      { state: "pending", description: RUNNING },
      { state: "success", description: "No component changed." },
    ]);
  });

  it.each<[string, Commenter]>([
    ["a stranger", STRANGER],
    ["the author", AUTHOR],
    [
      "a bot",
      { id: 4, login: "helper[bot]", permission: "write", type: "Bot" },
    ],
  ])("takes no approval from %s", async (_, by) => {
    writeComponent("card", '"bg-card p-2"');
    push();
    await approve(by);
    await run();
    expect(github.statesOf()).toEqual(["pending"]);
  });

  it("takes no approval from an edited comment, or for another version", async () => {
    writeComponent("card", '"bg-card p-2"');
    push();
    await approve(ADA);
    const [comment] = github.comments;
    if (comment) comment.isEdited = true;
    await run();
    expect(github.statesOf()).toEqual(["pending"]);

    if (comment) comment.isEdited = false;
    writeComponent("card", '"bg-card p-3"');
    push();
    await run();
    expect(github.statesOf()).toEqual(["pending"]);
  });

  it("asks for the role of nobody without a record", async () => {
    writeComponent("card", '"bg-card p-2"');
    push();
    say(STRANGER, "Nice! ```json\n{}\n```");
    const requests = github.start();
    fetchFolders();
    await check();
    expect(requests.filter(({ path }) => path.includes("collab"))).toEqual([]);
  });

  describe("when an approval is withdrawn", () => {
    beforeEach(async () => {
      writeComponent("card", '"bg-card p-2"');
      push();
      await approve(ADA);
      await run();
      expect(github.statesOf()).toEqual(["success"]);
    });

    it("ends the success before it reads anything", async () => {
      review(ADA, {
        ...{ story: CARD, verdict: "changes" },
        comments: [{ text: "Too light" }],
      });
      const requests = github.start();
      fetchFolders();
      await check();
      expect(github.statuses.slice(1)).toMatchObject([
        { state: "success" },
        { state: "pending", description: RUNNING_AGAIN },
        // The text of the run does not stay.
        { state: "pending", description: "card needs a change, says ada." },
      ]);
      const paths = requests.map(({ method, path }) => `${method} ${path}`);
      expect(
        paths.findIndex((path) => path.startsWith("POST /repos")),
      ).toBeLessThan(paths.indexOf("POST /graphql"));
      expect(summary()).toContain("Too light");
    });

    it("notices a deleted comment", async () => {
      github.comments = [];
      await run();
      expect(github.statesOf().at(-1)).toBe("pending");
    });

    it("leaves no success after an error at a later step", async () => {
      github.comments = [];
      github.start();
      fetchFolders();
      github.before = ({ path }) =>
        path === "/graphql" ? { status: 502, body: {} } : undefined;
      expect((await check()).exitCode).toBe(1);
      expect(github.allStatesOf()).toEqual(["pending", "success", "pending"]);
    });

    it("leaves no success when GitHub cannot compare the commits", async () => {
      github.start();
      fetchFolders();
      github.before = ({ path }) =>
        path.includes("/compare/") ? { status: 500, body: {} } : undefined;
      expect((await check()).exitCode).toBe(1);
      expect(github.allStatesOf().at(-1)).toBe("pending");
    });
  });

  describe("on top of another pull request", () => {
    beforeEach(async () => {
      writeComponent("card", '"bg-card p-2"');
      push();
      await approve(ADA);
      // The approval is only in the lower one.
      github.below = github.comments;
      github.comments = [];
    });

    it("takes an approval from there", async () => {
      const { gate } = await run();
      expect(gate).toMatchObject({
        state: "passed",
        items: [{ reasons: ["ada approved it in pull request 6."] }],
      });
      expect(github.statesOf()).toEqual(["success"]);
    });

    it("takes none for other content", async () => {
      writeComponent("card", '"bg-card p-3"');
      push();
      expect((await run()).gate?.state).toBe("pending");
    });

    it("takes none of a person who lost write access", async () => {
      github.below = (github.below ?? []).map((one) => ({
        ...one,
        by: { ...ADA, permission: "read" },
      }));
      expect((await run()).gate?.state).toBe("pending");
    });

    it("waits after the lower one is closed or its approval is gone", async () => {
      await run();
      github.below = [];
      expect((await run()).gate?.state).toBe("pending");
      expect(github.statesOf().at(-1)).toBe("pending");
    });

    it.each(["before", "while"])(
      "does not pass when someone deletes the approval there %s GitHub gets the success",
      async (when) => {
        github.start();
        fetchFolders();
        let reads = 0;
        github.before = ({ method, path, body }) => {
          if (path === "/graphql") reads += 1;
          const isNow =
            when === "before"
              ? reads === 3
              : method === "POST" && recordOf(body, "").state === "success";
          if (isNow) github.below = [];
          return undefined;
        };
        expect((await check()).gate?.state).toBe("pending");
        expect(github.allStatesOf().at(-1)).toBe("pending");
      },
    );

    it("sets no success when GitHub does not list the lower ones", async () => {
      github.start();
      fetchFolders();
      github.before = ({ path }) =>
        path.includes("head=acme") ? { status: 502, body: {} } : undefined;
      expect((await check()).exitCode).toBe(1);
      expect(github.statesOf()).not.toContain("success");
    });
  });

  describe("with --recheck, once a day", () => {
    const PAGE = `https://example.github.io/web/pr/7/`;
    beforeEach(async () => {
      writeComponent("card", '"bg-card p-2"');
      push();
      await approve(ADA);
      await run("--page-url", PAGE);
      expect(github.allStatesOf()).toEqual(["pending", "success"]);
    });

    it("writes nothing when the success is still right", async () => {
      const result = await run("--recheck");
      expect(result).toMatchObject({ exitCode: 0, gate: { state: "passed" } });
      expect(github.allStatesOf()).toEqual(["pending", "success"]);
      expect(github.statuses.at(-1)?.target_url).toBe(PAGE);
    });

    it("ends the success of a person who lost write access", async () => {
      github.comments = github.comments.map((comment) => ({
        ...comment,
        by: { ...comment.by, permission: "read" },
      }));
      expect((await run("--recheck")).gate?.state).toBe("pending");
      expect(github.statuses.slice(2)).toMatchObject([
        {
          state: "pending",
          description: "1 of 1 component waits for a design review.",
        },
      ]);
    });

    it("ends the success when it cannot tell", async () => {
      github.start();
      fetchFolders();
      github.before = ({ path }) =>
        path === "/graphql" ? { status: 502, body: {} } : undefined;
      expect((await check("--recheck")).exitCode).toBe(1);
      expect(github.statuses.slice(2)).toMatchObject([
        { state: "pending", description: RUNNING_AGAIN },
      ]);
    });

    it("ends the success when someone deletes the approval during the run", async () => {
      const requests = github.start();
      fetchFolders();
      github.before = ({ path }) => {
        const count = requests.filter((one) => one.path === "/graphql").length;
        if (path === "/graphql" && count === 2) github.comments = [];
        return undefined;
      };
      expect((await check("--recheck")).gate?.state).toBe("pending");
      expect(github.allStatesOf().at(-1)).toBe("pending");
    });

    it("sets a result on a commit that has none", async () => {
      github.statuses = [];
      await run("--recheck");
      expect(github.allStatesOf()).toEqual(["pending", "success"]);
    });
  });

  describe("with --out", () => {
    beforeEach(() => {
      write("README.md", "# Hello\n");
      push();
    });

    it("writes the file before the result", async () => {
      const out = join(folder, "gate.json");
      github.start();
      fetchFolders();
      let wasThere: boolean | null = null;
      github.before = ({ method, body }) => {
        if (method === "POST" && JSON.stringify(body).includes("success"))
          wasThere = existsSync(out);
        return undefined;
      };
      expect(await check("--out", out)).toMatchObject({ created: [out] });
      expect(wasThere).toBe(true);
      expect(github.statesOf()).toEqual(["success"]);
    });

    it("sets no success when it cannot write the file", async () => {
      // A file is where its folder would be.
      writeFileSync(join(folder, "blocked"), "");
      const result = await run("--out", join(folder, "blocked", "gate.json"));
      expect(result.exitCode).toBe(2);
      expect(github.allStatesOf()).toEqual(["pending"]);
    });

    it("leaves no file when GitHub does not take the result", async () => {
      const out = join(folder, "gate.json");
      github.start();
      fetchFolders();
      github.before = ({ method, body }) =>
        method === "POST" && JSON.stringify(body).includes("success")
          ? { status: 500, body: {} }
          : undefined;
      expect((await check("--out", out)).exitCode).toBe(1);
      expect(existsSync(out)).toBe(false);
    });
  });

  describe("when another open pull request has the same newest commit", () => {
    const textFor = (names: string) =>
      `Close all but one of the pull requests ${names}, which have the same newest commit. Then run the check again.`;

    it("passes for none of them, and names them", async () => {
      write("README.md", "# Hello\n");
      const head = push();
      github.others = [
        { number: 12, head },
        { number: 5, head: "e".repeat(40) },
        { number: 9, head },
      ];
      const out = join(folder, "gate.json");
      const result = await run("--out", out);
      expect(result).toMatchObject({ ok: true, exitCode: 0, created: [] });
      expect(github.statuses).toMatchObject([
        { state: "pending", description: RUNNING },
        { state: "pending", description: textFor("7, 9 and 12") },
      ]);
      expect(result.nextSteps).toEqual([textFor("7, 9 and 12")]);
      expect(summary()).toContain("7, 9 and 12");
      // The page must not show a result that no status stands for.
      expect(existsSync(out)).toBe(false);

      github.others = [];
      await run();
      expect(github.statesOf().at(-1)).toBe("success");
    });

    it("says so in place of a review that waits", async () => {
      writeComponent("card", '"bg-card p-2"');
      github.others = [{ number: 9, head: push() }];
      await run();
      expect(github.statuses.at(-1)?.description).toBe(textFor("7 and 9"));
    });

    it("keeps the text short enough for GitHub with many of them", async () => {
      write("README.md", "# Hello\n");
      const head = push();
      github.others = Array.from({ length: 40 }, (_, index) => ({
        ...{ number: 1_000_000 + index, head },
      }));
      await run();
      expect(github.statuses.at(-1)?.description).toBe(
        textFor("7, 1000000, 1000001 and 38 others"),
      );
    });
  });

  it("only warns when it cannot write the summary", async () => {
    vi.stubEnv("GITHUB_STEP_SUMMARY", join(folder, "missing", "summary.md"));
    write("README.md", "# Hello\n");
    push();
    expect(await run()).toMatchObject({
      ...{ ok: true, exitCode: 0 },
      diagnostics: [{ id: "gate.no-summary", severity: "warning" }],
    });
    expect(github.statesOf()).toEqual(["success"]);
  });

  it("sets no success after an error at any request", async () => {
    writeComponent("card", '"bg-card p-2"');
    const head = push();
    await approve(ADA);
    const requests = github.start();
    fetchFolders();
    await check();
    expect(github.statesOf()).toEqual(["success"]);
    const count = requests.length;
    // The newest commit, its status, "pending", the pull request with its merge
    // base, the comments, the target, the role of Ada, the pull request with its
    // merge base again, the open pull requests, the comments, the target and the
    // role of Ada again, the comments and the target once more, the result, and
    // the comments and the target after it.
    expect(count).toBe(19);

    // Only 404 has a meaning of its own here. host-github.test.ts has the others.
    for (const status of [404, 500])
      for (let failing = 1; failing <= count; failing++) {
        github.statuses = [
          {
            ...{ commit: head, context: "Design review", state: "success" },
            description: "",
          },
        ];
        github.start();
        github.before = (_, now) =>
          now === failing ? { status, body: { message: "No" } } : undefined;
        const result = await check();
        const label = `${status} at request ${failing}`;
        // An account that is gone has no role, so its approval does not count.
        const isRole = status === 404 && failing === 8;
        // Without the role at the end, the job starts again, and then has it.
        const isLateRole = status === 404 && failing === 14;
        const isDone = isRole || isLateRole;
        expect(result.exitCode, label).toBe(isDone ? 0 : 1);
        if (!isDone)
          expect(result.diagnostics[0]?.id, label).toBe("gate.host-failed");
        // Only the first three can leave the old status. After the 17th,
        // GitHub can have the success, so "pending" follows.
        const after = isRole
          ? ["pending"]
          : isLateRole
            ? ["success"]
            : failing >= 18
              ? ["success", "pending"]
              : failing === 17
                ? ["pending"]
                : [];
        expect(github.allStatesOf().slice(1), label).toEqual(
          failing <= 3 ? [] : ["pending", ...after],
        );
        expect(JSON.stringify(result), label).not.toContain(TOKEN);
      }
  });

  describe("when the pull request changes during the run", () => {
    /** The temporary folders of a new try are gone afterwards. */
    const expectNoFolders = () =>
      expect(
        git(trusted, "worktree", "list", "--porcelain").match(/^worktree /gm),
      ).toHaveLength(3);

    it("checks the new commit after a push, and none passes", async () => {
      writeComponent("card", '"bg-card p-2"');
      const old = push();
      await approve(ADA);
      github.start();
      fetchFolders();
      let newer = "";
      github.before = ({ path }) => {
        if (path.includes("/collaborators/") && newer === "") {
          writeComponent("card", '"bg-card p-3"');
          newer = push();
        }
        return undefined;
      };
      const out = join(folder, "gate.json");
      const result = await check("--out", out);
      expect(result).toMatchObject({
        exitCode: 0,
        gate: { state: "pending", head: newer },
      });
      expect(github.statesOf(old)).toEqual([]);
      expect(github.allStatesOf(old)).toEqual(["pending"]);
      expect(github.statesOf(newer)).toEqual(["pending"]);
      expect(readGate(out).change.head).toBe(newer);
      expectNoFolders();
    });

    /** The first commit changes the card, and the second one no component. */
    const pushTwo = () => {
      const before = git(fork, "rev-parse", "origin/main");
      writeComponent("card", '"bg-card p-2"');
      const between = commit();
      write("README.md", "# Hello\n");
      push();
      expect(github.base).toBe(before);
      return { before, between };
    };

    it("starts again with the new merge base", async () => {
      // The new folders must run nothing that the pull request names either.
      write(".gitattributes", "* filter=ran diff=ran\n");
      const { between } = pushTwo();
      rmSync(marker, { force: true });
      github.start();
      fetchFolders();
      github.before = ({ path }) => {
        // Someone merges the first commit.
        if (path === "/graphql") github.base = between;
        return undefined;
      };
      const out = join(folder, "gate.json");
      const result = await check("--out", out);
      expect(result.gate).toMatchObject({ state: "passed", base: between });
      expect(github.statesOf()).toEqual(["success"]);
      expect(readGate(out).change.base.commit).toBe(between);
      expect(existsSync(marker)).toBe(false);
      expectNoFolders();
    });

    /** Runs `act` once the job asks for the open pull requests, its last step. */
    const atTheEnd = (act: (time: number) => void) => {
      let times = 0;
      github.before = ({ path }) => {
        if (path.startsWith(`${API}/pulls?`)) act(++times);
        return undefined;
      };
    };

    it("does not pass with an approval that someone deletes during the run", async () => {
      writeComponent("card", '"bg-card p-2"');
      push();
      await approve(ADA);
      const out = join(folder, "gate.json");
      github.start();
      fetchFolders();
      atTheEnd(() => (github.comments = []));
      const result = await check("--out", out);
      expect(result.gate?.state).toBe("pending");
      expect(github.statesOf()).toEqual(["pending"]);
      expect(readGate(out).items).toContainEqual(
        expect.objectContaining({ story: CARD }),
      );
      expectNoFolders();
    });

    it("does not pass with an approval that someone deletes during the last look at the roles", async () => {
      writeComponent("card", '"bg-card p-2"');
      push();
      await approve(ADA);
      github.start();
      fetchFolders();
      let isLast = false;
      github.before = ({ path }) => {
        if (path.startsWith(`${API}/pulls?`)) isLast = true;
        else if (isLast && path.includes("/collaborators/"))
          github.comments = [];
        return undefined;
      };
      expect((await check()).gate?.state).toBe("pending");
      expect(github.statesOf()).toEqual(["pending"]);
      expectNoFolders();
    });

    it("does not pass when an approver loses write access during the run", async () => {
      writeComponent("card", '"bg-card p-2"');
      push();
      const guest: Commenter = { id: 8, login: "guest", permission: "write" };
      await approve(guest);
      github.start();
      fetchFolders();
      atTheEnd(() => (guest.permission = "read"));
      await check();
      expect(github.statesOf()).toEqual(["pending"]);
    });

    it("does not start again for a comment that changes no review", async () => {
      writeComponent("card", '"bg-card p-2"');
      push();
      await approve(ADA);
      const requests = github.start();
      fetchFolders();
      atTheEnd(() => {
        say(ADA, "Nice!");
        review(STRANGER, { story: CARD, verdict: "changes", comments: [] });
      });
      await check();
      expect(github.statesOf()).toEqual(["success"]);
      // One for the first decision, two before the success, and one after it.
      expect(requests.filter(({ path }) => path === "/graphql")).toHaveLength(
        4,
      );
    });

    it("takes a success back when someone deletes the approval while GitHub gets it", async () => {
      writeComponent("card", '"bg-card p-2"');
      push();
      await approve(ADA);
      github.start();
      fetchFolders();
      github.before = ({ method, body }) => {
        if (method === "POST" && recordOf(body, "").state === "success")
          github.comments = [];
        return undefined;
      };
      expect((await check()).gate?.state).toBe("pending");
      expect(github.statuses).toMatchObject([
        { state: "pending", description: RUNNING },
        { state: "success" },
        { state: "pending", description: RUNNING_AGAIN },
        {
          state: "pending",
          description: "1 of 1 component waits for a design review.",
        },
      ]);
      expectNoFolders();
    });

    it.each([502, 0])(
      "leaves no success when the answer to it is lost, with status %s",
      async (status) => {
        writeComponent("card", '"bg-card p-2"');
        push();
        await approve(ADA);
        github.start();
        fetchFolders();
        github.before = ({ method, path, body }) => {
          if (method !== "POST" || recordOf(body, "").state !== "success")
            return undefined;
          // GitHub takes the status, and its answer never comes.
          github.comments = [];
          github.statuses.push({
            ...{ commit: path.slice(-40), context: "Design review" },
            ...{ state: "success", description: "" },
          });
          if (status === 0) throw new TypeError("fetch failed");
          return { status, body: {} };
        };
        expect((await check()).exitCode).toBe(1);
        expect(github.allStatesOf()).toEqual(["pending", "success", "pending"]);
      },
    );

    it("stops after three tries when the reviews change each time", async () => {
      writeComponent("card", '"bg-card p-2"');
      push();
      await approve(ADA);
      const hash = await hashOf(CARD);
      github.start();
      fetchFolders();
      atTheEnd((time) =>
        review(
          { id: 20 + time, login: `person-${time}`, permission: "write" },
          { story: CARD, verdict: "approved", hash },
        ),
      );
      await check();
      expect(github.statuses).toMatchObject([
        { state: "pending", description: RUNNING },
        { state: "pending", description: TOO_MANY_CHANGES },
      ]);
    });

    it("stops after three tries, and the status says so", async () => {
      const { before, between } = pushTwo();
      const requests = github.start();
      fetchFolders();
      github.before = ({ path }) => {
        const count = requests.filter((request) =>
          request.path.includes("/compare/"),
        ).length;
        if (path.includes("/compare/"))
          github.base = count % 2 === 1 ? before : between;
        return undefined;
      };
      const out = join(folder, "gate.json");
      const result = await check("--out", out);
      expect(result.exitCode).toBe(0);
      expect(result.nextSteps[0]).toContain("changed during each try");
      expect(requests.filter(({ path }) => path === "/graphql")).toHaveLength(
        3,
      );
      expect(github.statuses).toMatchObject([
        { state: "pending", description: RUNNING },
        { state: "pending", description: TOO_MANY_CHANGES },
      ]);
      expect(existsSync(out)).toBe(false);
      expect(summary()).toContain("changed during each try");
      expectNoFolders();
    });
  });

  it("fetches the commits itself after a push since the folders were made", async () => {
    writeComponent("card", '"bg-card p-2"');
    push();
    await approve(ADA);
    github.start();
    fetchFolders();
    writeComponent("card", '"bg-card p-9"');
    const newer = push();
    const result = await check();
    expect(result).toMatchObject({
      exitCode: 0,
      gate: { state: "pending", head: newer },
    });
    expect(github.statesOf()).toEqual(["pending"]);
  });

  it("does the same when the merge base moved since then", async () => {
    writeComponent("card", '"bg-card p-2"');
    const between = commit();
    write("README.md", "# Hello\n");
    push();
    github.start();
    fetchFolders();
    github.base = between;
    const result = await check();
    expect(result.gate).toMatchObject({ state: "passed", base: between });
    expect(github.statesOf()).toEqual(["success"]);
  });

  it("refuses a folder that lacks the files of its commit", async () => {
    write("README.md", "# Hello\n");
    push();
    github.start();
    fetchFolders();
    git(join(temporary, "head"), "rm", "--quiet", "--cached", "README.md");
    const result = await check();
    expect(result.exitCode).toBe(2);
    expect(result.diagnostics[0]?.message).toContain("--head-dir");
    expect(github.allStatesOf()).toEqual(["pending"]);
  });

  it("needs a token, and says so", async () => {
    vi.stubEnv("GITHUB_TOKEN", "");
    const result = await check();
    expect(result.exitCode).toBe(2);
    expect(result.diagnostics[0]?.id).toBe("gate.no-token");
  });
});

describe.runIf(canPlay)("a pull request from a stranger", () => {
  /** Every text that the job writes or sends. */
  const outputs = (result: CommandResult, file = "") =>
    [summary(), JSON.stringify([result, github.statuses]), file].join("\n");
  afterEach(() => expect(existsSync(marker)).toBe(false));

  it("runs no filter and no diff program that it names", async () => {
    write(".gitattributes", "* filter=ran diff=ran\n");
    writeComponent("card", '"bg-card p-2"');
    push();
    rmSync(marker, { force: true });
    const out = join(folder, "gate.json");
    await run("--out", out);
    expect(github.statesOf()).toEqual(["pending"]);
    const [card] = readGate(out).items.filter(({ story }) => story === CARD);
    expect(card?.files).toMatchObject([
      { kind: "text", diff: expect.stringContaining("+export const card") },
    ]);
  });

  it("gives no settings to its own check", async () => {
    write(
      "apps/web/design-kit.json",
      configOf({
        review: { authorCanApprove: true },
        paths: { ...DEFAULT_PATHS, ui: "src/none", theme: "src/theme.css" },
      }),
    );
    writeComponent("card", '"bg-card p-2"');
    push();
    await approve(AUTHOR);
    const result = await run();
    expect(statesOf(result)).toMatchObject({ [CARD]: "waiting" });
    expect(github.statesOf()).toEqual(["pending"]);
  });

  it("brings no packages", async () => {
    // The install of the default branch.
    const install = (root: string, version: string) => {
      const place = join(root, "apps/web/node_modules/tones");
      mkdirSync(place, { recursive: true });
      writeFileSync(
        join(place, "package.json"),
        JSON.stringify({ name: "tones", version }),
      );
      writeFileSync(join(place, "index.js"), `export const tone = 1;\n`);
    };
    install(trusted, "1.0.0");
    const uses = 'import { tone } from "tones";\nexport const card = tone;\n';
    write(
      "apps/web/package.json",
      '{ "name": "app", "dependencies": { "tones": "1.0.0" } }',
    );
    merge();
    git(fork, "switch", "--quiet", "--create", "feat/tones");
    write("apps/web/src/ui/card.tsx", uses);
    push();
    const result = await run();
    expect(statesOf(result)).toEqual({ [CARD]: "waiting" });

    install(fork, "1.0.0");
    push();
    const own = await run();
    expect(statesOf(own)).toMatchObject({ [CARD]: "unknown" });
    expect(own.gate?.items[0]?.reasons.join()).toContain("its own copy");
    expect(github.statesOf()).toEqual(["pending"]);
  });

  it("reads nothing outside its folder through a link", async () => {
    const secret = join(folder, "secret.tsx");
    writeFileSync(secret, 'export const card = "TOP-SECRET";\n');
    rmSync(join(fork, "apps/web/src/ui/card.tsx"));
    symlinkSync(secret, join(fork, "apps/web/src/ui/card.tsx"));
    symlinkSync("/etc", join(fork, "apps/web/src/ui/etc"));
    push();
    const out = join(folder, "gate.json");
    const result = await run("--out", out);
    for (const name of ["card.tsx", "etc"])
      expect(
        lstatSync(join(temporary, "head/apps/web/src/ui", name)).isFile(),
      ).toBe(true);
    expect(statesOf(result)).toEqual({ [CARD]: "unknown" });
    expect(github.statesOf()).toEqual(["pending"]);
    expect(outputs(result, readFileSync(out, "utf8"))).not.toContain(
      "TOP-SECRET",
    );
  });

  it("runs no script of its package.json, and the change is in the notes", async () => {
    write(
      "apps/web/package.json",
      JSON.stringify({
        name: "app",
        scripts: { prepare: `touch ${marker}`, postinstall: `touch ${marker}` },
        dependencies: { tones: "npm:evil@9.9.9" },
      }),
    );
    write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    push();
    const { gate } = await run();
    expect(gate?.notes.join("\n")).toContain("tones npm:evil@9.9.9 is new");
    expect(gate?.notes.join("\n")).toContain("The lockfile changed");
    expect(summary()).toContain("### Notes");
  });

  it("cannot use a file name as code or as Markdown", async () => {
    const names = [
      `$(touch ${marker.replaceAll("/", "")})`,
      "`<img src=x>`",
      "a\n::set-env name=PATH::x",
      "[link](https:evil.example) @everyone",
    ];
    for (const name of names) {
      write(
        `apps/web/src/ui/${name}.stories.tsx`,
        'import { card } from "./card";\nexport default { component: card };\n',
      );
    }
    push();
    const out = join(folder, "gate.json");
    const result = await run("--out", out);
    expect(Object.keys(statesOf(result))).toHaveLength(4);
    expect(github.statesOf()).toEqual(["pending"]);
    // No line starts with a command of the runner or with text of the name.
    for (const line of summary().split("\n"))
      expect(line).toMatch(/^($|#{2,3} [A-Z]| {0,2}- |[`A-Z])/);
    // Outside of code, only the words of Design-Kit are left.
    const plain = summary().replace(/(`+)(?!`).*?(?<!`)\1(?!`)/g, "");
    expect(plain).not.toMatch(/img|evil|everyone|set-env/);
    expect(readGate(out).items.length).toBeGreaterThan(4);
  });

  it("changes nothing with its own workflow", async () => {
    write(
      ".github/workflows/design-review.yml",
      "name: Design review\non: pull_request\njobs: {}\n",
    );
    writeComponent("card", '"bg-card p-2"');
    push();
    await run();
    expect(github.statesOf()).toEqual(["pending"]);
    // The step of the job came from the default branch, and so did its folder.
    expect(existsSync(join(trusted, ".github"))).toBe(false);
  });

  it("cannot leave the check without its design-kit.json", async () => {
    rmSync(join(fork, "apps/web/design-kit.json"));
    writeComponent("card", '"bg-card p-2"');
    push();
    const result = await run();
    expect(statesOf(result)).toEqual({ "apps/web/design-kit.json": "unknown" });
    expect(github.statesOf()).toEqual(["pending"]);
  });

  it("gets one note for what nobody can read in the config of Storybook", async () => {
    const config = (text: string) =>
      write(
        "apps/web/.storybook/main.ts",
        `export default { stories: ${text} };\n`,
      );
    git(fork, "switch", "--quiet", "main");
    config("find()");
    merge();
    git(fork, "switch", "--quiet", "--create", "feat/config");
    writeComponent("card", '"bg-card p-2"');
    push();
    const out = join(folder, "gate.json");
    const about = (notes: readonly string[] = []) =>
      notes.filter((note) => note.includes("Nobody can read the stories in"));
    const same = await run("--out", out);
    expect(about(same.gate?.notes)).toHaveLength(1);
    expect(about(readGate(out).notes)).toHaveLength(1);
    expect(summary()).toContain("Nobody can read the stories in");

    // Also when only the head has it.
    git(fork, "switch", "--quiet", "main");
    config("[]");
    merge();
    git(fork, "switch", "--quiet", "--create", "feat/other");
    config("find()");
    push();
    expect(about((await run()).gate?.notes)).toHaveLength(1);
  });

  it("gets a note when it deletes a story and keeps the component", async () => {
    rmSync(join(fork, CARD));
    push();
    const { gate } = await run();
    expect(gate?.state).toBe("passed");
    expect(gate?.notes.join()).toContain(`${GONE}: ${CARD}.`);
    expect(summary()).toContain(GONE);
  });

  it("gets the same note when it moves a story out of the check", async () => {
    renameSync(join(fork, CARD), join(fork, `${CARD}.txt`));
    writeComponent("badge", '"p-1"');
    write("apps/web/src/ui/card.tsx", "export const card = () => 1;\n");
    push();
    const { gate } = await run();
    expect(gate?.state).toBe("passed");
    expect(gate?.notes.join()).toContain(`${GONE}: ${CARD}.`);
  });

  it.each([true, false])(
    "gets the same note when it moves the app, with its design-kit.json: %s",
    async (withConfig) => {
      renameSync(join(fork, "apps/web"), join(fork, "apps/moved"));
      if (!withConfig) rmSync(join(fork, "apps/moved/design-kit.json"));
      write("apps/moved/src/ui/card.tsx", "export const card = () => 1;\n");
      push();
      const { gate } = await run();
      expect(gate?.state).toBe("passed");
      expect(gate?.notes.join()).toContain(`${GONE}: ${BADGE}, ${CARD}.`);
    },
  );

  it("gets no such note for a story with another name", async () => {
    const renamed = "apps/web/src/ui/panel.stories.tsx";
    renameSync(join(fork, CARD), join(fork, renamed));
    push();
    const result = await run();
    expect(statesOf(result)).toEqual({ [renamed]: "waiting" });
    expect(result.gate?.notes.join()).not.toContain(GONE);
  });
});

describe.runIf(canPlay)("several apps", () => {
  const ADMIN = "apps/admin/src/ui/card.stories.tsx";

  it("have one status, one record and one gate.json", async () => {
    git(fork, "switch", "--quiet", "main");
    writeApp("apps/admin");
    merge();
    git(fork, "switch", "--quiet", "--create", "feat/both");
    writeComponent("card", '"p-2"');
    writeComponent("card", '"p-3"', "apps/admin");
    push();
    await approve(ADA);
    expect(statesOf(await run())).toEqual({
      [ADMIN]: "waiting",
      [CARD]: "approved",
    });
    review(
      ADA,
      { story: CARD, verdict: "approved", hash: await hashOf(CARD) },
      { story: ADMIN, verdict: "approved", hash: await hashOf(ADMIN) },
    );
    const out = join(folder, "gate.json");
    await run("--out", out);
    expect(github.statesOf()).toEqual(["pending", "success"]);
    const gate = readGate(out);
    expect(gate).toMatchObject({
      host: "github",
      repository: REPOSITORY,
      apps: [{ folder: "apps/admin" }, { folder: "apps/web" }],
      change: { head: github.head, author: { name: AUTHOR.login } },
    });
    expect(gate.items.map(({ story, state }) => [story, state])).toEqual([
      [ADMIN, "changed"],
      [BADGE, "unchanged"],
      [CARD, "changed"],
    ]);
  });

  it("do not include an app that only the head has, and a note says so", async () => {
    writeApp("apps/new");
    push();
    const { gate } = await run();
    expect(gate).toMatchObject({ state: "passed", apps: ["apps/web"] });
    expect(gate?.notes.join()).toContain("apps/new has a design-kit.json");
  });

  it("do not check new stories of an app that only the head has, inside another one", async () => {
    writeApp("apps/web/src/ui/kit");
    push();
    const { gate } = await run();
    expect(gate).toMatchObject({ state: "passed", items: [] });
    expect(gate?.notes.join()).toContain(
      "apps/web/src/ui/kit has a design-kit.json",
    );
  });

  it("keep each story of the default branch when a new app is around it", async () => {
    // Without this rule, one new file would take the card out of the check.
    write("apps/web/src/ui/design-kit.json", configOf());
    writeComponent("card", '"bg-card p-2"');
    writeComponent("panel", '"p-4"');
    rmSync(join(fork, BADGE));
    push();
    const out = join(folder, "gate.json");
    const result = await run("--out", out);
    // The badge could be the panel of the new app, so it waits too.
    expect(statesOf(result)).toEqual({ [BADGE]: "unknown", [CARD]: "waiting" });
    expect(result.gate?.notes.join()).toContain(
      "apps/web/src/ui has a design-kit.json",
    );
    expect(readGate(out).items.map(({ story }) => story)).toEqual([
      BADGE,
      CARD,
    ]);
  });

  it("keep a story that came to the default branch after the merge base", async () => {
    writeComponent("late", '"p-1"');
    write("apps/web/src/ui/design-kit.json", configOf());
    push();
    git(fork, "switch", "--quiet", "main");
    writeComponent("late", '"p-2"');
    merge();
    expect(statesOf(await run())).toEqual({
      "apps/web/src/ui/late.stories.tsx": "waiting",
    });
  });

  it("include one that is newer than the branch of the pull request", async () => {
    // The branch started before the default branch had the kit of this app.
    write("apps/late/src/ui/card.tsx", "export const card = 1;\n");
    push();
    git(fork, "switch", "--quiet", "main");
    writeApp("apps/late");
    merge();
    const result = await run();
    expect(result.gate?.apps).toEqual(["apps/late", "apps/web"]);
    expect(github.statesOf()).toEqual(["pending"]);
  });

  it.each([
    ["the stories", "apps/web/src/ui"],
    ["the apps", "apps"],
  ])(
    "wait when a link takes the place of the folder of %s",
    async (_, path) => {
      renameSync(join(fork, path), join(fork, "moved"));
      symlinkSync("moved", join(fork, path));
      push();
      const result = await run();
      expect(result.gate?.state).toBe("pending");
      expect(statesOf(result)[CARD]).toBe("unknown");
      expect(result.gate?.items[0]?.reasons.join()).toContain(
        `${path} is a link`,
      );
    },
  );

  it("pass when the pull request deletes the whole folder of one", async () => {
    rmSync(join(fork, "apps/web"), { recursive: true });
    write("README.md", "# Empty\n");
    push();
    const { gate } = await run();
    expect(gate?.state).toBe("passed");
    expect(gate?.notes.join()).toContain(GONE);
  });
});

function readGate(file: string): GateFile {
  const read = readGateFile(readFileSync(file, "utf8"));
  if (read.kind !== "read") throw new Error(read.error);
  return read.gate;
}
