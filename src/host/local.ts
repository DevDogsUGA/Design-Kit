/**
 * The review of a branch on this computer, without a Git host. The comments of
 * a branch are in `.design-kit/reviews/`, which Git ignores. Two programs can add
 * a comment at once, so each one reads the file again while it holds a lock.
 */
import { randomBytes } from "node:crypto";
import { renameSync } from "node:fs";
import { lstat, mkdir, open, rm } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { prepareStateFolder, STATE_FOLDER } from "../core/recovery";
import { type RunCommand, runCommand, sha256 } from "../core/transaction";
import {
  hasCode,
  type Lock,
  readText,
  RETRY_MS,
  retryBusy,
  takeLock,
} from "../review/lock";
import {
  type Change,
  type ChangeBelow,
  type Gatekeeper,
  type HostComment,
  HostError,
  invalid,
  type Person,
  type ReviewClient,
} from "./types";
import {
  checkBody,
  commitOf,
  idOf,
  listOf,
  nameOf,
  recordOf,
  sortComments,
  textOf,
  timeOf,
} from "./values";

const REVIEWS_FOLDER = "reviews";
const MAX_COMMENT_LENGTH = 1_000_000;
/** A change takes a few milliseconds. */
const LOCK_WAIT_MS = 15_000;

export interface LocalOptions {
  /** The folder of the app. Its `.design-kit/` holds the comments. */
  appDir: string;
  /** Reviews the files on the disk, and not the last commit. */
  uncommitted?: boolean;
  /** Without it, the client looks for one and never fetches. */
  defaultBranch?: string;
  runCommand?: RunCommand;
}

/**
 * The client belongs to the branch that is checked out at its first call. After
 * a switch to another branch, every call fails, so that no comment lands in the
 * review of the wrong branch.
 */
export function createLocalClient(options: LocalOptions): ReviewClient {
  const { appDir, uncommitted = false } = options;
  const git = createGit(appDir, options.runCommand ?? runCommand);
  let first: string | null = null;

  async function readPlace(): Promise<{ branch: string | null; head: string }> {
    const branch = await git.readBranch();
    // Someone can switch the branch between two commands, so nothing after the
    // first one reads HEAD again.
    const head = await git.readCommit(
      branch === null ? "HEAD" : `refs/heads/${branch}`,
    );
    // A later call asks whether the same branch is still there, also at its end.
    const last = first === null ? branch : await git.readBranch();
    if (head === null)
      throw invalid("The repository has no commit, so there is no change yet.");
    // No branch has a space in its name.
    const nameOfPlace = (at: string | null) => at ?? `commit ${head}`;
    first ??= nameOfPlace(branch);
    const other = [branch, last].map(nameOfPlace).find((at) => at !== first);
    if (other !== undefined)
      throw invalid(
        `This review is about ${first}, and ${other} is checked out now. Open the review again.`,
        "outdated",
      );
    return { branch, head };
  }

  async function openFile() {
    const { branch, head } = await readPlace();
    return createCommentFile(appDir, branch ?? `commit ${head}`);
  }

  return {
    host: "local",
    maxCommentLength: MAX_COMMENT_LENGTH,
    getChange: () =>
      typed(async (): Promise<Change> => {
        let { branch, head } = await readPlace();
        let base = await git.readBase(head, options.defaultBranch);
        // The files on the disk have to belong to the same commit as the base.
        while (uncommitted) {
          const now = await readPlace();
          if (now.head === head) break;
          ({ branch, head } = now);
          base = await git.readBase(head, options.defaultBranch);
        }
        return {
          id: branch ?? head,
          url: null,
          head: uncommitted ? null : head,
          base,
          author: null,
          fromFork: false,
        };
      }),
    listComments: () =>
      typed(async () =>
        sortComments((await (await openFile()).read()).comments),
      ),
    addComment: (body) =>
      typed(async () => {
        checkBody(body, MAX_COMMENT_LENGTH);
        const file = await openFile();
        // Whoever can write here can write every comment, so all of them are one
        // person. The name is only shown.
        const name = (await git.readUserName()) ?? userInfo().username;
        // The wait for the lock can be long, so this looks at the branch again
        // right before the new file takes the place of the old one.
        return file.add({ id: "local", name, isBot: false }, body, async () => {
          await readPlace();
        });
      }),
  };
}

/**
 * The other branches whose newest commit is a part of this change, with their
 * reviews. The nearest one is not known, and no rule needs it.
 */
