/**
 * Says whether the design review of a pull request passed. It is one pure
 * function over plain data, and this file runs in a browser too.
 */
import type { ChangeBelow, HostComment, Person, Role } from "../host/types";
import { cutText, sortComments } from "../host/values";
import { type ReadRecord, readRecord, type RecordItem } from "./record";

/** `story` is the path of the story or MDX file from the root. */
export type DecideItem =
  | { story: string; state: "changed" | "added"; hash: string }
  | { story: string; state: "unknown"; reasons: string[] }
  | { story: string; state: "unchanged" | "removed" };

export interface DecideInput {
  items: readonly DecideItem[];
  comments: readonly HostComment[];
  /**
   * The open changes below this one in a stack. An approval there counts here for
   * the same content. Empty when there is none.
   */
  below?: readonly ChangeBelow[];
  /**
   * By the id of the person, for everyone in `listReviewers`. A person who is
   * not in it has no role.
   */
  roles: ReadonlyMap<string, Role>;
  /** Null when nobody knows. Then rule 3 does not apply. */
  author: Person | null;
  settings: GateSettings;
}

/** From `design-kit.json` on the default branch, never from the head. */
export interface GateSettings {
  authorCanApprove: boolean;
}

/**
 * Every text here is on one line and without control characters. It still has
 * names and texts from people, so show it as text and never as HTML or Markdown.
 */
export interface Decision {
  /** A review that is not done waits for a person, so it never fails. */
  state: "passed" | "pending";
  /** At most 140 characters. */
  text: string;
  /** One for each item that the change adds or changes. */
  lines: DecisionLine[];
  /** Records that hold the whole gate back. */
  problems: string[];
  /** They inform and hold nothing back. */
  notes: string[];
}

export interface DecisionLine {
  /** The key of the item, as it is. */
  story: string;
  state: "approved" | "waiting" | "changes-requested" | "unknown";
  /** Whole sentences. */
  reasons: string[];
  /** Only approvals of a change below count for it. */
  isFromBelow?: true;
  /**
   * Who asks for a change to it in a change below, in whole sentences. An
   * approval of this change still counts. Missing when nobody does.
   */
  requestedBelow?: string[];
}

const TEXT_LENGTH = 140;
const NAME_LENGTH = 40;
const COMMENT_LENGTH = 300;
const PATH_LENGTH = 300;

/** A person whose newest record counts, or the reason that nobody can use it. */
interface Review {
  person: Person;
  comment: HostComment;
  read: Exclude<ReadRecord, { kind: "none" }>;
}

/**
 * The people whose role `decide` needs. Everyone else has no record, so a
 * stranger with a normal comment costs no request.
 */
export function listReviewers(comments: readonly HostComment[]): Person[] {
  return readNewest(comments).map(({ person }) => person);
}

export function decide({
  items,
  comments,
  below = [],
  roles,
  author,
  settings,
}: DecideInput): Decision {
  // Rule 1.
  const canReview = ({ person }: Review) => {
    const role = roles.get(person.id);
    return role === "write" || role === "admin";
  };
  const reviews = readNewest(comments).filter(canReview);
  const votes = listVotes(reviews);
  const canApprove = ({ id }: Person) =>
    settings.authorCanApprove || id !== author?.id;
  const lower = below.map((change) => ({
    ...change,
    reviews: readNewest(change.comments).filter(canReview),
  }));
  const carried: Carried = {
    // A request for a change could be in a review that nobody can use.
    blocked: lower.flatMap(({ name, reviews }) =>
      reviews.flatMap((review) => {
        const cause = causeOf(review);
        return cause === null
          ? []
          : [
              `No approval from below counts, because of the review of ${nameOf(review.person)} in ${plainText(name, NAME_LENGTH)}: ${cause}.`,
            ];
      }),
    ),
    votes: lower.flatMap(({ name, author, reviews }) =>
      listVotes(reviews).map((vote) => ({
        ...{ ...vote, change: plainText(name, NAME_LENGTH) },
        // The content can be from either author.
        canApprove:
          canApprove(vote.person) &&
          (settings.authorCanApprove || vote.person.id !== author?.id),
      })),
    ),
  };

  const lines = items.flatMap((item) =>
    item.state === "changed" ||
    item.state === "added" ||
    item.state === "unknown"
      ? [describe(item, votes, canApprove, carried)]
      : [],
  );
  const listed = new Set(lines.map(({ story }) => story));
  const known = new Set(items.map(({ story }) => story));
  const notes = votes.flatMap(({ person, items: marks }) =>
    [...marks.values()].flatMap(({ story, verdict }) => {
      const path = plainText(story, PATH_LENGTH);
      if (verdict === "changes" && !listed.has(story))
        return [
          `${nameOf(person)} asks for a change to ${path}, and this change does not touch it.`,
        ];
      // Someone can mistype a path, or the story file has another name now.
      return known.has(story)
        ? []
        : [`${nameOf(person)} approved ${path}, and there is no such story.`];
    }),
  );
  // Rule 8. It comes before rule 6, because there is nothing to hold back.
  if (lines.length === 0)
    return {
      state: "passed",
      text: "No component changed.",
      lines,
      problems: [],
      notes,
    };

  // Rule 6.
  const blocked = reviews.flatMap((review) => {
    const cause = causeOf(review);
    return cause === null ? [] : [{ ...review, cause }];
  });
  const problems = blocked.map(
    ({ person, read, cause }) =>
      `${againText(person, cause)}${read.kind === "damaged" ? ` ${plainText(read.reason, COMMENT_LENGTH)}` : ""} Until then nothing passes, because a request for a change could be in it.`,
  );
  const waiting = lines.filter(({ state }) => state !== "approved");
  const isDone = waiting.length === 0 && blocked.length === 0;
  const first = blocked[0];
  return {
    state: isDone ? "passed" : "pending",
    text: cutText(
      isDone
        ? `${count(lines.length)} reviewed.`
        : first
          ? againText(first.person, first.cause)
          : describeWaiting(waiting, lines.length, votes),
      TEXT_LENGTH,
    ),
    lines,
    problems,
    notes,
  };
}

