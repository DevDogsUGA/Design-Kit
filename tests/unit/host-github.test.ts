import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createGitHubClient,
  createGitHubGatekeeper,
  listGitHubBelow,
} from "../../src/host/github";
import { listGitHubOpenPulls } from "../../src/host/github-pulls";
import { HostError } from "../../src/host/types";
import {
  type FakeAnswer,
  type FakeRequest,
  expectProblem,
  failureOf,
  fakeFetch,
} from "./fake-host";
import github from "./fixtures/github.json";

const TOKEN = "secret-token-123";
const HEAD = github.pull.head.sha;
const place = { owner: "example-owner", repo: "review-test" };
const root = "/repos/example-owner/review-test";
const person = { id: "1001", name: "example-reviewer", isBot: false };

type Answer = (request: FakeRequest, count: number) => FakeAnswer;

function open(answer: Answer, token: string | null = TOKEN) {
  const { fetch, requests } = fakeFetch(answer);
  const client = createGitHubClient({
    ...place,
    ...{ number: 1, fetch },
    ...(token !== null && { token }),
  });
  return { client, requests };
}

function openGate(answer: Answer) {
  const { fetch, requests } = fakeFetch(answer);
  const gate = createGitHubGatekeeper({ ...place, fetch, token: TOKEN });
  return { gate, requests };
}

/** One page of comments from GraphQL. */
const pageOf = (nodes: unknown[], next: string | null = null) => ({
  data: {
    repository: {
      pullRequest: {
        comments: {
          pageInfo: { hasNextPage: next !== null, endCursor: next },
          nodes,
        },
      },
    },
  },
});
const [node] = github.graphComments.data.repository.pullRequest.comments.nodes;

describe("listGitHubOpenPulls", () => {
  const pull = (number: unknown, more = {}) => ({
    ...{ number, state: "open", head: { sha: HEAD, ref: "$(id)" } },
    ...more,
  });
  const list = async (answer: FakeAnswer) => {
    const { fetch, requests } = fakeFetch(() => answer);
    const pulls = await listGitHubOpenPulls({ ...place, fetch, token: TOKEN });
    return { pulls, paths: requests.map(({ path }) => path) };
  };

  it("takes the number and the commit of each open pull request", async () => {
    expect(await list({ body: [pull(12), pull(13)] })).toEqual({
      pulls: [
        { number: 12, head: HEAD },
        { number: 13, head: HEAD },
      ],
      paths: [`${root}/pulls?state=open&per_page=100&page=1`],
    });
  });

  it.each<[string, FakeAnswer]>([
    ["an error", { status: 500, body: {} }],
    ["no list", { body: {} }],
    ["a closed one", { body: [pull(12, { state: "closed" })] }],
    ["no commit", { body: [pull(12, { head: { sha: "main" } })] }],
    ["a wrong number", { body: [pull("../13")] }],
  ])("rejects %s", async (_, answer) => {
    await expect(list(answer)).rejects.toThrow(HostError);
  });
});

describe("getChange", () => {
  const answer: Answer = ({ path }) => ({
    body: path.includes("/compare/") ? github.compare : github.pull,
  });

  it("reads a pull request from a fork", async () => {
    const { client, requests } = open(answer);
    expect(await client.getChange()).toEqual({
      id: "1",
      url: "https://github.com/example-owner/review-test/pull/1",
      head: HEAD,
      base: {
        branch: "main",
        commit: "c0e425deba0499d4f81e39e64714ed0a05d62d52",
      },
      author: person,
      fromFork: true,
    });
    expect(requests.map(({ path }) => path)).toEqual([
      `${root}/pulls/1`,
      `${root}/compare/main...${HEAD}?per_page=1&page=2`,
    ]);
  });

  it("compares with the default branch, and not with the target", async () => {
    const pull = {
      ...github.pull,
      base: {
        ref: "feat/below",
        repo: { id: 5002, default_branch: "release/1.0" },
      },
    };
    const { client, requests } = open(({ path }) => ({
      body: path.includes("/compare/") ? github.compare : pull,
    }));
    const { base, fromFork } = await client.getChange();
    expect(base.branch).toBe("release/1.0");
    expect(fromFork).toBe(false);
    expect(requests[1]?.path).toContain("/compare/release%2F1.0...");
  });

  it("takes a deleted fork and a deleted account", async () => {
    const { client } = open(({ path }) => ({
      body: path.includes("/compare/")
        ? github.compare
        : {
            ...github.pull,
            user: { login: "ghost", id: 10137, type: "User" },
            head: { ...github.pull.head, repo: null },
          },
    }));
    const { fromFork, author } = await client.getChange();
    expect([fromFork, author]).toEqual([true, null]);
  });
});