export function listLocalBelow(
  { appDir, runCommand: run = runCommand }: LocalOptions,
  { id, head, base }: Pick<Change, "id" | "head" | "base">,
): Promise<ChangeBelow[]> {
  return typed(async () => {
    // Uncommitted work has no commit of its own, and is on top of HEAD.
    const branches = await createGit(appDir, run).listBetween(
      base.commit,
      head ?? "HEAD",
    );
    const found: ChangeBelow[] = [];
    for (const branch of branches) {
      if (branch === id) continue;
      const { comments } = await createCommentFile(appDir, branch).read();
      if (comments.length > 0)
        found.push({
          ...{ name: `the branch ${branch}`, author: null },
          comments: sortComments(comments),
        });
    }
    return found;
  });
}

/**
 * On this computer the gate is a text and an exit code. A gate that waits is not
 * passed, so its exit code is 1 too.
 */
export function createLocalGatekeeper(
  report: (result: { text: string; exitCode: 0 | 1 }) => void,
): Gatekeeper {
  return {
    getRole: async ({ isBot }) => (isBot ? "none" : "admin"),
    setGate: async (_head, { name, state, text, url }) =>
      report({
        text: `${name}: ${state}. ${text}${url === undefined ? "" : ` ${url}`}`,
        exitCode: state === "passed" ? 0 : 1,
      }),
  };
}

