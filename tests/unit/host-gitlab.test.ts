/** Nobody has tested a write on a real GitLab. These answers are samples. */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createGitLabClient,
  createGitLabGatekeeper,
} from "../../src/host/gitlab";
import {
  expectProblem,
  failureOf,
  type FakeAnswer,
  type FakeRequest,
  fakeFetch,
} from "./fake-host";
import gitlab from "./fixtures/gitlab.json";

const TOKEN = "secret-token-123";
const HEAD = gitlab.mergeRequest.answer.sha;
const root = "gitlab.com/api/v4/projects/example%2Fapp";
const person = { id: "1", name: "raymond_smith", isBot: false };

type Answer = (request: FakeRequest, count: number) => FakeAnswer;

function open(answer: Answer, options: { token?: string; url?: string } = {}) {
  const { fetch, requests } = fakeFetch(answer);
  const client = createGitLabClient({
    ...{ project: "example/app", number: 133, fetch, token: TOKEN },
    ...options,
  });
  return { client, requests };
}

function openGate(answer: Answer) {
  const { fetch, requests } = fakeFetch(answer);
  const gate = createGitLabGatekeeper({
    ...{ project: "example/app", fetch, token: TOKEN, pipelineId: 12 },
  });
  return { gate, requests };
}

const answerWith =
  (change: object): Answer =>
  ({ path }) => {
    if (path.includes("/merge_base")) return { body: gitlab.mergeBase.answer };
    if (path.includes("/merge_requests/"))
      return { body: { ...gitlab.mergeRequest.answer, ...change } };
    return { body: gitlab.project.answer };
  };

afterEach(() => vi.useRealTimers());

describe("getChange", () => {
  it("reads a merge request", async () => {
    const { client, requests } = open(answerWith({}));
    expect(await client.getChange()).toEqual({
      id: "133",
      url: "https://gitlab.com/example/app/-/merge_requests/133",
      head: HEAD,
      base: {
        branch: "main",
        commit: "1a0b36b3cdad1d2ee32457c102a8c0b7056fa863",
      },
      author: { id: "4155490", name: "example.author", isBot: false },
      fromFork: false,
    });
    expect(requests.map(({ path }) => path).sort()).toEqual([
      root,
      `${root}/merge_requests/133`,
      `${root}/repository/merge_base?refs[]=main&refs[]=${HEAD}`,
    ]);
  });

  it("knows a fork, also a deleted one", async () => {
    for (const source_project_id of [7, null]) {
      const { client } = open(answerWith({ source_project_id }));
      expect((await client.getChange()).fromFork).toBe(true);
    }
  });

  it("works with another GitLab", async () => {
    const { client, requests } = open(answerWith({}), {
      url: "https://git.example.com/gitlab/",
    });
    await client.getChange();
    expect(requests[0]?.path).toBe(
      "git.example.com/gitlab/api/v4/projects/example%2Fapp/merge_requests/133",
    );
  });

  it("fails while GitLab has no head commit", async () => {
    const { client } = open(answerWith({ sha: null }));
    await expectProblem(client.getChange(), { kind: "invalid" });
  });
});

