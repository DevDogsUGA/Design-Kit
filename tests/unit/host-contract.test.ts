/** What every Git host has to do in the same way. */
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createGitHubClient,
  createGitHubGatekeeper,
} from "../../src/host/github";
import {
  createGitLabClient,
  createGitLabGatekeeper,
} from "../../src/host/gitlab";
import { createLocalClient, createLocalGatekeeper } from "../../src/host/local";
import type {
  Gate,
  Gatekeeper,
  Person,
  ReviewClient,
} from "../../src/host/types";
import { type FakeAnswer, failureOf, fakeFetch } from "./fake-host";
import github from "./fixtures/github.json";
import gitlab from "./fixtures/gitlab.json";

const TOKEN = "secret-token-123";
const COMMIT = /^[0-9a-f]{40}$/;
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

interface World {
  client: ReviewClient;
  gatekeeper: Gatekeeper;
  /** Someone who may write. */
  person: Person;
  /** Every later answer is damaged. */
  damage: () => void;
  /** The last state that the host has, in words of the interface. */
  gate: () => Gate["state"] | null;
}

interface Stored {
  id: number;
  body: string;
  at: string;
}

/** Second `n` of the fake clock of a host. */
const timeAt = (n: number) =>
  new Date(Date.UTC(2026, 11, 27) + n * 1000)
    .toISOString()
    .replace(".000Z", "Z");

const stateIn = (
  names: Record<Gate["state"], string>,
  value: unknown,
): Gate["state"] | null => {
  const known = ["pending", "passed", "failed"] as const;
  return known.find((state) => names[state] === value) ?? null;
};

const read = (body: unknown, key: string): unknown =>
  typeof body === "object" && body !== null
    ? Object.entries(body).find(([name]) => name === key)?.[1]
    : undefined;

function openGitHub(): World {
  const stored: Stored[] = [];
  let isDamaged = false;
  let last: unknown = null;
  const urlOf = (id: number) => `${github.pull.html_url}#issuecomment-${id}`;
  const answer = (path: string, method: string, body: unknown): FakeAnswer => {
    if (isDamaged) return { body: { data: { repository: {} } } };
    if (path === "/graphql") {
      const variables = read(body, "variables");
      const start = Number(read(variables, "after") ?? 0);
      const page = stored.slice(start, start + 100);
      const comments = {
        pageInfo: {
          hasNextPage: start + 100 < stored.length,
          endCursor: String(start + 100),
        },
        nodes: page.map(({ id, body: text, at }) => ({
          fullDatabaseId: String(id),
          url: urlOf(id),
          body: text,
          createdAt: at,
          lastEditedAt: null,
          author: {
            __typename: "User",
            login: "example-reviewer",
            databaseId: 1001,
          },
        })),
      };
      return { body: { data: { repository: { pullRequest: { comments } } } } };
    }
    if (method === "POST" && path.endsWith("/issues/1/comments")) {
      const id = 8113472608 + stored.length;
      const at = timeAt(stored.length);
      stored.push({ id, body: String(read(body, "body")), at });
      return {
        status: 201,
        body: {
          id,
          html_url: urlOf(id),
          body: read(body, "body"),
          created_at: at,
          updated_at: at,
          user: github.pull.user,
        },
      };
    }
    if (path.includes("/statuses/")) {
      last = read(body, "state");
      return { status: 201, body: { id: 1 } };
    }
    if (path.includes("/compare/")) return { body: github.compare };
    if (path.includes("/collaborators/")) return { body: github.permission };
    return { body: github.pull };
  };
  const { fetch } = fakeFetch(({ path, method, body }) =>
    answer(path, method, body),
  );
  const options = { owner: "example-owner", repo: "review-test", fetch };
  return {
    client: createGitHubClient({ ...options, number: 1, token: TOKEN }),
    gatekeeper: createGitHubGatekeeper({ ...options, token: TOKEN }),
    person: { id: "1001", name: "example-reviewer", isBot: false },
    damage: () => (isDamaged = true),
    gate: () =>
      stateIn(
        { pending: "pending", passed: "success", failed: "failure" },
        last,
      ),
  };
}

function openGitLab(): World {
  const stored: Stored[] = [];
  let isDamaged = false;
  let last: unknown = null;
  const noteOf = ({ id, body, at }: Stored) => ({
    ...gitlab.note.answer,
    id,
    body,
    created_at: at,
    updated_at: at,
  });
  const answer = (path: string, body: unknown): FakeAnswer => {
    if (isDamaged) return { body: { message: "ok" } };
    if (path.endsWith("/graphql")) {
      const start = Number(read(read(body, "variables"), "after") ?? 0);
      const notes = {
        pageInfo: {
          hasNextPage: start + 100 < stored.length,
          endCursor: String(start + 100),
        },
        nodes: stored.slice(start, start + 100).map((note) => ({
          ...gitlab.graphNote.answer,
          id: `gid://gitlab/Note/${note.id}`,
          url: `${gitlab.mergeRequest.answer.web_url}#note_${note.id}`,
          body: note.body,
          createdAt: note.at,
        })),
      };
      return { body: { data: { project: { mergeRequest: { notes } } } } };
    }
    if (path.endsWith("/notes")) {
      const note = {
        id: 301 + stored.length,
        body: String(read(body, "body")),
        at: timeAt(stored.length),
      };
      stored.push(note);
      return { status: 201, body: noteOf(note) };
    }
    if (path.includes("/statuses/")) {
      last = read(body, "state");
      return { status: 201, body: gitlab.status.answer };
    }
    if (path.includes("/members/all/"))
      return { body: { ...gitlab.member.answer, access_level: 40 } };
    if (path.includes("/merge_base")) return { body: gitlab.mergeBase.answer };
    if (path.includes("/merge_requests/"))
      return { body: gitlab.mergeRequest.answer };
    return { body: gitlab.project.answer };
  };
  const { fetch } = fakeFetch(({ path, body }) => answer(path, body));
  const options = { project: "example/app", fetch, token: TOKEN };
  return {
    client: createGitLabClient({ ...options, number: 133 }),
    gatekeeper: createGitLabGatekeeper({ ...options, pipelineId: 12 }),
    person: { id: "1", name: "raymond_smith", isBot: false },
    damage: () => (isDamaged = true),
    gate: () =>
      stateIn(
        { pending: "pending", passed: "success", failed: "failed" },
        last,
      ),
  };
}

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

