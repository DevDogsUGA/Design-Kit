/** Pull requests on github.com. It runs in a browser too. */
import { createSend, listPages, rateLimited, type Send } from "./http";
import {
  type Change,
  type ChangeBelow,
  type Gate,
  type Gatekeeper,
  type HostComment,
  HostError,
  type InlineComment,
  invalid,
  type Person,
  type ReviewClient,
  type Role,
  type Verdict,
} from "./types";
import {
  checkBody,
  checkCommit,
  commitOf,
  cutText,
  idOf,
  isRecord,
  listOf,
  nameOf,
  recordOf,
  sortComments,
  textOf,
  timeOf,
} from "./values";

const NAME = "GitHub";
/** GitHub documents no limit. A comment with one character more worked in a test. */
const MAX_COMMENT_LENGTH = 65_536;
/** https://docs.github.com/en/rest/commits/statuses */
const MAX_STATUS_LENGTH = 140;
/** The account that REST names in place of a deleted one. */
const GHOST_ID = "10137";

interface Repository {
  owner: string;
  repo: string;
  /** An argument, so that tests need no network. */
  fetch: typeof fetch;
}

export interface GitHubOptions extends Repository {
  /** The number of the pull request. */
  number: number;
  /** Without it, the client only reads, and only a public repository. */
  token?: string;
}

export interface GitHubGateOptions extends Repository {
  token: string;
}

export function createGitHubClient(options: GitHubOptions): ReviewClient {
  const { number, token } = options;
  if (!Number.isSafeInteger(number) || number < 1)
    throw invalid("The number of a pull request is a positive whole number.");
  const { send, path } = connect(options);
  const pull = `${path}/pulls/${number}`;
  const reader = {
    host: "github",
    maxCommentLength: MAX_COMMENT_LENGTH,
    getChange: () => readChange(send, path, pull),
  } as const;
  const comments = `${path}/issues/${number}/comments`;

  // GraphQL takes no request without a token.
  if (token === undefined)
    return {
      ...reader,
      listComments: async () =>
        sortComments(
          await listPages(send, comments, (value) =>
            listOf(value, "list of comments").map(readRestComment),
          ),
        ),
    };

  return {
    ...reader,
    listComments: () => listGraphComments(send, options),
    addComment: async (body) => {
      checkBody(body, MAX_COMMENT_LENGTH);
      const { value } = await send("POST", comments, { body });
      return { ...readRestComment(value), isEdited: false };
    },
    inline: {
      anchors: ["line-in-diff", "file"],
      add: async (at, body) => {
        checkBody(body, MAX_COMMENT_LENGTH);
        // https://docs.github.com/en/rest/pulls/comments
        const { value } = await send("POST", `${pull}/comments`, {
          body,
          commit_id: checkCommit(at.head),
          path: at.path,
          ...(at.line === undefined
            ? { subject_type: "file" }
            : { line: at.line, side: at.side === "old" ? "LEFT" : "RIGHT" }),
        });
        // GitHub changes such a comment one second after it made it.
        const comment = { ...readRestComment(value), isEdited: false };
        return { ...comment, thread: comment.id } satisfies InlineComment;
      },
    },
    threads: {
      reply: async (thread, body) => {
        checkBody(body, MAX_COMMENT_LENGTH);
        const id = idOf(thread, "id of the thread");
        await send("POST", `${pull}/comments/${id}/replies`, { body });
      },
      resolve: async (thread, resolved) => {
        const id = await findThread(send, options, thread);
        await query(send, resolved ? RESOLVE_THREAD : REOPEN_THREAD, { id });
      },
    },
    codeReview: {
      verdicts: ["approve", "request-changes", "comment"],
      submit: async (verdict, body, head) => {
        // https://docs.github.com/en/rest/pulls/reviews
        await send("POST", `${pull}/reviews`, {
          event: EVENTS[verdict],
          commit_id: checkCommit(head),
          ...(body !== "" && { body: checkBody(body, MAX_COMMENT_LENGTH) }),
        });
      },
    },
  };
}

/**
 * The newest commit of a pull request. `getChange` also asks for the merge base,
 * and the trusted job needs the commit before a failure of that request.
 */
export async function readGitHubHead(options: GitHubOptions): Promise<string> {
  const { send, path } = connect(options);
  const { value } = await send("GET", `${path}/pulls/${options.number}`);
  const { head } = recordOf(value, "pull request");
  return commitOf(recordOf(head, "head").sha, "head commit");
}

