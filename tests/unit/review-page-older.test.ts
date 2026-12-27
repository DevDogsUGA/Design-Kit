import { describe, expect, it } from "vitest";
import { formatRecord } from "../../src/gate/record";
import { findReviews, pullRequestOf } from "../../src/review/page/older";

const URL_12 = "https://github.com/acme/web/pull/12";
const gate = (
  change: {
    host?: "github" | "gitlab" | "local";
    repository?: string | null;
    id?: string;
    url?: string | null;
  } = {},
) => ({
  host: change.host ?? ("github" as const),
  repository: change.repository === undefined ? "acme/web" : change.repository,
  change: {
    id: change.id ?? "12",
    url: change.url === undefined ? URL_12 : change.url,
  },
});

const review = (story: string) => {
  const text = formatRecord({
    head: null,
    items: [{ story, verdict: "changes", comments: [] }],
  });
  if (text.kind !== "text") throw new Error("No text.");
  return text.text;
};
const comment = (id: number, login: string, body: string, isEdited = false) => {
  const time = `2026-12-27T10:00:${String(id).padStart(2, "0")}Z`;
  return {
    ...{ id, body, html_url: `${URL_12}#issuecomment-${id}` },
    user: { id: login.length, login, type: "User" },
    created_at: time,
    updated_at: isEdited ? "2026-12-27T11:00:00Z" : time,
  };
};
const answer = (value: unknown, status = 200) => {
  const asked: { address: string; headers: Headers }[] = [];
  const get: typeof fetch = async (input, init) => {
    asked.push({
      address: input instanceof Request ? input.url : String(input),
      headers: new Headers(init?.headers),
    });
    return new Response(JSON.stringify(value), { status });
  };
  return { asked, get };
};

describe("the pull request that the page can ask for", () => {
  it("is only one on github.com", () => {
    expect(pullRequestOf(gate())).toEqual({
      ...{ owner: "acme", repo: "web", number: 12 },
    });
    expect(pullRequestOf(gate({ host: "gitlab" }))).toBeNull();
    expect(pullRequestOf(gate({ repository: null }))).toBeNull();
    expect(pullRequestOf(gate({ repository: "a/b/c" }))).toBeNull();
    expect(pullRequestOf(gate({ id: "12a" }))).toBeNull();
    expect(pullRequestOf(gate({ id: "0" }))).toBeNull();
    expect(pullRequestOf(gate({ url: null }))).toBeNull();
    // The API of github.com has no pull requests of another server.
    const url = "https://git.example/acme/web/pull/12";
    expect(pullRequestOf(gate({ url }))).toBeNull();
  });
});

describe("the reviews in the comments", () => {
  const pull = { owner: "acme", repo: "web", number: 12 };

  it("are the newest one of each person, without a token", async () => {
    const { asked, get } = answer([
      comment(1, "ada", review("a.stories.tsx")),
      comment(2, "grace", review("b.stories.tsx"), true),
      comment(3, "ada", review("c.stories.tsx")),
      comment(4, "ada", "Nice."),
    ]);
    expect(await findReviews(pull, get)).toEqual({
      kind: "found",
      reviews: [
        {
          ...{ id: "3", name: "ada", isEdited: false },
          createdAt: "2026-12-27T10:00:03.000Z",
          body: review("c.stories.tsx"),
        },
        {
          ...{ id: "2", name: "grace", isEdited: true },
          createdAt: "2026-12-27T10:00:02.000Z",
          body: review("b.stories.tsx"),
        },
      ],
    });
    expect(asked.map(({ address }) => address)).toEqual([
      "https://api.github.com/repos/acme/web/issues/12/comments?per_page=100&page=1",
    ]);
    expect(asked[0]?.headers.has("authorization")).toBe(false);
  });

  it("are missing with a reason when GitHub refuses", async () => {
    const { get } = answer({ message: "Not Found" }, 404);
    expect(await findReviews(pull, get)).toEqual({
      kind: "failed",
      error: "GitHub shows no such pull request without a login.",
    });
    const offline = async () => {
      throw new TypeError("Failed to fetch");
    };
    expect(await findReviews(pull, offline)).toEqual({
      kind: "failed",
      error: "GitHub did not answer.",
    });
  });
});
