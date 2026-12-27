/**
 * Merge requests on GitLab. It runs in a browser too.
 *
 * Nobody has tested this file on a real GitLab. It follows the documentation of
 * GitLab 19.8, and its tests use the sample answers from there.
 */
import { createSend, listPages, type Send } from "./http";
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
}

export function createGitLabClient(options: GitLabOptions): ReviewClient {
  const { number, token } = options;
  if (!Number.isSafeInteger(number) || number < 1)
    throw invalid("The number of a merge request is a positive whole number.");
  const { send, path, page } = connect(options);
  const request = `${path}/merge_requests/${number}`;
  const urlOf = (id: string) =>
    page && `${page}/-/merge_requests/${number}#note_${id}`;

  const reader = {
    host: "gitlab",
    maxCommentLength: MAX_COMMENT_LENGTH,
    getChange: () => readChange(send, path, request),
    // https://docs.gitlab.com/api/notes/#list-all-merge-request-notes
    listComments: async () => {
      const notes = await listPages(
        send,
        `${request}/notes?activity_filter=only_comments&sort=asc&order_by=created_at`,
        (value) => listOf(value, "list of notes"),
      );
      return sortComments(
        notes
          .map((note) => recordOf(note, "note"))
          // An older GitLab does not know the filter. A note on a line of the
          // diff is no normal comment.
          .filter(({ system, type }) => system !== true && type !== "DiffNote")
          .map((note) => readNote(note, urlOf)),
      );
    },
  } satisfies ReviewClient;
  if (token === undefined) return reader;

  /** GitLab removes spaces at the end, and runs lines such as "/merge". */
  async function addComment(body: string): Promise<HostComment> {
    checkBody(body, MAX_COMMENT_LENGTH);
    const { value } = await send("POST", `${request}/notes`, { body });
    return { ...readNote(recordOf(value, "note"), urlOf), isEdited: false };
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
                  // An unchanged line needs both numbers, so GitLab refuses it.
                  [at.side === "old" ? "old_line" : "new_line"]: at.line,
                }),
          },
        });
        const { id, notes } = recordOf(value, "thread");
        const [note] = listOf(notes, "list of notes");
        return {
          ...readNote(recordOf(note, "note"), urlOf),
          isEdited: false,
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
      // documentation. The old text then stays.
      if (
        status === 400 &&
        /cannot transition status/i.test(String(problem)) &&
        (await readState(commit, gate.name)) === state
      )
        return;
      throw problem;
    }
  }

  // https://docs.gitlab.com/api/commits/#list-commit-statuses
  async function readState(commit: string, name: string): Promise<unknown> {
    const { value } = await send(
      "GET",
      `${path}/repository/commits/${commit}/statuses?name=${encodeURIComponent(name)}&sort=desc`,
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
  if (!/^https?:\/\/[^\s?#]+$/.test(url) || !URL.canParse(url))
    throw invalid("The address of GitLab has to start with https://.");
  if (!/^(\d+|[\w.-]+(\/[\w.-]+)+)$/.test(project))
    throw invalid('The project is a number or a path such as "group/app".');
  const root = url.replace(/\/+$/, "");
  const send = createSend(
    {
      name: NAME,
      url: `${root}/api/v4`,
      // A new commit came after the one that the person saw.
      reasonOf: (status, _text, path) =>
        status === 409 && path.endsWith("/approve") ? "outdated" : "other",
    },
    options,
  );
  return {
    send,
    path: `/projects/${encodeURIComponent(project)}`,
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

/**
 * The documentation has no mark for an edit. A later `updated_at` counts as one,
 * also when something else than the text changed.
 */
function readNote(
  note: Record<string, unknown>,
  urlOf: (id: string) => string | null,
): HostComment {
  const id = idOf(note.id, "id of a note");
  const createdAt = timeOf(note.created_at, "time");
  return {
    id,
    url: urlOf(id),
    author: note.author === null ? null : readPerson(note.author),
    body: textOf(note.body, "text of a note"),
    createdAt,
    isEdited: timeOf(note.updated_at, "time of the change") > createdAt,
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