describe("listComments", () => {
  it("takes the mark for an edit from GraphQL", async () => {
    const { client, requests } = open(() => ({ body: github.graphComments }));
    const comments = await client.listComments();
    expect(comments).toMatchObject([
      {
        id: "8113472608",
        url: "https://github.com/example-owner/review-test/pull/1#issuecomment-8113472608",
        author: person,
        body: "/test-approve",
        createdAt: "2026-12-27T06:05:41.000Z",
        isEdited: false,
      },
      { id: "8113505316", isEdited: true },
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("keeps the comment of a deleted account without an author", async () => {
    const authors = [
      null,
      { __typename: "Mannequin", login: "imported" },
      { __typename: "Bot", login: "dependabot", databaseId: 7 },
    ];
    const { client } = open(() => ({
      body: pageOf(authors.map((author) => ({ ...node, author }))),
    }));
    const comments = await client.listComments();
    expect(comments.map(({ author }) => author)).toEqual([
      null,
      null,
      { id: "7", name: "dependabot[bot]", isBot: true },
    ]);
  });

  it("fails as a whole when a later page fails", async () => {
    const { client, requests } = open((_, count) =>
      count === 1 ? { body: pageOf([node], "next") } : { status: 502 },
    );
    await expectProblem(client.listComments(), { kind: "network" });
    expect(requests[1]?.body).toMatchObject({ variables: { after: "next" } });
  });

  it("fails when a page repeats or a field is missing", async () => {
    const answers = [
      pageOf([node], "same"),
      pageOf([{ ...node, lastEditedAt: undefined }]),
      pageOf([{ ...node, author: undefined }]),
      pageOf([{ ...node, fullDatabaseId: null }]),
      pageOf([{ ...node, body: null }]),
      { data: { repository: { pullRequest: { comments: {} } } } },
      { data: null },
      "<html>",
    ];
    for (const body of answers)
      await expectProblem(open(() => ({ body })).client.listComments(), {
        kind: "invalid",
      });
  });

  it("reads the errors that GraphQL sends with status 200", async () => {
    const withType = (type: string) => ({
      body: {
        // Some comments next to an error are not all of them.
        ...github.graphComments,
        errors: [{ type, message: "No." }],
      },
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": "1798360166",
      },
    });
    await expectProblem(
      open(() => ({ body: github.graphNotFound })).client.listComments(),
      { kind: "not-found" },
    );
    await expectProblem(
      open(() => withType("FORBIDDEN")).client.listComments(),
      { kind: "forbidden" },
    );
    await expectProblem(
      open(() => withType("RATE_LIMITED")).client.listComments(),
      { kind: "rate-limited", retryAt: "2026-12-27T08:29:26.000Z" },
    );
    await expectProblem(open(() => withType("OTHER")).client.listComments(), {
      kind: "invalid",
    });
    await expectProblem(
      open(() => ({
        body: { data: { repository: null } },
      })).client.listComments(),
      { kind: "not-found" },
    );
  });
});

describe("listGitHubBelow", () => {
  const pull = (number: number, branch: string, target: string, more = {}) => ({
    ...{ number, state: "open" },
    user: { id: number, login: `author-${number}`, type: "User" },
    head: { ref: branch, repo: { id: 5002 } },
    base: { ref: target, repo: { id: 5002, default_branch: "main" } },
    ...more,
  });
  const list = async (pulls: ReturnType<typeof pull>[]) => {
    const { fetch, requests } = fakeFetch(({ path }) => {
      if (path === "/graphql") return { body: github.graphComments };
      const [start = "", query] = path.split("?");
      if (query === undefined)
        return {
          body: pulls.find(({ number }) => start.endsWith(`/${number}`)),
        };
      const head = new URLSearchParams(query).get("head");
      // GitHub ignores a filter that it cannot read, and forks can have the name.
      return {
        body: pulls.filter(({ head: { ref } }) => head?.endsWith(`:${ref}`)),
      };
    });
    const found = await listGitHubBelow({
      ...{ ...place, number: 1, fetch, token: TOKEN },
    });
    return { found, names: found.map(({ name }) => name), requests };
  };

  it("follows the targets down to the default branch", async () => {
    const { found, names, requests } = await list([
      pull(1, "three", "feat/two & more"),
      pull(2, "feat/two & more", "one"),
      pull(3, "one", "main"),
      pull(4, "main", "release"),
      pull(5, "other", "main"),
    ]);
    expect(names).toEqual(["pull request 2", "pull request 3"]);
    expect(found[0]).toMatchObject({
      author: { id: "2", name: "author-2" },
      comments: [{ id: "8113472608" }, { id: "8113505316", isEdited: true }],
    });
    expect(requests[1]?.path).toContain(
      `${root}/pulls?state=open&head=example-owner%3Afeat%2Ftwo%20%26%20more`,
    );
    expect(
      requests.flatMap(({ body, path }) =>
        path === "/graphql" ? [JSON.stringify(body)] : [],
      ),
    ).toEqual([
      expect.stringMatching(/"number":2\b/),
      expect.stringMatching(/"number":3\b/),
    ]);
  });

  it("asks for nothing more when the target is the default branch", async () => {
    const { found, requests } = await list([pull(1, "one", "main")]);
    expect(found).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it("takes no closed one, and none from a fork or without its fork", async () => {
    const { names } = await list([
      pull(1, "two", "one"),
      pull(2, "one", "main", { state: "closed" }),
      pull(3, "one", "main", { head: { ref: "one", repo: { id: 9 } } }),
      pull(4, "one", "main", { head: { ref: "one", repo: null } }),
      pull(5, "one", "main"),
    ]);
    expect(names).toEqual(["pull request 5"]);
  });

  it("ends when the targets go in a circle", async () => {
    const { names } = await list([pull(1, "a", "b"), pull(2, "b", "a")]);
    expect(names).toEqual(["pull request 2"]);
  });

  it("takes 20, and none of a longer stack", async () => {
    const stack = (size: number) =>
      Array.from({ length: size }, (_, i) =>
        pull(i + 1, `b${i}`, i === size - 1 ? "main" : `b${i + 1}`),
      );
    expect((await list(stack(21))).names).toHaveLength(20);
    expect((await list(stack(22))).names).toEqual([]);
  });

  it("fails when GitHub does not answer or a field is missing", async () => {
    for (const body of [undefined, { message: "No" }, [{ number: 2 }]]) {
      const { fetch } = fakeFetch(({ path }) =>
        path.includes("?")
          ? { status: body ? 200 : 502, body }
          : { body: pull(1, "two", "one") },
      );
      await failureOf(
        listGitHubBelow({ ...place, number: 1, fetch, token: TOKEN }),
      );
    }
  });
});

describe("Without a token", () => {
  const [comment] = github.restComments;
  const listOf = (length: number) =>
    Array.from({ length }, (_, index) => ({ ...comment, id: index + 1 }));
  const rangeOf = (path: string): [number, number] => {
    const page = Number(new URLSearchParams(path.split("?")[1]).get("page"));
    return [(page - 1) * 100, page * 100];
  };

  it("only reads, and takes a later change as an edit", async () => {
    const { client, requests } = open(
      () => ({ body: github.restComments }),
      null,
    );
    expect(Object.keys(client).sort()).toEqual([
      "getChange",
      "host",
      "listComments",
      "maxCommentLength",
    ]);
    const comments = await client.listComments();
    expect(comments.map(({ id, isEdited }) => [id, isEdited])).toEqual([
      ["8113472608", false],
      ["8113505316", true],
    ]);
    expect(requests.map(({ path }) => path)).toEqual([
      `${root}/issues/1/comments?per_page=100&page=1`,
    ]);
    expect(requests[0]?.headers.has("authorization")).toBe(false);
  });

  it("reads every page", async () => {
    const stored = listOf(201);
    const { client } = open(
      ({ path }) => ({ body: stored.slice(...rangeOf(path)) }),
      null,
    );
    expect(await client.listComments()).toHaveLength(201);
  });

  it("misses no comment when someone deletes another one", async () => {
    const stored = listOf(101);
    const { client } = open(({ path }, count) => {
      // Comment 101 moves to the first page after that page was read.
      if (count === 2) stored.shift();
      return { body: stored.slice(...rangeOf(path)) };
    }, null);
    const comments = await client.listComments();
    expect(comments).toHaveLength(100);
    expect(comments.at(-1)?.id).toBe("101");
  });

  it("fails when the list never stays the same", async () => {
    const stored = listOf(150);
    const { client } = open(({ path }) => {
      stored.shift();
      return { body: stored.slice(...rangeOf(path)) };
    }, null);
    await expectProblem(client.listComments(), { kind: "invalid" });
  });

  it("says when the limit of the address is used up", async () => {
    const { client } = open(
      () => ({ status: 403, body: github.limitWithoutToken }),
      null,
    );
    await expectProblem(client.getChange(), { kind: "rate-limited" });
  });
});

describe("Comments on a file", () => {
  it("names the line and the side, or the whole file", async () => {
    const { client, requests } = open(() => ({
      status: 201,
      body: github.inlineComment,
    }));
    const at = { path: "src/button.ts", head: HEAD };
    const comment = await client.inline?.add(at, "A file.");
    await client.inline?.add({ ...at, line: 3 }, "A line.");
    await client.inline?.add({ ...at, line: 4, side: "old" }, "An old line.");
    // The real answer has a later `updated_at`, and nobody changed the text.
    expect(comment).toMatchObject({
      ...{ id: "5064815980", thread: "5064815980" },
      isEdited: false,
    });
    const shared = { commit_id: HEAD, path: "src/button.ts" };
    expect(requests.map(({ body }) => body)).toEqual([
      { ...shared, body: "A file.", subject_type: "file" },
      { ...shared, body: "A line.", line: 3, side: "RIGHT" },
      { ...shared, body: "An old line.", line: 4, side: "LEFT" },
    ]);
  });

  it("knows the error of a pending review", async () => {
    const { client } = open(() => ({
      status: 422,
      body: github.pendingReview,
    }));
    const at = { path: "src/button.ts", head: HEAD };
    await expectProblem(
      client.inline?.add(at, "A file.") ?? Promise.resolve(),
      { kind: "invalid", reason: "pending-review" },
    );
  });

  it("replies to a thread and resolves it", async () => {
    const { client, requests } = open(({ body }) => ({
      body: JSON.stringify(body).includes("reviewThreads")
        ? github.graphThreads
        : { data: {} },
    }));
    await client.threads?.reply("5064815980", "Done.");
    await client.threads?.resolve("5064815980", true);
    await client.threads?.resolve("5064815980", false);
    expect(requests[0]).toMatchObject({
      path: `${root}/pulls/1/comments/5064815980/replies`,
      body: { body: "Done." },
    });
    const sent = requests.map(({ body }) => JSON.stringify(body));
    expect(sent[2]).toContain("resolveReviewThread");
    expect(sent[2]).toContain("PRRT_kwDOWjST087JQPqh");
    expect(sent[4]).toContain("unresolveReviewThread");
    await expectProblem(
      client.threads?.resolve("7", true) ?? Promise.resolve(),
      {
        kind: "not-found",
      },
    );
  });
});

describe("codeReview", () => {
  it("submits each verdict for one commit", async () => {
    const { client, requests } = open(() => ({ body: { id: 1 } }));
    await client.codeReview?.submit("approve", "", HEAD);
    await client.codeReview?.submit("request-changes", "Wider.", HEAD);
    await client.codeReview?.submit("comment", "Hm.", HEAD);
    expect(requests.map(({ body }) => body)).toEqual([
      { event: "APPROVE", commit_id: HEAD },
      { event: "REQUEST_CHANGES", commit_id: HEAD, body: "Wider." },
      { event: "COMMENT", commit_id: HEAD, body: "Hm." },
    ]);
  });
});

describe("getRole", () => {
  const withPermission = (permission: string) =>
    openGate(() => ({ body: { ...github.permission, permission } })).gate;

  it("maps each permission", async () => {
    const roles = {
      admin: "admin",
      maintain: "write",
      write: "write",
      triage: "read",
      read: "read",
      none: "none",
    };
    for (const [permission, role] of Object.entries(roles))
      expect(await withPermission(permission).getRole(person)).toBe(role);
    await expectProblem(withPermission("owner").getRole(person), {
      kind: "invalid",
    });
  });

  it("refuses another account with the same name", async () => {
    const { gate } = openGate(() => ({ body: github.permission }));
    await expectProblem(gate.getRole({ ...person, id: "1002" }), {
      kind: "not-found",
    });
  });

  it("fails for an unknown account, and gives it no role", async () => {
    const { gate } = openGate(() => ({
      status: 404,
      body: github.unknownUser,
    }));
    await expectProblem(gate.getRole(person), { kind: "not-found" });
  });

  it("asks for a name as one part of the path", async () => {
    const { gate, requests } = openGate(() => ({ body: github.permission }));
    await gate.getRole({ ...person, name: "a/../b?c" });
    expect(requests[0]?.path).toBe(
      `${root}/collaborators/a%2F..%2Fb%3Fc/permission`,
    );
  });
});

describe("setGate", () => {
  it("cuts the text at 140 characters", async () => {
    const { gate, requests } = openGate(() => ({ status: 201, body: {} }));
    const text = `Two\nlines ${"x".repeat(128)}🎨 and more`;
    const url = "https://example.com/pr/1/";
    await gate.setGate(HEAD, {
      name: "Design review",
      state: "failed",
      text,
      url,
    });
    expect(requests[0]).toMatchObject({
      method: "POST",
      path: `${root}/statuses/${HEAD}`,
      body: {
        context: "Design review",
        state: "failure",
        description: `Two lines ${"x".repeat(128)}…`,
        target_url: url,
      },
    });
  });

  it("needs a full hash", async () => {
    const { gate, requests } = openGate(() => ({ status: 201, body: {} }));
    for (const head of [null, "main", HEAD.slice(0, 7), `${HEAD}/../x`])
      await expectProblem(
        gate.setGate(head, { name: "x", state: "passed", text: "x" }),
        { kind: "invalid" },
      );
    expect(requests).toEqual([]);
  });
});

describe("readGate", () => {
  const pageWith = (...entries: [string, string][]) => ({
    body: { statuses: entries.map(([context, state]) => ({ context, state })) },
  });

  it.each([
    ["success", "passed"],
    ["pending", "pending"],
    ["failure", "failed"],
    ["error", "failed"],
  ])("reads the state %s", async (state, expected) => {
    const { gate, requests } = openGate(() =>
      pageWith(["CI", "error"], ["Design review", state]),
    );
    expect(await gate.readGate?.(HEAD, "Design review")).toBe(expected);
    expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `GET ${root}/commits/${HEAD}/status?per_page=100&page=1`,
    ]);
  });

  it("looks on every page, and takes only the same name", async () => {
    const others = Array.from({ length: 100 }, (_, at): [string, string] => [
      `design review ${at}`,
      "success",
    ]);
    const { gate, requests } = openGate((_, count) =>
      count === 1
        ? pageWith(...others)
        : pageWith(["Design review", "success"]),
    );
    expect(await gate.readGate?.(HEAD, "Design review")).toBe("passed");
    expect(requests).toHaveLength(2);
    const { gate: other } = openGate(() =>
      pageWith(["Design reviews", "success"]),
    );
    expect(await other.readGate?.(HEAD, "Design review")).toBeNull();
  });

  it("takes no answer that it does not know", async () => {
    for (const body of [{}, { statuses: [null] }]) {
      const { gate } = openGate(() => ({ body }));
      await expect(gate.readGate?.(HEAD, "x")).rejects.toThrow();
    }
    const { gate } = openGate(() => pageWith(["x", "passed"]));
    await expect(gate.readGate?.(HEAD, "x")).rejects.toThrow("known state");
    await expect(gate.readGate?.("main", "x")).rejects.toThrow();
  });
});

describe("Errors", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime("2026-12-27T08:00:00Z");
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    [401, {}, { kind: "unauthorized" }],
    [403, {}, { kind: "forbidden" }],
    [404, {}, { kind: "not-found" }],
    [410, {}, { kind: "not-found" }],
    [422, {}, { kind: "invalid", reason: "other" }],
    [500, {}, { kind: "network" }],
    [
      403,
      { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1798360166" },
      { kind: "rate-limited", retryAt: "2026-12-27T08:29:26.000Z" },
    ],
    [
      // The reset of another limit does not count.
      403,
      {
        "retry-after": "90",
        "x-ratelimit-remaining": "4000",
        "x-ratelimit-reset": "1798360166",
      },
      { kind: "rate-limited", retryAt: "2026-12-27T08:01:30.000Z" },
    ],
    [429, {}, { kind: "rate-limited", retryAt: "2026-12-27T08:01:00.000Z" }],
  ])("reads status %i with %o", async (status, headers, problem) => {
    const { client } = open(() => ({
      status,
      body: { message: "No." },
      headers: Object.fromEntries(Object.entries(headers)),
    }));
    const error = await failureOf(client.getChange());
    expect(error.problem).toEqual(problem);
    expect(error.status).toBe(status);
    expect(error.message).toContain("No.");
  });

  it("says that the network failed", async () => {
    const client = createGitHubClient({
      ...{ ...place, number: 1 },
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    });
    await expectProblem(client.getChange(), { kind: "network" });
  });

  it("never has the token in it", async () => {
    const texts = (error: Error) => [
      error.message,
      error.stack,
      JSON.stringify(error),
      String(error.cause),
    ];
    // Even a host that repeats the token, also at the place of the cut.
    for (const padding of ["", "x".repeat(292)]) {
      const { client } = open(() => ({
        status: 401,
        body: { message: `${padding}${TOKEN} is wrong` },
      }));
      for (const text of texts(await failureOf(client.listComments())))
        expect(text ?? "").not.toMatch(/secret/);
    }
    // GraphQL reports an error with status 200.
    const { client } = open(() => ({
      body: {
        errors: [
          { type: "FORBIDDEN", message: `${"x".repeat(292)}${TOKEN} is wrong` },
        ],
      },
    }));
    for (const text of texts(await failureOf(client.listComments())))
      expect(text ?? "").not.toMatch(/secret/);
    const failing = createGitHubClient({
      ...{ ...place, number: 1, token: TOKEN },
      fetch: () => Promise.reject(new TypeError(`Bearer ${TOKEN} is wrong`)),
    });
    for (const text of texts(await failureOf(failing.listComments())))
      expect(text ?? "").not.toMatch(/secret/);
  });

  it("refuses a token that no header can hold", () => {
    for (const token of ["", "secret\n", "secret token"]) {
      const start = () => open(() => ({}), token);
      expect(start).toThrow("The token for GitHub");
      expect(start).not.toThrow(/secret/);
    }
  });

  it("refuses a repository or a number that changes the path", () => {
    const { fetch } = fakeFetch(() => ({}));
    const start = (options: object) => () =>
      createGitHubClient({ ...place, number: 1, fetch, ...options });
    for (const options of [
      { owner: ".." },
      { repo: "a/b" },
      { repo: "" },
      { number: 0 },
      { number: 1.5 },
    ])
      expect(start(options)).toThrow();
  });
});
