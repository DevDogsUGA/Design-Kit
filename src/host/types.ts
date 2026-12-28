/**
 * The parts of a Git host that the design review uses. A page and a trusted job
 * have different tokens and different trust, so each has an interface of its own.
 * This file and every other one here except `local.ts` runs in a browser.
 */

export const HOST_NAMES = ["github", "gitlab", "local"] as const;
/** The person or the workflow names the host. No code guesses it from a URL. */
export type HostName = (typeof HOST_NAMES)[number];

/**
 * For the page. A part that the host or the token cannot do is absent, so no
 * method does nothing. Every method rejects with a `HostError`.
 */
export interface ReviewClient {
  readonly host: HostName;
  /** `addComment` refuses a longer text before it sends anything. */
  readonly maxCommentLength: number;
  getChange(): Promise<Change>;
  /**
   * The normal comments, oldest first. Comments on a file or a line are not in
   * it, because no review record is in one.
   */
  listComments(): Promise<HostComment[]>;
  /** Absent without a token. The page then shows text to paste. */
  addComment?(body: string): Promise<HostComment>;
  inline?: {
    /** Best first. The caller picks the first one that fits. */
    anchors: readonly AnchorKind[];
    add(at: Anchor, body: string): Promise<InlineComment>;
  };
  threads?: {
    /** `thread` is from an `InlineComment`. */
    reply(thread: string, body: string): Promise<void>;
    resolve(thread: string, resolved: boolean): Promise<void>;
  };
  /** The host's own code review. */
  codeReview?: {
    verdicts: readonly Verdict[];
    submit(verdict: Verdict, body: string, head: string): Promise<void>;
  };
}

/** Used only by the trusted job. Its token never reaches a browser. */
export interface Gatekeeper {
  /** "none" for a bot, whatever its token can do. */
  getRole(person: Person): Promise<Role>;
  /** `head` is null only for uncommitted work, which only the local host has. */
  setGate(head: string | null, gate: Gate): Promise<void>;
  /**
   * The newest state with this name on a commit, or null when it has none. Only
   * GitHub has it, because only its job needs it.
   */
  readGate?(head: string, name: string): Promise<Gate["state"] | null>;
}

export type Role = "none" | "read" | "write" | "admin";
export type AnchorKind = "line" | "line-in-diff" | "file";
export type Verdict = "approve" | "request-changes" | "comment";

export interface Change {
  /** The number of the pull request, the branch, or the commit. */
  id: string;
  url: string | null;
  /** Null for uncommitted work. */
  head: string | null;
  /**
   * The default branch, and its merge base with the head. This holds for a pull
   * request into another branch too.
   */
  base: { branch: string; commit: string };
  /**
   * Null for a local change, because Git's user.name proves nothing. Also null
   * for a deleted account.
   */
  author: Person | null;
  fromFork: boolean;
}

export interface Person {
  /** Stable, unlike the name. GitHub and GitLab use the number of the account. */
  id: string;
  /** The name to sign in with. */
  name: string;
  isBot: boolean;
}

export interface HostComment {
  /** Digits. A newer comment has a higher number. */
  id: string;
  url: string | null;
  /** Null for a deleted account. */
  author: Person | null;
  body: string;
  /** In UTC with milliseconds, so that two times compare as text. */
  createdAt: string;
  /** The host says that someone changed the text. */
  isEdited: boolean;
}

/**
 * An open change that this one stands on, in a stack. Its branch is the target of
 * this one, or of another one below it.
 */
export interface ChangeBelow {
  /** For a text, such as "pull request 12". */
  name: string;
  author: Person | null;
  comments: HostComment[];
}

export interface InlineComment extends HostComment {
  /** For `threads`. Each host has a format of its own. */
  thread: string;
}

/** Without a line, it is the whole file. */
export interface Anchor {
  path: string;
  line?: number;
  /** Default: "new". */
  side?: "old" | "new";
  head: string;
}

export interface Gate {
  name: string;
  state: "pending" | "passed" | "failed";
  /** A host cuts it at its own limit. */
  text: string;
  url?: string;
}

export type HostProblem =
  | {
      kind: "unauthorized" | "forbidden" | "not-found" | "network";
    }
  | {
      kind: "rate-limited";
      /** The host accepts requests again at this time. */
      retryAt: string;
    }
  | { kind: "invalid"; reason: InvalidReason };

/**
 * "pending-review": GitHub takes no comment on a file while the same person has
 * a review that they did not submit. A normal comment still works.
 * "outdated": the change has newer commits, or another branch is checked out.
 */
export type InvalidReason = "pending-review" | "outdated" | "other";

/** Its message never has a token in it, and it has no `cause` that could. */
export class HostError extends Error {
  override readonly name = "HostError";
  readonly problem: HostProblem;
  /** The HTTP status, when the host refused a request. */
  readonly status: number | null;

  constructor(
    problem: HostProblem,
    message: string,
    status: number | null = null,
  ) {
    super(message);
    this.problem = problem;
    this.status = status;
  }
}

export const invalid = (
  message: string,
  reason: InvalidReason = "other",
): HostError => new HostError({ kind: "invalid", reason }, message);
