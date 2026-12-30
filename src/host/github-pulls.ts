/** Lists open pull requests with their numbers and latest commits. */
import { createSend, listPages } from "./http";
import { invalid } from "./types";
import { commitOf, idOf, listOf, recordOf } from "./values";

interface OpenPull {
  number: number;
  /** The newest commit. */
  head: string;
}

interface GitHubPullsOptions {
  owner: string;
  repo: string;
  token: string;
  /** An argument, so that tests need no network. */
  fetch: typeof fetch;
}

/** Rejects when it cannot read the entire list. */
export async function listGitHubOpenPulls(
  options: GitHubPullsOptions,
): Promise<OpenPull[]> {
  const send = createSend(
    {
      name: "GitHub",
      url: "https://api.github.com",
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    },
    options,
  );
  const path = `/repos/${options.owner}/${options.repo}`;
  // https://docs.github.com/en/rest/pulls/pulls#list-pull-requests
  // The endpoint that lists the pull requests of a commit is documented for
  // commits in the repository, and the commit of a fork is not in it.
  const pulls = await listPages(send, `${path}/pulls?state=open`, (value) =>
    listOf(value, "list of pull requests").map(readOpenPull),
  );
  return pulls.map(({ id, head }) => ({ number: Number(id), head }));
}

function readOpenPull(value: unknown): { id: string; head: string } {
  const { number, state, head } = recordOf(value, "pull request");
  if (state !== "open") throw invalid("GitHub listed a closed pull request.");
  return {
    id: idOf(number, "number"),
    head: commitOf(recordOf(head, "head").sha, "head commit"),
  };
}
