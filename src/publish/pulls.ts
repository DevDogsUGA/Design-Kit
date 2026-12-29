/** What the publish job asks GitHub. It takes only numbers and commits from it. */
import { createSend, listPages } from "../host/http";
import { HostError, invalid } from "../host/types";
import { commitOf, idOf, listOf, recordOf } from "../host/values";

export interface OpenPull {
  number: number;
  /** The newest commit. */
  head: string;
}

export interface PullSource {
  /** Every open pull request. It rejects when it cannot read all of them. */
  listOpen(): Promise<OpenPull[]>;
  /** "unknown" when the host has no such pull request. */
  readState(pull: number): Promise<"open" | "closed" | "unknown">;
  /** Asks for a new build of GitHub Pages. */
  requestBuild(): Promise<void>;
}

export interface GitHubPullsOptions {
  owner: string;
  repo: string;
  token: string;
  /** An argument, so that tests need no network. */
  fetch: typeof fetch;
}

export function createGitHubPulls(options: GitHubPullsOptions): PullSource {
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
  return {
    // https://docs.github.com/en/rest/pulls/pulls#list-pull-requests
    // The endpoint that lists the pull requests of a commit is documented for
    // commits in the repository, and the commit of a fork is not in it.
    listOpen: async () => {
      const pulls = await listPages(send, `${path}/pulls?state=open`, (value) =>
        listOf(value, "list of pull requests").map(readOpenPull),
      );
      return pulls.map(({ id, head }) => ({ number: Number(id), head }));
    },
    readState: async (pull) => {
      try {
        const { value } = await send("GET", `${path}/pulls/${pull}`);
        const { state } = recordOf(value, "pull request");
        if (state === "open" || state === "closed") return state;
        throw invalid("The answer has no known state of the pull request.");
      } catch (error) {
        if (error instanceof HostError && error.problem.kind === "not-found")
          return "unknown";
        throw error;
      }
    },
    // https://docs.github.com/en/rest/pages/pages#request-a-github-pages-build
    requestBuild: async () => {
      await send("POST", `${path}/pages/builds`);
    },
  };
}

function readOpenPull(value: unknown): { id: string; head: string } {
  const { number, state, head } = recordOf(value, "pull request");
  if (state !== "open") throw invalid("GitHub listed a closed pull request.");
  return {
    id: idOf(number, "number"),
    head: commitOf(recordOf(head, "head").sha, "head commit"),
  };
}