/** Errors of the file system become a `HostError` too. */
async function typed<T>(job: () => Promise<T>): Promise<T> {
  try {
    return await job();
  } catch (error) {
    if (error instanceof HostError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw hasCode(error, "EACCES", "EPERM", "EROFS")
      ? new HostError({ kind: "forbidden" }, message)
      : invalid(message);
  }
}

// ---- Git

function createGit(cwd: string, run: RunCommand) {
  /** Null when Git answers "no" with exit code 1. */
  async function read(...args: string[]): Promise<string | null> {
    const { status, stdout, stderr, error } = await run("git", args, { cwd });
    if (error)
      throw new HostError(
        { kind: "not-found" },
        `Git did not start. ${error.message}`,
      );
    if (status === 1) return null;
    if (status !== 0)
      throw new HostError(
        { kind: "not-found" },
        `"git ${args[0]}" failed in ${cwd}. ${stderr.trim()}`,
      );
    return stdout.trim();
  }

  const readCommit = (ref: string) =>
    read("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);

  const REMOTE = "refs/remotes/origin/";
  /** The remote comes first, because the local branch can be behind it. */
  const refsOf = (branch: string) => [
    { branch, ref: `${REMOTE}${branch}` },
    { branch, ref: `refs/heads/${branch}` },
  ];

  async function listDefaults(named: string | undefined) {
    if (named !== undefined) return refsOf(named);
    const target = await read("symbolic-ref", "--quiet", `${REMOTE}HEAD`);
    const [main, master] = [refsOf("main"), refsOf("master")];
    return [
      ...(target?.startsWith(REMOTE)
        ? [{ branch: target.slice(REMOTE.length), ref: target }]
        : []),
      ...[main[0], master[0], main[1], master[1]].filter(
        (entry) => entry !== undefined,
      ),
    ];
  }

  return {
    readCommit,
    /**
     * Null for a detached HEAD. The short form of Git is another one when a tag
     * has the same name.
     */
    readBranch: async () =>
      (await read("symbolic-ref", "--quiet", "HEAD"))?.replace(
        /^refs\/heads\//,
        "",
      ) ?? null,
    /** The local branches that are in `head` and not in `base`. */
    listBetween: async (base: string, head: string): Promise<string[]> => {
      const text = await read(
        ...["for-each-ref", `--merged=${head}`, `--no-merged=${base}`],
        ...["--format=%(refname)", "refs/heads/"],
      );
      return (text ?? "")
        .split("\n")
        .filter(Boolean)
        .map((ref) => ref.replace(/^refs\/heads\//, ""));
    },
    readUserName: async () => (await read("config", "user.name")) || null,
    readBase: async (
      head: string,
      named: string | undefined,
    ): Promise<Change["base"]> => {
      for (const { branch, ref } of await listDefaults(named)) {
        if ((await readCommit(ref)) === null) continue;
        const commit = await read("merge-base", ref, head);
        if (commit === null)
          throw invalid(
            `The commit ${head} and ${branch} share no commit. In a shallow clone, fetch the whole history.`,
          );
        return { branch, commit: commitOf(commit, "merge base") };
      }
      throw invalid(
        named === undefined
          ? "Git knows no default branch here. Name it."
          : `The branch ${named} does not exist here or on origin.`,
      );
    },
  };
}

// ---- The file with the comments

interface SavedComments {
  /** A deleted comment does not give its number to a new one. */
  lastId: number;
  comments: HostComment[];
}

const EMPTY: SavedComments = { lastId: 0, comments: [] };

/**
 * "feat/a" and "feat-a" need two files, and so do "A" and "a" on a disk that
 * ignores case. So the name ends with a hash.
 */
export function commentFileName(change: string): string {
  const readable = change.replace(/[^\w.-]+/g, "-").slice(0, 60);
  return `${readable}-${sha256(change).slice(0, 12)}.json`;
}

function createCommentFile(appDir: string, change: string) {
  const state = join(appDir, STATE_FOLDER);
  const folder = join(state, REVIEWS_FOLDER);
  const path = join(folder, commentFileName(change));
  const lockPath = path.replace(/\.json$/, ".lock");

  async function read(): Promise<SavedComments> {
    await refuseLinks(state, folder, path);
    const text = await readText(path);
    if (text === null) return EMPTY;
    try {
      return parseComments(text, change);
    } catch {
      // An empty list could hide a request for changes.
      throw invalid(
        `${path} is damaged or about another branch, so its comments cannot be read. Repair it or delete it.`,
      );
    }
  }

  /** `check` runs while this holds the lock, and throws to save nothing. */
  async function add(
    author: Person,
    body: string,
    check: () => Promise<void>,
  ): Promise<HostComment> {
    await refuseLinks(state, folder);
    // `promote` removes a state folder that holds nothing else. With this folder
    // in it, it stays, and then it gets the file that makes Git ignore it.
    await mkdir(folder, { recursive: true, mode: 0o700 });
    prepareStateFolder(appDir);
    return withLock(lockPath, async (lock) => {
      const { lastId, comments } = await read();
      // A clock can go back. The newest comment still has to be the last one.
      const now = new Date().toISOString();
      const times = [now, ...comments.map(({ createdAt }) => createdAt)].sort();
      const comment: HostComment = {
        id: String(lastId + 1),
        url: null,
        author,
        body,
        createdAt: times.at(-1) ?? now,
        isEdited: false,
      };
      const saved = {
        schemaVersion: 1,
        change,
        lastId: lastId + 1,
        comments: [...comments, comment].map((entry) => ({
          id: entry.id,
          author: entry.author,
          createdAt: entry.createdAt,
          body: entry.body,
        })),
      };
      const text = `${JSON.stringify(saved, null, 2)}\n`;
      await replace(path, text, lock, check);
      return comment;
    });
  }

  return { read, add };
}

/** A link can lead to the review of another app or of another branch. */
async function refuseLinks(...paths: string[]): Promise<void> {
  for (const path of paths) {
    const found = await lstat(path).catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return null;
      throw error;
    });
    if (found?.isSymbolicLink())
      throw invalid(
        `${path} is a link, and Design-Kit follows none. Delete it.`,
      );
  }
}

async function withLock<T>(
  path: string,
  job: (lock: Lock) => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const lock = await takeLock(path);
    if (lock) {
      try {
        return await job(lock);
      } finally {
        await lock.release();
      }
    }
    if (Date.now() > deadline)
      throw invalid(
        `Another program holds ${path}. If none runs, delete that folder.`,
      );
    await sleep(RETRY_MS);
  }
}

/** A crash leaves the old file or the new one, never a part of one. */
async function replace(
  path: string,
  text: string,
  lock: Lock,
  check: () => Promise<void>,
): Promise<void> {
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await retryBusy(async () => {
      await check();
      if (!lock.isHeld())
        throw invalid(
          "Someone deleted the lock of the review, so the comment was not saved. Try again.",
        );
      renameSync(temporary, path);
    });
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function parseComments(text: string, change: string): SavedComments {
  const saved = recordOf(JSON.parse(text), "review");
  if (saved.schemaVersion !== 1) throw invalid("Another version wrote it.");
  if (saved.change !== change) throw invalid("It is about another branch.");
  const comments = listOf(saved.comments, "list of comments").map(readComment);
  return {
    lastId: Math.max(
      Number(idOf(saved.lastId, "last id")),
      ...comments.map(({ id }) => Number(id)),
    ),
    comments,
  };
}

function readComment(value: unknown): HostComment {
  const comment = recordOf(value, "comment");
  const author = recordOf(comment.author, "author");
  return {
    id: idOf(comment.id, "id"),
    url: null,
    author: {
      id: nameOf(author.id, "id of the author"),
      name: textOf(author.name, "name of the author"),
      isBot: author.isBot === true,
    },
    body: textOf(comment.body, "text"),
    createdAt: timeOf(comment.createdAt, "time"),
    isEdited: false,
  };
}