/** Rule 2. A normal comment replaces no record. */
function readNewest(comments: readonly HostComment[]): Review[] {
  const newest = new Map<string, Review>();
  for (const comment of sortComments(comments)) {
    const { author: person, body } = comment;
    if (person === null || person.isBot) continue;
    const read = readRecord(body);
    if (read.kind !== "none") newest.set(person.id, { person, comment, read });
  }
  return [...newest.values()];
}

interface Vote {
  person: Person;
  items: ReadonlyMap<string, RecordItem>;
}

/** What the reviews of the changes below say. */
interface Carried {
  /** Why no approval there counts. */
  blocked: string[];
  votes: (Vote & { change: string; canApprove: boolean })[];
}

const listVotes = (reviews: readonly Review[]): Vote[] =>
  reviews.flatMap(({ person, comment, read }) =>
    read.kind === "record" && !comment.isEdited
      ? [{ person, items: new Map(read.record.items.map((i) => [i.story, i])) }]
      : [],
  );

/**
 * Who approved the same content below. A request for a change to the component
 * there holds these approvals back, whoever is right. It does not hold back an
 * approval of this change, so `requests` then only informs.
 */
function readBelow(
  { story, hash }: { story: string; hash: string },
  { blocked, votes }: Carried,
): { approvals: string[]; reasons: string[]; requests: string[] } {
  const all = votes.flatMap(({ items, ...vote }) => {
    const mark = items.get(story);
    return mark ? [{ ...vote, mark }] : [];
  });
  const same = all.filter(
    ({ mark }) => mark.verdict === "approved" && mark.hash === hash,
  );
  const valid = same.filter(({ canApprove }) => canApprove);
  const requests = all
    .filter(({ mark }) => mark.verdict === "changes")
    .map(
      ({ person, change }) =>
        `${nameOf(person)} asks for a change to it in ${change}.`,
    );
  // The request can have replaced the approval of the same person.
  if (same.length === 0) return { approvals: [], reasons: [], requests };
  const reasons = [
    ...(requests.length > 0 ? ["So no approval from below counts."] : []),
    ...blocked,
  ];
  if (reasons.length > 0) return { approvals: [], reasons, requests };
  return valid.length > 0
    ? {
        approvals: valid.map(
          ({ person, change }) => `${nameOf(person)} approved it in ${change}.`,
        ),
        ...{ reasons: [], requests },
      }
    : {
        ...{ approvals: [], requests },
        reasons: same.map(
          ({ person, change }) =>
            `${nameOf(person)} approved it in ${change}, and is an author in this stack. Another person with write access has to approve it.`,
        ),
      };
}