/**
 * With more pull requests below, none of them counts. One of those left out could
 * have a request for a change.
 */
const MAX_BELOW = 20;

/**
 * The open pull requests that this one stands on, the nearest first. Only a
 * branch of the repository itself can be the target of another one, so the branch
 * of a fork with the same name is none.
 */
export async function listGitHubBelow(
  options: GitHubOptions,
): Promise<ChangeBelow[]> {
  const { send, path } = connect(options);
  const { owner, number } = options;
  const found: ChangeBelow[] = [];
  const seen = new Set([number]);
  const { value } = await send("GET", `${path}/pulls/${number}`);
  const queue = [readPlace(value)];
  // The loop also visits what it adds.
  for (const { target, main, repository } of queue) {
    if (target === main) continue;
    const from = encodeURIComponent(`${owner}:${target}`);
    // https://docs.github.com/en/rest/pulls/pulls#list-pull-requests
    const pulls = await listPages(
      send,
      `${path}/pulls?state=open&head=${from}`,
      (page) =>
        listOf(page, "list of pull requests").map((entry) => ({
          ...readPlace(entry),
          author: readRestPerson(recordOf(entry, "pull request").user),
        })),
    );
    for (const pull of pulls) {
      const isBelow =
        pull.branch === target && pull.from === repository && pull.isOpen;
      if (!isBelow || seen.has(pull.number)) continue;
      if (found.length === MAX_BELOW) return [];
      seen.add(pull.number);
      found.push({
        name: `pull request ${pull.number}`,
        author: pull.author,
        comments: await listGraphComments(send, {
          ...options,
          number: pull.number,
        }),
      });
      queue.push(pull);
    }
  }
  return found;
}

/** Where a pull request comes from and where it goes. */
function readPlace(value: unknown) {
  const { number, state, head, base } = recordOf(value, "pull request");
  const source = recordOf(head, "head");
  const into = recordOf(base, "base");
  const repository = recordOf(into.repo, "base repository");
  return {
    id: idOf(number, "number"),
    number: Number(idOf(number, "number")),
    isOpen: state === "open",
    branch: nameOf(source.ref, "head branch"),
    /** Null after someone deleted the fork. */
    from:
      source.repo === null
        ? null
        : idOf(recordOf(source.repo, "head repository").id, "id of the fork"),
    target: nameOf(into.ref, "base branch"),
    main: nameOf(repository.default_branch, "default branch"),
    repository: idOf(repository.id, "id of the repository"),
  };
}

export function createGitHubGatekeeper(options: GitHubGateOptions): Gatekeeper {
  const { send, path } = connect(options);
  return {
    getRole: async (person) => {
      if (person.isBot) return "none";
      // https://docs.github.com/en/rest/collaborators/collaborators
      const { value } = await send(
        "GET",
        `${path}/collaborators/${encodeURIComponent(person.name)}/permission`,
      );
      const { permission, user } = recordOf(value, "permission");
      // GitHub looks for a name, and another account can take a free name.
      const { id } = recordOf(user, "user");
      if (idOf(id, "id of the user") !== person.id)
        throw new HostError(
          { kind: "not-found" },
          `${person.name} is another GitHub account now.`,
        );
      return readRole(permission);
    },
    setGate: async (head, gate) => {
      await send("POST", `${path}/statuses/${checkCommit(head)}`, {
        context: gate.name,
        state: STATES[gate.state],
        description: cutText(gate.text, MAX_STATUS_LENGTH),
        ...(gate.url !== undefined && { target_url: gate.url }),
      });
    },
    readGate: async (head, name) => {
      // It has the newest status of each name.
      // https://docs.github.com/en/rest/commits/statuses#get-the-combined-status-for-a-specific-reference
      const commit = `${path}/commits/${checkCommit(head)}/status`;
      for (let page = 1; ; page++) {
        const { value } = await send(
          "GET",
          `${commit}?per_page=${STATUS_PAGE}&page=${page}`,
        );
        const { statuses } = recordOf(value, "combined status");
        const entries = listOf(statuses, "list of statuses").map((entry) =>
          recordOf(entry, "status"),
        );
        const found = entries.find(({ context }) => context === name);
        if (found) return readState(found.state);
        if (entries.length < STATUS_PAGE) return null;
      }
    },
  };
}

const STATUS_PAGE = 100;