describe("listComments", () => {
  const note = gitlab.graphNote.answer;
  const pageOf = (nodes: unknown[], next: string | null = null) => ({
    data: {
      project: {
        mergeRequest: {
          notes: {
            pageInfo: { hasNextPage: next !== null, endCursor: next },
            nodes,
          },
        },
      },
    },
  });
  const openList = (...nodes: unknown[]) =>
    open(() => ({ body: pageOf(nodes) }));

  it("leaves out system notes and notes on the diff or a commit", async () => {
    const commitUrl = `https://gitlab.com/example/app/-/commit/${HEAD}`;
    const { client, requests } = openList(
      note,
      {
        ...note,
        id: "gid://gitlab/DiscussionNote/305",
        url: `${commitUrl}#note_305`,
      },
      { ...note, id: "gid://gitlab/Note/302", system: true },
      { ...note, id: "gid://gitlab/DiffNote/303", position: {} },
      { ...note, id: "gid://gitlab/LegacyDiffNote/304" },
    );
    expect(await client.listComments()).toEqual([
      {
        id: "301",
        url: "https://gitlab.com/example/app/-/merge_requests/133#note_301",
        author: { id: "1", name: "pipin", isBot: false },
        body: "Comment for MR",
        createdAt: "2013-10-02T08:57:14.000Z",
        isEdited: false,
      },
    ]);
    expect(requests).toMatchObject([
      {
        path: "gitlab.com/api/graphql",
        body: { variables: { project: "example/app", iid: "133" } },
      },
    ]);
  });

  it("keeps a comment that became a thread, and the replies to it", async () => {
    const { client } = openList(
      { ...note, id: "gid://gitlab/DiscussionNote/301" },
      { ...note, id: "gid://gitlab/DiscussionNote/302" },
    );
    const comments = await client.listComments();
    expect(comments.map(({ id }) => id)).toEqual(["301", "302"]);
  });

  it("asks who edited a comment, because other changes move its time", async () => {
    const lastEditedAt = "2013-10-02T09:00:00Z";
    const { client } = openList(
      { ...note, lastEditedAt },
      { ...note, lastEditedAt, lastEditedBy: { id: "gid://gitlab/User/2" } },
    );
    const comments = await client.listComments();
    expect(comments.map(({ isEdited }) => isEdited)).toEqual([false, true]);
  });

  it("counts only an account of a person as a person", async () => {
    const types = ["HUMAN", "SERVICE_ACCOUNT", "SERVICE_USER", "PROJECT_BOT"];
    const { client } = openList(
      ...types.map((type) => ({ ...note, author: { ...note.author, type } })),
      { ...note, author: { ...note.author, type: "GHOST" } },
      { ...note, author: null },
    );
    const comments = await client.listComments();
    expect(comments.map(({ author }) => author?.isBot)).toEqual([
      false,
      true,
      true,
      true,
      undefined,
      undefined,
    ]);
  });

  it("reads every page, and fails when one is damaged", async () => {
    const { client, requests } = open((_, count) => ({
      body: count === 1 ? pageOf([note], "next") : pageOf([note]),
    }));
    expect(await client.listComments()).toHaveLength(2);
    expect(requests[1]?.body).toMatchObject({ variables: { after: "next" } });

    const damaged = [
      pageOf([note], "same"),
      pageOf([{ ...note, lastEditedBy: undefined }]),
      pageOf([{ ...note, position: undefined }]),
      pageOf([{ ...note, system: undefined }]),
      pageOf([{ ...note, author: { ...note.author, type: undefined } }]),
      pageOf([{ ...note, id: "301" }]),
      { data: null },
      { ...pageOf([note]), errors: [{ message: `No ${TOKEN}.` }] },
    ];
    for (const body of damaged) {
      const { message, problem } = await failureOf(
        open(() => ({ body })).client.listComments(),
      );
      expect(problem.kind).toBe("invalid");
      expect(message).not.toContain(TOKEN);
    }
    await expectProblem(
      open(() => ({
        body: { data: { project: null } },
      })).client.listComments(),
      { kind: "not-found" },
    );
  });

  it("asks for the path of a project that has only a number", async () => {
    const { fetch, requests } = fakeFetch(({ path }) => ({
      body: path.endsWith("/graphql") ? pageOf([]) : gitlab.project.answer,
    }));
    const client = createGitLabClient({ project: "7", number: 1, fetch });
    await client.listComments();
    expect(requests.map(({ path }) => path)).toEqual([
      "gitlab.com/api/v4/projects/7",
      "gitlab.com/api/graphql",
    ]);
    expect(requests[1]?.body).toMatchObject({
      variables: { project: "example/app" },
    });
  });

  it("only reads without a token", () => {
    const { fetch } = fakeFetch(() => ({}));
    const client = createGitLabClient({ project: "7", number: 1, fetch });
    expect(client.addComment).toBe(undefined);
    expect(client.inline).toBe(undefined);
    expect(client.threads).toBe(undefined);
    expect(client.codeReview).toBe(undefined);
  });
});