/** Rules 3, 4, 5 and 7 for one item. */
function describe(
  item: Extract<DecideItem, { state: "changed" | "added" | "unknown" }>,
  votes: readonly Vote[],
  canApprove: (person: Person) => boolean,
  carried: Carried,
): DecisionLine {
  const { story } = item;
  const requests: string[] = [];
  const approvals: { person: Person; hash: string }[] = [];
  for (const { person, items } of votes) {
    const mark = items.get(story);
    if (mark?.verdict === "changes") {
      const name = nameOf(person);
      const texts = mark.comments.map(({ text, variation }) =>
        endSentence(
          plainText(
            variation === undefined ? text : `${text} (${variation})`,
            COMMENT_LENGTH,
          ),
        ),
      );
      requests.push(
        `${name} asks for a change${texts.length > 0 ? `: ${texts.join(" ")}` : "."} After the change, ${name} has to post a new review.`,
      );
    } else if (mark) approvals.push({ person, hash: mark.hash });
  }

  if (item.state === "unknown") {
    const reasons = item.reasons.map((reason) =>
      endSentence(plainText(reason, COMMENT_LENGTH)),
    );
    return { story, state: "unknown", reasons: [...reasons, ...requests] };
  }
  const lower = readBelow(item, carried);
  const known = {
    story,
    ...(lower.requests.length > 0 && { requestedBelow: lower.requests }),
  };
  if (requests.length > 0)
    return { ...known, state: "changes-requested", reasons: requests };

  const current = approvals.filter(({ hash }) => hash === item.hash);
  const valid = current.filter(({ person }) => canApprove(person));
  if (valid.length > 0)
    return {
      ...known,
      state: "approved",
      reasons: [
        ...valid.map(({ person }) => `${nameOf(person)} approved it.`),
        // A person can have approved it here without knowing of the request.
        ...lower.requests,
      ],
    };
  if (lower.approvals.length > 0)
    return {
      ...known,
      state: "approved",
      reasons: lower.approvals,
      isFromBelow: true,
    };
  const reasons = [
    ...lower.reasons,
    ...current.map(
      ({ person }) =>
        `${nameOf(person)} is the author, so their own approval does not count. Another person with write access has to approve it.`,
    ),
    ...approvals
      .filter(({ hash }) => hash !== item.hash)
      .map(
        ({ person }) =>
          `${nameOf(person)} approved another version. Someone has to review this one.`,
      ),
  ];
  return {
    ...known,
    state: "waiting",
    reasons: [
      ...lower.requests,
      ...(reasons.length > 0
        ? reasons
        : ["Nobody with write access has approved this version."]),
    ],
  };
}

/** Why a record approves nothing and holds the gate back. Null for a good one. */
function causeOf({ comment, read }: Review): string | null {
  if (comment.isEdited) return "it was edited";
  if (read.kind === "damaged") return "it is damaged";
  if (read.kind === "unknown-version") return `it has version ${read.version}`;
  return null;
}

const againText = (person: Person, cause: string): string =>
  `${nameOf(person)} has to post the review again or delete it, because ${cause}.`;

function describeWaiting(
  waiting: readonly DecisionLine[],
  total: number,
  votes: readonly Vote[],
): string {
  const refused = waiting.find(({ state }) => state === "changes-requested");
  if (refused) {
    const critic = votes.find(
      ({ items }) => items.get(refused.story)?.verdict === "changes",
    );
    const name = critic ? nameOf(critic.person) : "someone";
    const rest =
      waiting.length > 1 ? ` ${waiting.length} of ${count(total)} wait.` : "";
    return `${titleOf(refused.story)} needs a change, says ${name}.${rest}`;
  }
  const unknown = waiting.find(({ state }) => state === "unknown");
  if (unknown)
    return `Design-Kit cannot check ${titleOf(unknown.story)}. See the details.`;
  return `${waiting.length} of ${count(total)} ${waiting.length === 1 ? "waits" : "wait"} for a design review.`;
}

const count = (total: number): string =>
  `${total} ${total === 1 ? "component" : "components"}`;

const nameOf = ({ name }: Person): string =>
  plainText(name, NAME_LENGTH) || "Someone";

/** The name of the story file, because nobody ran the code that has the title. */
function titleOf(story: string): string {
  const file = story.split("/").at(-1) ?? story;
  // The item of an app whose settings nobody can read.
  if (file === "design-kit.json") return file;
  return (
    plainText(file.replace(/(\.stories)?\.[^.]+$/, ""), NAME_LENGTH) || "a file"
  );
}

const endSentence = (text: string): string =>
  /[.!?…]$/.test(text) ? text : `${text}.`;

/**
 * One line without the characters that change a terminal or the direction of the
 * text.
 */
export const plainText = (text: string, longest: number): string =>
  cutText(text.replace(/[\p{Cc}\p{Cf}]+/gu, " "), longest);