function readState(state: unknown): Gate["state"] {
  switch (state) {
    case "success":
      return "passed";
    case "pending":
      return "pending";
    case "failure":
    case "error":
      return "failed";
    default:
      throw invalid("The answer has no known state.");
  }
}

const EVENTS: Record<Verdict, string> = {
  approve: "APPROVE",
  "request-changes": "REQUEST_CHANGES",
  comment: "COMMENT",
};

const STATES: Record<Gate["state"], string> = {
  pending: "pending",
  passed: "success",
  failed: "failure",
};

/** `permission` has only the first four. The others are names of roles. */
function readRole(permission: unknown): Role {
  switch (permission) {
    case "admin":
    case "write":
    case "read":
    case "none":
      return permission;
    case "maintain":
      return "write";
    case "triage":
      return "read";
    default:
      throw invalid("The answer has no known permission.");
  }
}

function connect(options: Repository & { token?: string }) {
  const { owner, repo } = options;
  for (const name of [owner, repo])
    if (!/^[\w.-]+$/.test(name) || /^\.+$/.test(name))
      throw invalid("The repository needs an owner and a name.");
  const send = createSend(
    {
      name: NAME,
      url: "https://api.github.com",
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      reasonOf: (status, text) =>
        status === 422 && /one pending review per pull request/i.test(text)
          ? "pending-review"
          : "other",
    },
    options,
  );
  return { send, path: `/repos/${owner}/${repo}` };
}

// ---- REST

async function readChange(
  send: Send,
  path: string,
  pull: string,
): Promise<Change> {
  // https://docs.github.com/en/rest/pulls/pulls
  const { value } = await send("GET", pull);
  const { number, html_url, user, head, base } = recordOf(
    value,
    "pull request",
  );
  const from = recordOf(head, "head");
  const into = recordOf(recordOf(base, "base").repo, "base repository");
  const commit = commitOf(from.sha, "head commit");
  const branch = nameOf(into.default_branch, "default branch");
  return {
    id: idOf(number, "number"),
    url: nameOf(html_url, "URL"),
    head: commit,
    base: { branch, commit: await readMergeBase(send, path, branch, commit) },
    author: readRestPerson(user),
    // Null after someone deleted the fork.
    fromFork:
      from.repo === null ||
      idOf(recordOf(from.repo, "head repository").id, "id of the fork") !==
        idOf(into.id, "id of the repository"),
  };
}

/**
 * `base.sha` of a pull request is the tip of the other branch, and not the merge
 * base. Only the first page of a comparison has the changed files, which can be
 * large, so this reads the second.
 * https://docs.github.com/en/rest/commits/commits#compare-two-commits
 */
async function readMergeBase(
  send: Send,
  path: string,
  branch: string,
  head: string,
): Promise<string> {
  const { value } = await send(
    "GET",
    `${path}/compare/${encodeURIComponent(branch)}...${head}?per_page=1&page=2`,
  );
  const { merge_base_commit } = recordOf(value, "comparison");
  return commitOf(recordOf(merge_base_commit, "merge base").sha, "merge base");
}

/**
 * REST has no mark for an edit, but the time of the last change. Something else
 * than an edit can move it, so only a client without a token depends on it.
 */
function readRestComment(value: unknown): HostComment {
  const comment = recordOf(value, "comment");
  const createdAt = timeOf(comment.created_at, "time");
  return {
    id: idOf(comment.id, "id of a comment"),
    url: nameOf(comment.html_url, "URL of a comment"),
    author: readRestPerson(comment.user),
    body: textOf(comment.body, "text of a comment"),
    createdAt,
    isEdited: timeOf(comment.updated_at, "time of the change") !== createdAt,
  };
}

function readRestPerson(value: unknown): Person | null {
  if (value === null) return null;
  const { type, id, login } = recordOf(value, "account");
  return readPerson(type, id, nameOf(login, "name of the account"));
}

/**
 * Null for a deleted account. The other types are organizations and people from
 * an import, and nobody can sign in as one of them.
 */
function readPerson(type: unknown, id: unknown, name: string): Person | null {
  if (type !== "User" && type !== "Bot") return null;
  const person = {
    id: idOf(id, "id of the account"),
    name,
    isBot: type === "Bot",
  };
  return person.id === GHOST_ID ? null : person;
}

// ---- GraphQL

interface PullRequest {
  owner: string;
  repo: string;
  number: number;
}