describe("Comments on a file", () => {
  const answer: Answer = ({ method }) =>
    method === "POST"
      ? { status: 201, body: gitlab.discussion.answer }
      : { body: gitlab.mergeRequest.answer };

  it("sends the three commits of the diff", async () => {
    const { client, requests } = open(answer);
    const at = { path: "src/button.ts", head: HEAD };
    const comment = await client.inline?.add(at, "A file.");
    await client.inline?.add({ ...at, line: 3 }, "A line.");
    await client.inline?.add({ ...at, line: 4, side: "old" }, "An old line.");
    expect(comment).toMatchObject({
      id: "1126",
      thread: "6a9c1750b37d513a43987b574953fceb50b03ce7",
    });
    const shared = {
      ...gitlab.mergeRequest.answer.diff_refs,
      old_path: "src/button.ts",
      new_path: "src/button.ts",
    };
    const sent = requests.filter(({ method }) => method === "POST");
    expect(sent.map(({ body }) => body)).toEqual([
      { body: "A file.", position: { ...shared, position_type: "file" } },
      {
        body: "A line.",
        position: { ...shared, position_type: "text", new_line: 3 },
      },
      {
        body: "An old line.",
        position: { ...shared, position_type: "text", old_line: 4 },
      },
    ]);
  });

  it("refuses an older commit, and a diff that is not ready", async () => {
    const at = { path: "src/button.ts", head: "0".repeat(40) };
    await expectProblem(
      open(answer).client.inline?.add(at, "x") ?? Promise.resolve(),
      { kind: "invalid", reason: "outdated" },
    );
    await expectProblem(
      open(answerWith({ diff_refs: null })).client.inline?.add(at, "x") ??
        Promise.resolve(),
      { kind: "invalid", reason: "other" },
    );
  });

  it("replies to a thread and resolves it", async () => {
    const { client, requests } = open(() => ({ body: {} }));
    await client.threads?.reply("6a9c", "Done.");
    await client.threads?.resolve("6a9c", true);
    expect(requests).toMatchObject([
      {
        method: "POST",
        path: `${root}/merge_requests/133/discussions/6a9c/notes`,
        body: { body: "Done." },
      },
      {
        method: "PUT",
        path: `${root}/merge_requests/133/discussions/6a9c`,
        body: { resolved: true },
      },
    ]);
  });
});

describe("codeReview", () => {
  it("approves one commit, and then adds the text", async () => {
    const { client, requests } = open(() => ({ body: gitlab.note.answer }));
    await client.codeReview?.submit("approve", "Good.", HEAD);
    expect(requests).toMatchObject([
      { path: `${root}/merge_requests/133/approve`, body: { sha: HEAD } },
      { path: `${root}/merge_requests/133/notes`, body: { body: "Good." } },
    ]);
    await expectProblem(
      client.codeReview?.submit("comment", "Hm.", HEAD) ?? Promise.resolve(),
      { kind: "invalid" },
    );
  });

  it("says that a newer commit exists", async () => {
    const { client, requests } = open(() => ({ status: 409 }));
    await expectProblem(
      client.codeReview?.submit("approve", "Good.", HEAD) ?? Promise.resolve(),
      { kind: "invalid", reason: "outdated" },
    );
    expect(requests).toHaveLength(1);
  });
});

