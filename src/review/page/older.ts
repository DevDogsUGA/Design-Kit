/**
 * Finds the older reviews in the public comments of a pull request. The page
 * calls this only when the person presses a button, sends no token, and works
 * without the answer.
 */
import type { GateFile } from "../../gate/gate-file";
import { readRecord } from "../../gate/record";
import { createGitHubClient } from "../../host/github";
import { type HostComment, HostError } from "../../host/types";

export interface PullRequest {
  owner: string;
  repo: string;
  number: number;
}

export interface OlderReview {
  id: string;
  /** From the account, so anybody can choose it. */
  name: string;
  createdAt: string;
  /** An edited review counts no more, but the person can still take it over. */
  isEdited: boolean;
  body: string;
}

export type Found =
  | { kind: "found"; reviews: OlderReview[] }
  /** `error` is a whole sentence. */
  | { kind: "failed"; error: string };

/** Null when the public API of GitHub does not have the change. */
export function pullRequestOf({
  host,
  repository,
  change,
}: Pick<GateFile, "host" | "repository"> & {
  change: Pick<GateFile["change"], "id" | "url">;
}): PullRequest | null {
  if (host !== "github" || change.url === null) return null;
  if (new URL(change.url).origin !== "https://github.com") return null;
  const [owner, repo, ...more] = repository?.split("/") ?? [];
  if (!owner || !repo || more.length > 0) return null;
  return /^[1-9]\d{0,9}$/.test(change.id)
    ? { owner, repo, number: Number(change.id) }
    : null;
}

export async function findReviews(
  pull: PullRequest,
  get: typeof fetch,
): Promise<Found> {
  try {
    const client = createGitHubClient({ ...pull, fetch: get });
    return { kind: "found", reviews: newest(await client.listComments()) };
  } catch (error) {
    return { kind: "failed", error: explain(error) };
  }
}

/** The newest review of a person replaces their older ones. */
function newest(comments: readonly HostComment[]): OlderReview[] {
  const reviews = new Map<string, OlderReview>();
  for (const { id, author, createdAt, isEdited, body } of comments.toReversed())
    if (author && !author.isBot && !reviews.has(author.id))
      if (readRecord(body).kind === "record")
        reviews.set(author.id, {
          ...{ id, name: author.name, createdAt, isEdited, body },
        });
  return [...reviews.values()];
}

function explain(error: unknown): string {
  if (!(error instanceof HostError)) return "The comments cannot be read.";
  switch (error.problem.kind) {
    case "network":
      return "GitHub did not answer.";
    case "unauthorized":
    case "forbidden":
    case "not-found":
      return "GitHub shows no such pull request without a login.";
    case "rate-limited":
      return `GitHub takes no more requests from your network until ${new Date(
        error.problem.retryAt,
      ).toLocaleTimeString("en", { timeStyle: "short" })}.`;
    case "invalid":
      return "GitHub sent an answer that this page cannot read.";
  }
}
