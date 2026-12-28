/**
 * Merge requests on GitLab. It runs in a browser too.
 *
 * It follows the documentation of GitLab 19.8, and its tests use the sample
 * answers from there. Only the reading of a change and its comments ran on a
 * real GitLab, on public merge requests and without a token.
 */
import { createSend, type Send } from "./http";
import {
  type Change,
  type Gate,
  type Gatekeeper,
  type HostComment,
  HostError,
  invalid,
  type Person,
  type ReviewClient,
  type Role,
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

const NAME = "GitLab";
/** https://docs.gitlab.com/api/notes/#create-a-merge-request-note */
const MAX_COMMENT_LENGTH = 1_000_000;
/** https://docs.gitlab.com/api/commits/#set-commit-pipeline-status */
const MAX_STATUS_LENGTH = 255;
const STATUS_TRIES = 3;
const STATUS_PAUSE_MS = 1000;

interface Project {
  /** Default: https://gitlab.com */
  url?: string;
  /** The path, such as "group/app", or the number of the project. */
  project: string;
  /** An argument, so that tests need no network. */
  fetch: typeof fetch;
}

export interface GitLabOptions extends Project {
  /** The number of the merge request in its project. GitLab calls it `iid`. */
  number: number;
  /** Without it, the client only reads, and only a public project. */
  token?: string;
}

export interface GitLabGateOptions extends Project {
  token: string;
  /**
   * The pipeline of the merge request that gets the status. A commit can have
   * several, and without this GitLab would choose one, perhaps the wrong one.
   */
  pipelineId: number;
}

export function createGitLabClient(options: GitLabOptions): ReviewClient {
  const { number, token } = options;
  if (!Number.isSafeInteger(number) || number < 1)
    throw invalid("The number of a merge request is a positive whole number.");
  const { send, path, page } = connect(options);
  const request = `${path}/merge_requests/${number}`;
  const urlOf = (id: string) =>
    page && `${page}/-/merge_requests/${number}#note_${id}`;
  /** GraphQL knows a project only by its path. */
  const findPath = async () => {
    if (!/^\d+$/.test(options.project)) return options.project;
    const { value } = await send("GET", path);
    const { path_with_namespace } = recordOf(value, "project");
    return nameOf(path_with_namespace, "path of the project");
  };

  const reader = {
    host: "gitlab",
    maxCommentLength: MAX_COMMENT_LENGTH,
    getChange: () => readChange(send, path, request),
    listComments: async () => {
      const notes = await listNotes(send, await findPath(), number);
      return sortComments(notes.flatMap((note) => readGraphNote(note) ?? []));
    },
  } satisfies ReviewClient;
  if (token === undefined) return reader;

  /** GitLab removes spaces at the end, and runs lines such as "/merge". */
  async function addComment(body: string): Promise<HostComment> {
    checkBody(body, MAX_COMMENT_LENGTH);
    const { value } = await send("POST", `${request}/notes`, { body });
    return readNote(recordOf(value, "note"), urlOf);
  }

  return {
    ...reader,
    addComment,
    inline: {
      anchors: ["line-in-diff", "file"],
      // https://docs.gitlab.com/api/discussions/#create-a-merge-request-thread
      add: async (at, body) => {
        checkBody(body, MAX_COMMENT_LENGTH);
        const { value } = await send("POST", `${request}/discussions`, {
          body,
          position: {
            ...(await readDiffRefs(send, request, checkCommit(at.head))),
            old_path: at.path,
            new_path: at.path,
            ...(at.line === undefined
              ? { position_type: "file" }
              : {
                  position_type: "text",
                  // An unchanged line needs both numbers, and a line in a
                  // renamed file needs both paths. So GitLab refuses them.
                  [at.side === "old" ? "old_line" : "new_line"]: at.line,
                }),
          },
        });
        const { id, notes } = recordOf(value, "thread");
        const [note] = listOf(notes, "list of notes");
        return {
          ...readNote(recordOf(note, "note"), urlOf),
          thread: nameOf(id, "id of the thread"),
        };
      },
    },
    threads: {
      // https://docs.gitlab.com/api/discussions/#add-note-to-a-merge-request-thread
      reply: async (thread, body) => {
        checkBody(body, MAX_COMMENT_LENGTH);
        const id = encodeURIComponent(thread);
        await send("POST", `${request}/discussions/${id}/notes`, { body });
      },
      // https://docs.gitlab.com/api/discussions/#resolve-a-merge-request-thread
      resolve: async (thread, resolved) => {
        const id = encodeURIComponent(thread);
        await send("PUT", `${request}/discussions/${id}`, { resolved });
      },
    },
    codeReview: {
      // The other two need draft notes, which hold every unsent comment of the
      // person too.
      verdicts: ["approve"],
      // https://docs.gitlab.com/api/merge_request_approvals/#approve-merge-request
      submit: async (verdict, body, head) => {
        if (verdict !== "approve")
          throw invalid("GitLab takes only an approval here.");
        const sha = checkCommit(head);
        if (body !== "") checkBody(body, MAX_COMMENT_LENGTH);
        await send("POST", `${request}/approve`, { sha });
        // An approval has no text of its own.
        if (body !== "") await addComment(body);
      },
    },
  };
}

export function createGitLabGatekeeper(options: GitLabGateOptions): Gatekeeper {
  const { send, path } = connect(options);
  const { pipelineId } = options;
  if (!Number.isSafeInteger(pipelineId) || pipelineId < 1)
    throw invalid("The number of a pipeline is a positive whole number.");

  // https://docs.gitlab.com/api/project_members/#retrieve-a-member-of-a-project
  async function getRole(person: Person): Promise<Role> {
    if (person.isBot) return "none";
    const id = idOf(person.id, "id of the person");
    let member: Record<string, unknown>;
    try {
      const { value } = await send("GET", `${path}/members/all/${id}`);
      member = recordOf(value, "member");
    } catch (error) {
      if (!(error instanceof HostError) || error.problem.kind !== "not-found")
        throw error;
      // GitLab also answers this for a project that the token cannot see. Then
      // this second request fails too.
      // https://docs.gitlab.com/api/rest/troubleshooting/#status-codes
      await send("GET", path);
      return "none";
    }
    const level = member.access_level;
    if (typeof level !== "number")
      throw invalid("The answer has no access level.");
    // A blocked account stays a member.
    if (member.state !== "active") return "none";
    if (level >= 40) return "admin";
    if (level >= 30) return "write";
    return level >= 10 ? "read" : "none";
  }

  // https://docs.gitlab.com/api/commits/#set-commit-pipeline-status
  async function setGate(head: string | null, gate: Gate): Promise<void> {
    const commit = checkCommit(head);
    const state = STATES[gate.state];
    for (let attempt = 1; ; attempt++) {
      const problem = await send("POST", `${path}/statuses/${commit}`, {
        name: gate.name,
        state,
        description: cutText(gate.text, MAX_STATUS_LENGTH),
        ...(gate.url !== undefined && { target_url: gate.url }),
        pipeline_id: pipelineId,
      }).then(
        () => null,
        (error: unknown) => error,
      );
      if (problem === null) return;
      // The documentation says to try again when another update runs.
      const status = problem instanceof HostError ? problem.status : null;
      if (attempt < STATUS_TRIES && status === 409) {
        await new Promise((done) => setTimeout(done, STATUS_PAUSE_MS));
        continue;
      }
      // GitLab refuses the state that a status has already. This is not in the
      // documentation. The old text then stays. Only the same pipeline counts,
      // because another branch can have a status for this commit too.
      if (
        status === 400 &&
        /cannot transition status/i.test(String(problem)) &&
        (await readState(commit, gate.name, pipelineId)) === state
      )
        return;
      throw problem;
    }
  }

  // https://docs.gitlab.com/api/commits/#list-commit-statuses
  async function readState(
    commit: string,
    name: string,
    pipeline: number,
  ): Promise<unknown> {
    const { value } = await send(
      "GET",
      `${path}/repository/commits/${commit}/statuses?name=${encodeURIComponent(name)}&pipeline_id=${pipeline}&sort=desc`,
    );
    const newest = listOf(value, "list of statuses").find(
      (status) => isRecord(status) && status.name === name,
    );
    return isRecord(newest) ? newest.status : null;
  }

  return { getRole, setGate };
}

const STATES: Record<Gate["state"], string> = {
  pending: "pending",
  passed: "success",
  failed: "failed",
};

function connect(options: Project & { token?: string }) {
  const { project, url = "https://gitlab.com" } = options;
  // With http, everyone on the way could read the token.
  if (!/^https:\/\/[^\s?#]+$/.test(url) || !URL.canParse(url))
    throw invalid("The address of GitLab has to start with https://.");
  if (!/^(\d+|[\w.-]+(\/[\w.-]+)+)$/.test(project))
    throw invalid('The project is a number or a path such as "group/app".');
  const root = url.replace(/\/+$/, "");
  const send = createSend(
    {
      name: NAME,
      url: `${root}/api`,
      // A new commit came after the one that the person saw.
      reasonOf: (status, _text, path) =>
        status === 409 && path.endsWith("/approve") ? "outdated" : "other",
    },
    options,
  );
  return {
    send,
    path: `/v4/projects/${encodeURIComponent(project)}`,
    /** The page of the project. Its number leads to no page. */
    page: /^\d+$/.test(project) ? null : `${root}/${project}`,
  };
}

async function readChange(
  send: Send,
  path: string,
  request: string,
): Promise<Change> {
  // https://docs.gitlab.com/api/merge_requests/#retrieve-a-merge-request
  // https://docs.gitlab.com/api/projects/#retrieve-a-project
  const [found, project] = await Promise.all([
    send("GET", request),
    send("GET", path),
  ]);
  const change = recordOf(found.value, "merge request");
  const head = commitOf(change.sha, "head commit");
  const branch = nameOf(
    recordOf(project.value, "project").default_branch,
    "default branch",
  );
  // https://docs.gitlab.com/api/repositories/#get-merge-base
  const { value } = await send(
    "GET",
    `${path}/repository/merge_base?refs[]=${encodeURIComponent(branch)}&refs[]=${head}`,
  );
  return {
    id: idOf(change.iid, "number"),
    url: nameOf(change.web_url, "URL"),
    head,
    base: {
      branch,
      commit: commitOf(recordOf(value, "merge base").id, "merge base"),
    },
    author: change.author === null ? null : readPerson(change.author),
    // Null after someone deleted the fork.
    fromFork:
      change.source_project_id === null ||
      idOf(change.source_project_id, "source project") !==
        idOf(change.target_project_id, "target project"),
  };
}

/**
 * GitLab fills `diff_refs` some time after someone made the merge request.
 * https://docs.gitlab.com/api/merge_requests/#empty-api-fields-for-new-merge-requests
 */
async function readDiffRefs(send: Send, request: string, head: string) {
  const { value } = await send("GET", request);
  const refs = recordOf(value, "merge request").diff_refs;
  if (!isRecord(refs) || !refs.head_sha)
    throw invalid("GitLab still prepares the diff. Try again in a minute.");
  if (refs.head_sha !== head)
    throw invalid("The merge request has newer commits.", "outdated");
  return {
    base_sha: commitOf(refs.base_sha, "base of the diff"),
    start_sha: commitOf(refs.start_sha, "start of the diff"),
    head_sha: head,
  };
}

// ---- GraphQL

/**
 * REST has four gaps here. It gives no notes without a token, it does not say
 * who edited one, it does not always tell a service account from a person, and
 * its pages move when someone deletes a note. The documentation also says that a
 * comment with a reply is no longer in its list of notes.
 * https://docs.gitlab.com/api/graphql/reference/objects/#note
 */
const LIST_NOTES = `query ($project: ID!, $iid: String!, $after: String) {
  project(fullPath: $project) {
    mergeRequest(iid: $iid) {
      notes(first: 100, after: $after, filter: ONLY_COMMENTS) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id url body createdAt system
          lastEditedBy { id }
          position { positionType }
          author { id username type }
        }
      }
    }
  }
}`;

/** Reads every page. One page that fails makes the whole list fail. */
async function listNotes(
  send: Send,
  project: string,
  number: number,
): Promise<unknown[]> {
  const nodes: unknown[] = [];
  let after: string | null = null;
  for (;;) {
    const { value, clean } = await send("POST", "/graphql", {
      query: LIST_NOTES,
      variables: { project, iid: String(number), after },
    });
    const { data, errors } = recordOf(value, "result");
    if (errors !== undefined) {
      const [first] = listOf(errors, "list of errors");
      const message = isRecord(first) ? String(first.message) : "";
      throw invalid(
        `GitLab refused the query: ${cutText(clean(message), 300)}`,
      );
    }
    const found = recordOf(data, "result").project;
    const request = isRecord(found) ? found.mergeRequest : null;
    if (!isRecord(request))
      throw new HostError(
        { kind: "not-found" },
        `GitLab has no merge request ${number} in ${project}, or the token cannot see it.`,
      );
    const page = recordOf(request.notes, "list of notes");
    nodes.push(...listOf(page.nodes, "list of notes"));
    const { hasNextPage, endCursor } = recordOf(page.pageInfo, "page");
    if (hasNextPage === false) return nodes;
    const next = nameOf(endCursor, "next page");
    if (next === after) throw invalid("GitLab sent the same page twice.");
    after = next;
  }
}

/** An id such as "gid://gitlab/DiscussionNote/301". */
function readGlobalId(value: unknown, what: string) {
  const [, type = "", id] =
    /^gid:\/\/gitlab\/([\w:]+)\/(\d+)$/.exec(textOf(value, what)) ?? [];
  return { type, id: idOf(id, what) };
}

/**
 * Null for a note of GitLab itself, and for one on a file, a line or a commit.
 * A reply in a thread stays, because a person can answer there with a newer
 * record, and that one has to replace their older one.
 */
function readGraphNote(value: unknown): HostComment | null {
  const note = recordOf(value, "note");
  const { type, id } = readGlobalId(note.id, "id of a note");
  // A field that is missing must not look like a note without an edit.
  const { system, position, lastEditedBy } = note;
  if (typeof system !== "boolean") throw invalid("A note has no type.");
  if (position !== null) recordOf(position, "position of a note");
  if (lastEditedBy !== null) recordOf(lastEditedBy, "editor of a note");
  if (system || position !== null || type.endsWith("DiffNote")) return null;
  // GitLab also lists the comments on single commits of the merge request.
  const url = nameOf(note.url, "URL of a note");
  if (!/\/-\/merge_requests\/\d+#note_\d+$/.test(url)) return null;
  return {
    id,
    url,
    author: readGraphPerson(note.author),
    body: textOf(note.body, "text of a note"),
    createdAt: timeOf(note.createdAt, "time"),
    // `lastEditedAt` also has a time when nobody edited the note, and a reply
    // or a resolved thread moves it.
    isEdited: lastEditedBy !== null,
  };
}

/** Null for a deleted account, which GitLab replaces with a ghost. */
function readGraphPerson(value: unknown): Person | null {
  if (value === null) return null;
  const { id, username, type } = recordOf(value, "account");
  if (type === "GHOST") return null;
  return {
    id: readGlobalId(id, "id of the account").id,
    name: nameOf(username, "name of the account"),
    // Some machines, such as a SERVICE_USER, have `bot: false`.
    isBot: nameOf(type, "type of the account") !== "HUMAN",
  };
}

// ---- REST

/** The answer to a new note, which nobody has edited yet. */
function readNote(
  note: Record<string, unknown>,
  urlOf: (id: string) => string | null,
): HostComment {
  const id = idOf(note.id, "id of a note");
  return {
    id,
    url: urlOf(id),
    author: note.author === null ? null : readPerson(note.author),
    body: textOf(note.body, "text of a note"),
    createdAt: timeOf(note.created_at, "time"),
    isEdited: false,
  };
}

/**
 * Not every sample has `bot`. The name of an account that belongs to a token has
 * a fixed form.
 * https://docs.gitlab.com/user/project/settings/project_access_tokens/#bot-users-for-projects
 */
function readPerson(value: unknown): Person {
  const { id, username, bot } = recordOf(value, "account");
  const name = nameOf(username, "name of the account");
  return {
    id: idOf(id, "id of the account"),
    name,
    isBot: bot === true || /^(project|group)_\d+_bot/.test(name),
  };
}