describe("getRole", () => {
  it("maps each access level", async () => {
    const roles = new Map([
      [0, "none"],
      [5, "none"],
      [10, "read"],
      [20, "read"],
      [25, "read"],
      [30, "write"],
      [40, "admin"],
      [50, "admin"],
    ]);
    for (const [access_level, role] of roles) {
      const { gate, requests } = openGate(() => ({
        body: { ...gitlab.member.answer, access_level },
      }));
      expect(await gate.getRole(person)).toBe(role);
      expect(requests[0]?.path).toBe(`${root}/members/all/1`);
    }
  });

  it("gives a blocked member no role", async () => {
    const { gate } = openGate(() => ({
      body: { ...gitlab.member.answer, state: "blocked" },
    }));
    expect(await gate.getRole(person)).toBe("none");
  });

  it("tells a person who is no member from a hidden project", async () => {
    const missing: FakeAnswer = {
      status: 404,
      body: { message: "404 Not found" },
    };
    const { gate } = openGate(({ path }) =>
      path.includes("/members/") ? missing : { body: gitlab.project.answer },
    );
    expect(await gate.getRole(person)).toBe("none");
    await expectProblem(openGate(() => missing).gate.getRole(person), {
      kind: "not-found",
    });
    await expectProblem(
      openGate(() => ({ status: 403 })).gate.getRole(person),
      { kind: "forbidden" },
    );
  });
});

describe("setGate", () => {
  const gate = {
    name: "Design review",
    state: "pending",
    text: "x".repeat(300),
  } as const;

  it("cuts the text at 255 characters", async () => {
    const opened = openGate(() => ({ status: 201, body: {} }));
    await opened.gate.setGate(HEAD, gate);
    expect(opened.requests).toMatchObject([
      {
        path: `${root}/statuses/${HEAD}`,
        body: {
          name: "Design review",
          state: "pending",
          description: `${"x".repeat(254)}…`,
          pipeline_id: 12,
        },
      },
    ]);
  });

  it("tries again while another update runs, but not forever", async () => {
    vi.useFakeTimers();
    const once = openGate((_, count) =>
      count === 1 ? { status: 409 } : { status: 201, body: {} },
    );
    const [first] = await Promise.all([
      once.gate.setGate(HEAD, gate).then(() => "done"),
      vi.runAllTimersAsync(),
    ]);
    expect(first).toBe("done");
    const always = openGate(() => ({ status: 409 }));
    await Promise.all([
      expectProblem(always.gate.setGate(HEAD, gate), { kind: "invalid" }),
      vi.runAllTimersAsync(),
    ]);
    expect(always.requests).toHaveLength(3);
  });

  it("accepts a state that the same pipeline has already", async () => {
    const message =
      'Cannot transition status via :enqueue from :pending (Reason(s): Status cannot transition via "enqueue")';
    const withState = (status: string) =>
      openGate(({ method }) =>
        method === "POST"
          ? { status: 400, body: { message } }
          : { body: [{ name: "Design review", status }] },
      );
    const opened = withState("pending");
    await opened.gate.setGate(HEAD, gate);
    expect(opened.requests[1]?.path).toContain("pipeline_id=12");
    await expectProblem(withState("success").gate.setGate(HEAD, gate), {
      kind: "invalid",
    });
  });

  it("refuses to start without a pipeline", () => {
    const { fetch } = fakeFetch(() => ({}));
    for (const pipelineId of [0, Number.NaN, Number(undefined)])
      expect(() =>
        createGitLabGatekeeper({
          ...{ project: "example/app", fetch, token: TOKEN, pipelineId },
        }),
      ).toThrow();
  });
});

describe("The options", () => {
  it("refuses an address or a project that changes the path", () => {
    const { fetch } = fakeFetch(() => ({}));
    const start = (options: object) => () =>
      createGitLabClient({ project: "a/b", number: 1, fetch, ...options });
    for (const options of [
      { url: "gitlab.com" },
      { url: "http://git.example.com", token: TOKEN },
      { url: "https://gitlab.com?x=1" },
      { project: "app" },
      { project: "a/../b?c" },
      { number: 0 },
    ])
      expect(start(options)).toThrow();
    expect(start({ project: "group/sub.group/app" })).not.toThrow();
  });
});