/** `fullDatabaseId`, because the ids are too large for the type of the other. */
const LIST_COMMENTS = `query ($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      comments(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          fullDatabaseId url body createdAt lastEditedAt
          author { __typename login ... on User { databaseId } ... on Bot { databaseId } }
        }
      }
    }
  }
}`;

const LIST_THREADS = `query ($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { id comments(first: 1) { nodes { fullDatabaseId } } }
      }
    }
  }
}`;

const RESOLVE_THREAD = `mutation ($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }`;
const REOPEN_THREAD = `mutation ($id: ID!) { unresolveReviewThread(input: { threadId: $id }) { thread { id } } }`;

/** REST has no clear mark for an edit, and GraphQL has the time of it. */
async function listGraphComments(
  send: Send,
  pull: PullRequest,
): Promise<HostComment[]> {
  const nodes = await listNodes(send, LIST_COMMENTS, pull, "comments");
  return sortComments(nodes.map(readGraphComment));
}

function readGraphComment(value: unknown): HostComment {
  const comment = recordOf(value, "comment");
  const { lastEditedAt, author } = comment;
  // A field that is missing must not look like a comment without an edit.
  if (lastEditedAt !== null) timeOf(lastEditedAt, "time of the edit");
  return {
    id: idOf(comment.fullDatabaseId, "id of a comment"),
    url: nameOf(comment.url, "URL of a comment"),
    author: author === null ? null : readActor(author),
    body: textOf(comment.body, "text of a comment"),
    createdAt: timeOf(comment.createdAt, "time"),
    isEdited: lastEditedAt !== null,
  };
}

/** REST ends the name of an app with "[bot]", and so does `getRole`. */
function readActor(value: unknown): Person | null {
  const { __typename: type, login, databaseId } = recordOf(value, "account");
  const name = nameOf(login, "name of the account");
  return readPerson(type, databaseId, type === "Bot" ? `${name}[bot]` : name);
}

async function findThread(
  send: Send,
  pull: PullRequest,
  thread: string,
): Promise<string> {
  for (const node of await listNodes(
    send,
    LIST_THREADS,
    pull,
    "reviewThreads",
  )) {
    const { id, comments } = recordOf(node, "thread");
    const [first] = listOf(recordOf(comments, "comments").nodes, "comments");
    if (isRecord(first) && String(first.fullDatabaseId) === thread)
      return nameOf(id, "id of a thread");
  }
  throw new HostError(
    { kind: "not-found" },
    `The pull request has no thread that starts with the comment ${thread}.`,
  );
}

/** Reads every page. One page that fails makes the whole list fail. */
async function listNodes(
  send: Send,
  text: string,
  { owner, repo, number }: PullRequest,
  field: "comments" | "reviewThreads",
): Promise<unknown[]> {
  const nodes: unknown[] = [];
  let after: string | null = null;
  for (;;) {
    const data = await query(send, text, { owner, repo, number, after });
    const { repository } = data;
    const found = isRecord(repository) ? repository.pullRequest : null;
    if (!isRecord(found))
      throw new HostError(
        { kind: "not-found" },
        `GitHub has no pull request ${number} in ${owner}/${repo}.`,
      );
    const page = recordOf(found[field], field);
    nodes.push(...listOf(page.nodes, field));
    const { hasNextPage, endCursor } = recordOf(page.pageInfo, "page");
    if (hasNextPage === false) return nodes;
    const next = nameOf(endCursor, "next page");
    if (next === after) throw invalid("GitHub sent the same page twice.");
    after = next;
  }
}

/** GraphQL answers with 200 and a list of errors, also next to a part of data. */
async function query(
  send: Send,
  text: string,
  variables: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { value, headers, clean } = await send("POST", "/graphql", {
    query: text,
    variables,
  });
  const { data, errors } = recordOf(value, "result");
  if (errors === undefined) return recordOf(data, "result");
  const [first] = listOf(errors, "list of errors");
  const { type, message } = isRecord(first) ? first : {};
  const reason = `GitHub refused the query: ${cutText(clean(String(message)), 300)}`;
  switch (type) {
    case "NOT_FOUND":
      throw new HostError({ kind: "not-found" }, reason);
    case "FORBIDDEN":
    case "INSUFFICIENT_SCOPES":
      throw new HostError({ kind: "forbidden" }, reason);
    case "RATE_LIMITED":
    case "RATE_LIMIT":
      throw rateLimited(headers, reason, 200);
    default:
      throw invalid(reason);
  }
}