function openLocal(): World {
  const app = mkdtempSync(join(tmpdir(), "design-kit-host-"));
  folders.push(app);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", app, ...args], { stdio: "ignore" });
  git("init", "--initial-branch=main");
  git("config", "user.name", "Ada");
  git("config", "user.email", "ada@example.com");
  git("commit", "--allow-empty", "--no-gpg-sign", "-m", "Start");
  git("switch", "--create", "feat/button");
  let last: Gate["state"] | null = null;
  return {
    client: createLocalClient({ appDir: app }),
    gatekeeper: createLocalGatekeeper(({ text }) => {
      last = stateIn(
        { pending: "pending", passed: "passed", failed: "failed" },
        /: (\w+)\./.exec(text)?.[1],
      );
    }),
    person: { id: "local", name: "Ada", isBot: false },
    damage: () => {
      const reviews = join(app, ".design-kit/reviews");
      for (const name of readdirSync(reviews))
        writeFileSync(join(reviews, name), "{");
    },
    gate: () => last,
  };
}

it("loads only its own files in a browser", () => {
  const folder = resolve("src/host");
  const names = readdirSync(folder).filter((name) => name !== "local.ts");
  expect(names).toContain("github.ts");
  // ESLint sees a `node:` import, but not one behind a file of another folder.
  for (const name of names) {
    const text = readFileSync(join(folder, name), "utf8");
    const sources = [...text.matchAll(/ from "(.+)";/g)].map(
      (found) => found[1],
    );
    for (const source of sources)
      expect(["./http", "./types", "./values"]).toContain(source);
  }
});

describe.each([
  ["github", openGitHub],
  ["gitlab", openGitLab],
  ["local", openLocal],
])("The host %s", (name, open) => {
  const add = (client: ReviewClient, body: string) => {
    if (!client.addComment) throw new Error("It cannot add a comment.");
    return client.addComment(body);
  };

  it("names itself", () => {
    expect(open().client.host).toBe(name);
  });

  it("describes a change against the default branch", async () => {
    const change = await open().client.getChange();
    expect(change.id).not.toBe("");
    expect(change.head).toMatch(COMMIT);
    expect(change.base).toEqual({
      branch: "main",
      commit: expect.stringMatching(COMMIT),
    });
  });

  it("starts with an empty list", async () => {
    expect(await open().client.listComments()).toEqual([]);
  });

  it("returns a new comment as the list has it later", async () => {
    const { client } = open();
    const body = 'A border.\n\n```json\n{ "a": "ä 🎨" }\n```';
    const first = await add(client, body);
    const second = await add(client, "Another one.");
    expect(first.body).toBe(body);
    expect(first.createdAt).toMatch(TIME);
    expect(first.isEdited).toBe(false);
    expect(first.author).toMatchObject({
      id: expect.stringMatching(/./),
      isBot: false,
    });
    expect(Number(second.id)).toBeGreaterThan(Number(first.id));
    expect(await client.listComments()).toEqual([first, second]);
  });

  it("lists every comment, the oldest first", async () => {
    const { client } = open();
    // Three pages of a host. The local one has no pages, and writes each comment
    // to the disk.
    const length = name === "local" ? 12 : 201;
    const bodies = Array.from({ length }, (_, index) => `Text ${index}`);
    for (const body of bodies) await add(client, body);
    const comments = await client.listComments();
    expect(comments.map(({ body }) => body)).toEqual(bodies);
  });

  it("takes no empty and no too long comment", async () => {
    const { client } = open();
    for (const body of ["", " \n", "x".repeat(client.maxCommentLength + 1)]) {
      const { problem } = await failureOf(add(client, body));
      expect(problem).toEqual({ kind: "invalid", reason: "other" });
    }
    expect(await client.listComments()).toEqual([]);
  });

  it("fails and returns no list when the answer is damaged", async () => {
    const { client, damage } = open();
    await add(client, "A request for changes.");
    damage();
    await failureOf(client.listComments());
    // Nothing overwrites what it cannot read.
    await failureOf(add(client, "Another one."));
  });

  it("gives a person a role, and a bot none", async () => {
    const { gatekeeper, person } = open();
    expect(await gatekeeper.getRole(person)).toBe("admin");
    expect(await gatekeeper.getRole({ ...person, isBot: true })).toBe("none");
  });

  it("sets each state of the gate", async () => {
    const { client, gatekeeper, gate } = open();
    const { head } = await client.getChange();
    for (const state of ["pending", "passed", "failed"] as const) {
      await gatekeeper.setGate(head, {
        name: "Design review",
        state,
        text: "2 of 3 components wait for a design review.",
      });
      expect(gate()).toBe(state);
    }
  });

  it("offers only parts that work", () => {
    const { client } = open();
    const { inline, codeReview } = client;
    if (inline) expect(inline.anchors.length).toBeGreaterThan(0);
    if (codeReview) expect(codeReview.verdicts.length).toBeGreaterThan(0);
    // A thread starts with a comment on a file.
    expect(client.threads === undefined).toBe(inline === undefined);
  });
});
