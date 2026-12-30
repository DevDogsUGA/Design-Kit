/**
 * What an action changes. Every function returns a new saved review and reads no
 * file. `approve` and `withdraw` are not here, because they change files.
 */
import { isDeepStrictEqual } from "node:util";
import { type FileChange, followChanges } from "./approval-file";
import {
  isSameChoice,
  normalizeChoice,
  questionOf,
  renameInQuestion,
} from "./choices";
import type { Author, CommentAction, Severity } from "./comments";
import {
  canWaive,
  type Choice,
  type Decision,
  type RequestedChange,
  type StudioAction,
  UNCHECKED,
  type VariationKey,
} from "./contract";
import { renameInEvents } from "./events";
import { type FileList, nameOfList } from "./file-list";
import type { ReviewItem } from "./items";
import { rememberMove, settleEarlierMoves } from "./moves";
import { forgetAsked, keepPlay } from "./play-answers";
import { DEVICE_IDS, isSameSize, isThemed } from "./project";
import {
  isAboutNow,
  isWaived,
  type Progress,
  type Review,
  type SavedReview,
  type Stamp,
  timeOf,
} from "./rules";
import {
  addComment,
  addressComment,
  addReply,
  askedIn,
  deleteComment,
  editComment,
  nameComments,
  renameInComment,
  resolveComment,
  type SavedComment,
  sendComments,
  versionOf,
} from "./threads";
import {
  isDevice,
  isRecord,
  MAX_COMMENT_LENGTH,
  own,
  readChoice,
  readCommentText,
  readElement,
  readId,
  readIssue,
  readList,
  readPlace,
  readSeverity,
  readVariationKey,
} from "./values";

/** An agent says that a sent change is in the code. */
export interface AddressAction {
  type: "mark-addressed";
  decision: string;
  /** What the agent did, for the reviewer. */
  text: string;
  /** From the change, when the agent read the change. An old one is refused. */
  version?: string;
}

/** What only agents do. No route of the studio accepts these. */
export type AgentAction =
  | AddressAction
  | {
      type: "address-comment";
      comment: string;
      text: string;
      /** From `askedIn`, when the agent read the comment. */
      version?: string;
    }
  /** About the whole item, because an agent has no preview to point at. */
  | {
      type: "report-comment";
      item: string;
      text: string;
      severity: Severity;
    };

export type BookAction = StudioAction | AgentAction;
export type SavedAction = Exclude<BookAction, { type: "approve" | "withdraw" }>;

export type Actor =
  | {
      role: "reviewer";
      /** Git's user.name, when it has one. */
      name?: string;
    }
  | { role: "agent"; name: string };

export const authorOf = (actor: Actor): Author => ({
  role: actor.role === "agent" ? "agent" : "human",
  name: actor.name ?? "Reviewer",
});

/**
 * The only place that decides who may do what. Returns the reason for a refusal.
 * An agent can write and answer comments, and say that something is fixed. It
 * cannot report checks, because an empty report would hide a failure as a waiver
 * does.
 */
export function refuseActor(actor: Actor, action: BookAction): string | null {
  switch (action.type) {
    case "mark-addressed":
      return actor.role === "agent"
        ? null
        : "Only an agent reports a change. The reviewer confirms it.";
    case "address-comment":
      return actor.role === "agent"
        ? null
        : "Only an agent reports a fix. The reviewer resolves the comment.";
    case "report-comment":
      return actor.role === "agent"
        ? null
        : "Only an agent uses this. The reviewer comments in the studio.";
    case "reply":
      return null;
    case "decide":
    case "confirm-change":
    case "mark-variations":
    case "report-checks":
    case "waive":
    case "approve":
    case "withdraw":
    case "add-comment":
    case "edit-comment":
    case "delete-comment":
    case "resolve-comment":
    case "send-feedback":
      return actor.role === "reviewer"
        ? null
        : "Only the reviewer can do this. Ask them to do it in the studio.";
  }
}

export type ActionChange =
  { ok: true; saved: SavedReview } | { ok: false; error: string };

const refuse = (error: string): ActionChange => ({ ok: false, error });
const accept = (saved: SavedReview): ActionChange => ({ ok: true, saved });

/** Ids of the items whose review an action can change. */
export function affectedItems(
  { graph, decision }: Review,
  action: SavedAction,
): Set<string> {
  switch (action.type) {
    case "decide":
    case "confirm-change":
    case "mark-addressed":
      return graph.withUsers(decision(action.decision)?.items ?? []);
    case "waive":
      // It can end or bring back the approval of the item.
      return graph.withUsers([action.item]);
    case "mark-variations":
    case "report-checks":
      return new Set([action.item]);
    case "add-comment":
    case "edit-comment":
    case "delete-comment":
    case "reply":
    case "resolve-comment":
    case "send-feedback":
    case "address-comment":
    case "report-comment":
      // A comment is never lost. The last check of the approval finds it, or it
      // opens the item again right after the approval.
      return new Set();
  }
}

/** True when the action says what somebody saw in a preview. */
export const dependsOnPreviews = (action: BookAction): boolean =>
  (action.type === "report-checks" && !isTakingBackChecks(action)) ||
  action.type === "approve" ||
  (action.type === "mark-variations" && action.isApproved);

/** True when every reported variation only opens its checks again. */
const isTakingBackChecks = (
  action: Extract<BookAction, { type: "report-checks" }>,
): boolean =>
  action.results.length > 0 &&
  action.results.every(
    ({ issues }) =>
      issues.length > 0 && issues.every(({ rule }) => rule === UNCHECKED),
  );

/**
 * Returns the same saved review when the action changes nothing. `lists` has the
 * files behind the previews of the item, when the review follows them.
 */
export function applyAction(
  review: Review,
  action: SavedAction,
  actor: Actor,
  now: number,
  lists?: readonly FileList[],
): ActionChange {
  // A file can still change after the review was read. Then the answer is saved
  // for the old source, and does not count for the new one.
  if ("source" in action && action.type !== "add-comment") {
    const item = review.item(action.item);
    if (item && action.source !== review.review(item.id).source)
      return refuse(changedText(item));
  }
  if (
    "version" in action &&
    "decision" in action &&
    action.type !== "mark-addressed"
  ) {
    const now = review.decisions.find(({ id }) => id === action.decision);
    if (now && action.version !== now.version) return refuse(changedText(now));
  }
  switch (action.type) {
    case "decide":
      return decide(review, action.decision, action.choice, now);
    case "confirm-change":
      return confirmChange(review, action.decision, action.isDone, now);
    case "mark-addressed":
      return markAddressed(review, action, actor, now);
    case "mark-variations":
      return markVariations(review, action, now, lists);
    case "report-checks":
      return reportChecks(review, action, lists);
    case "waive":
      return waive(review, action, now);
    case "send-feedback":
      return sendFeedback(review, action, now);
    case "add-comment":
    case "edit-comment":
    case "delete-comment":
    case "reply":
    case "resolve-comment":
    case "address-comment":
    case "report-comment":
      return changeComments(review, action, authorOf(actor), now);
  }
}

// ---- Comments

function changeComments(
  review: Review,
  action:
    | Exclude<CommentAction, { type: "send-feedback" }>
    | Exclude<AgentAction, AddressAction>,
  by: Author,
  now: number,
): ActionChange {
  const { saved } = review;
  if (action.type === "add-comment") {
    const { item, place, element, text, severity, source } = action;
    const settled = settleEarlierMoves(action.earlierMoves);
    if ("error" in settled)
      return refuse(`${settled.error} Pick the element again.`);
    // The item can be gone since the click. Its comment stays.
    const isAboutOldCode =
      item !== null &&
      (!review.item(item) || review.review(item).source !== source);
    return answer(
      addComment(
        saved,
        {
          ...{ item, place, element, text, severity, isAboutOldCode },
          ...settled,
        },
        by,
        now,
      ),
    );
  }
  if (action.type === "report-comment") {
    const { item, text, severity } = action;
    if (!review.item(item)) return refuse(`There is no item "${item}".`);
    const settled = settleEarlierMoves(review.review(item).earlierMoves);
    if ("error" in settled)
      return refuse(`${settled.error} Then report the comment again.`);
    const about = {
      ...{ place: null, element: null, isAboutOldCode: false },
      ...settled,
    };
    return answer(
      addComment(saved, { item, text, severity, ...about }, by, now),
    );
  }
  const comment = findComment(saved, action.comment);
  // An unsent one is private, so an agent gets the same answer as for a wrong id.
  if (!comment || (by.role === "agent" && !comment.isSent))
    return refuse(NO_COMMENT);
  const isOld =
    action.type === "address-comment"
      ? action.version !== undefined && action.version !== askedIn(comment)
      : action.type === "reply"
        ? action.isSent === false && comment.isSent
        : action.version !== versionOf(comment);
  if (isOld)
    return refuse(
      by.role === "agent"
        ? `Comment ${comment.number} changed after you read it. Call ${comment.item === null ? "list_work" : "get_item"} again.`
        : changedCommentText(comment),
    );
  switch (action.type) {
    case "edit-comment":
      return answer(editComment(saved, comment, action));
    case "delete-comment":
      return accept(deleteComment(saved, comment.id));
    case "reply":
      return answer(addReply(saved, comment, action.text, by, now));
    case "address-comment":
      return answer(addressComment(saved, comment, action.text, by, now));
    case "resolve-comment":
      return accept(resolveComment(saved, comment, action.isResolved));
  }
}

const answer = (result: SavedReview | { error: string }): ActionChange =>
  "error" in result ? refuse(result.error) : accept(result);

const findComment = ({ comments }: SavedReview, id: string) =>
  comments.find((comment) => comment.id === id);

const NO_COMMENT = "There is no comment with this id.";
const changedCommentText = ({ number }: SavedComment) =>
  `Comment ${number} changed after you opened it. Look at it again.`;

/** Everything goes, or nothing. */
function sendFeedback(
  review: Review,
  { comments, changes }: Extract<SavedAction, { type: "send-feedback" }>,
  now: number,
): ActionChange {
  for (const { comment: id, version } of comments) {
    const comment = findComment(review.saved, id);
    if (!comment) return refuse(NO_COMMENT);
    if (version !== versionOf(comment))
      return refuse(changedCommentText(comment));
  }
  const sent = sendChanges(review, changes, now);
  if (!sent.ok || comments.length === 0) return sent;
  const ids = new Set(comments.map(({ comment }) => comment));
  return accept(sendComments(sent.saved, ids));
}

// ---- Decisions and their changes

function decide(
  review: Review,
  id: string,
  asked: Choice | null,
  now: number,
): ActionChange {
  const decision = review.decision(id);
  if (!decision) return refuse(`There is no decision "${id}".`);
  let choice: Choice | null = null;
  if (asked) {
    const result = normalizeChoice(asked, decision, review.facts.designs);
    if ("error" in result) return refuse(result.error);
    choice = result.choice;
  }
  if (isSameChoice(review.progress(decision).choice, choice))
    return accept(review.saved);
  const ended = endApprovals(
    review,
    decision.items,
    `The decision ${decision.name} changed`,
  );
  return accept(
    withProgress(review, ended, decision, now, {
      choice,
      isSent: false,
      addressed: null,
      isDone: false,
    }),
  );
}

function sendChanges(
  review: Review,
  changes: Extract<SavedAction, { type: "send-feedback" }>["changes"],
  now: number,
): ActionChange {
  let { saved } = review;
  for (const { decision: id, version } of changes) {
    const change = findChange(review, id);
    if ("error" in change) return refuse(change.error);
    if (review.decisions.find((other) => other.id === id)?.version !== version)
      return refuse(changedText(change));
    if (change.state === "draft")
      saved = withProgress(review, saved, change.about, now, {
        ...change.progress,
        isSent: true,
      });
  }
  return accept(saved);
}

function confirmChange(
  review: Review,
  id: string,
  isDone: boolean,
  now: number,
): ActionChange {
  const change = findChange(review, id);
  if ("error" in change) return refuse(change.error);
  const { state, name, items, progress, about } = change;
  if (isDone) {
    if (state === "done") return accept(review.saved);
    // The reviewer already saw what an agent reported. Without a report, this
    // is the first time that the code counts as built.
    const saved =
      state === "addressed"
        ? review.saved
        : endApprovals(review, items, `${name} was built`);
    return accept(
      withProgress(review, saved, about, now, {
        ...progress,
        isSent: true,
        isDone: true,
      }),
    );
  }
  if (state === "draft")
    return refuse(`Send the change for ${name} before you ask for it again.`);
  if (state === "sent") return accept(review.saved);
  return accept(
    withProgress(
      review,
      endApprovals(review, items, `The change for ${name} was sent back`),
      about,
      now,
      { ...progress, addressed: null, isDone: false },
    ),
  );
}

function markAddressed(
  review: Review,
  { decision: id, text, version }: AddressAction,
  actor: Actor,
  now: number,
): ActionChange {
  const change = findChange(review, id);
  // A draft is private, so an agent gets the same answer as for a wrong id.
  if ("error" in change || change.state === "draft")
    return refuse(`No sent change has the id "${id}".`);
  const { state, name, items, progress, about } = change;
  if (state === "done")
    return refuse(`The reviewer already confirmed the change for ${name}.`);
  if (version !== undefined && version !== change.version)
    return refuse(
      `The change for ${name} is another one now. Call get_item again.`,
    );
  const by = actor.role === "agent" ? actor.name : "Reviewer";
  // A second report changes only the text. Changed source drops approvals.
  const saved =
    state === "addressed"
      ? review.saved
      : endApprovals(review, items, `${name} was built`);
  return accept(
    withProgress(review, saved, about, now, {
      ...progress,
      addressed: { by, text, at: now },
    }),
  );
}

function findChange(
  review: Review,
  id: string,
):
  | (RequestedChange & { progress: Answer; about: Decision })
  | { error: string } {
  const decision = review.decision(id);
  if (!decision) return { error: `There is no decision "${id}".` };
  const change = review.changes.find((other) => other.decision === id);
  if (!change) return { error: `Settle the decision ${decision.name} first.` };
  return { ...change, progress: review.progress(decision), about: decision };
}

type Answer = Omit<Progress, "question" | "at">;

/** Saves an answer to the decision as the file words it now. */
function withProgress(
  { facts }: Review,
  saved: SavedReview,
  decision: Decision,
  now: number,
  { choice, isSent, addressed, isDone }: Answer,
): SavedReview {
  // A clock can be behind the one that wrote an approval file. The newer answer
  // counts, and this one is newer.
  const recorded = Object.values(facts.approvals)
    .filter(({ decisions }) =>
      decisions.some((other) => other.id === decision.id),
    )
    .map(timeOf);
  return {
    ...saved,
    decisions: {
      ...saved.decisions,
      [decision.id]: {
        question: questionOf(decision, facts.designs),
        choice,
        isSent,
        addressed,
        isDone,
        at: Math.max(now, ...recorded.map((at) => at + 1)),
      },
    },
  };
}

/** Ends the approvals of the items and of every item that uses them. */
function endApprovals(
  { facts, graph, saved }: Review,
  items: readonly string[],
  reason: string,
): SavedReview {
  const affected = graph.withUsers(items);
  return {
    ...saved,
    approved: Object.fromEntries(
      Object.entries(saved.approved).filter(([id]) => !affected.has(id)),
    ),
    ended: {
      ...saved.ended,
      ...Object.fromEntries(
        [...affected].flatMap((id) => {
          const approval = own(facts.approvals, id);
          return approval
            ? [[id, { approvedAt: approval.approvedAt, reason }]]
            : [];
        }),
      ),
    },
  };
}

// ---- Variations and checks

function markVariations(
  review: Review,
  {
    item: id,
    variations,
    isApproved,
  }: Extract<SavedAction, { type: "mark-variations" }>,
  now: number,
  lists: readonly FileList[] | undefined,
): ActionChange {
  const found = findVariations(review, id, variations);
  if ("error" in found) return refuse(found.error);
  // An open comment suspends the mark of a variation, and stops a new one.
  const commentsOn = (key: VariationKey) =>
    isApproved ? review.commentsOn(id, key.split("/")[0] ?? "") : [];
  const allowed = variations.filter((key) => commentsOn(key).length === 0);
  if (variations.length > 0 && allowed.length === 0) {
    const open = new Set(variations.flatMap(commentsOn));
    return refuse(`Resolve ${nameComments([...open])} first.`);
  }
  if (review.isCovered(id))
    return isApproved ? accept(review.saved) : refuse(lockedText(found.item));
  const approved = new Set(review.approvedVariations(id));
  for (const key of allowed) {
    if (isApproved) approved.add(key);
    else approved.delete(key);
  }
  const before = own(review.saved.approved, id);
  const noted = noteLists(
    review.saved,
    before && isAboutNow(review.facts, id, before) ? before : null,
    lists,
  );
  return accept({
    ...noted.saved,
    approved: {
      ...review.saved.approved,
      [id]: {
        source: own(review.facts.sources, id)?.source ?? "",
        devices: review.facts.devices,
        ...noted.stamp,
        isThemed: isThemed(review.facts),
        variations: [...approved],
        at: after(review, id, now),
      },
    },
  });
}

function reportChecks(
  review: Review,
  { item: id, results }: Extract<SavedAction, { type: "report-checks" }>,
  lists: readonly FileList[] | undefined,
): ActionChange {
  const found = findVariations(
    review,
    id,
    results.map(({ variation }) => variation),
  );
  if ("error" in found) return refuse(found.error);
  const source = own(review.facts.sources, id)?.source ?? "";
  const { devices } = review.facts;
  const saved = own(review.saved.checks, id);
  const before =
    saved &&
    isAboutNow(review.facts, id, saved) &&
    saved.isThemed === isThemed(review.facts)
      ? saved
      : null;
  const noted = noteLists(review.saved, before, lists);
  const known = before ? keepSizes(before, devices) : {};
  return accept({
    ...noted.saved,
    checks: {
      ...review.saved.checks,
      [id]: {
        source,
        devices,
        ...noted.stamp,
        isThemed: isThemed(review.facts),
        results: {
          ...known,
          ...Object.fromEntries(
            results.map((result) => [
              result.variation,
              keepPlay(own(known, result.variation) ?? [], result),
            ]),
          ),
        },
        plays: before
          ? forgetAsked(
              keepSizes({ ...before, results: before.plays ?? {} }, devices),
              results,
            )
          : {},
      },
    },
  });
}

/**
 * Saves the lists of an entry. The results of `before` stay in it, so their
 * lists stay too. All of them are about the files of now, so a list whose files
 * another one has too says nothing more.
 */
function noteLists(
  saved: SavedReview,
  before: Stamp | null,
  lists: readonly FileList[] | undefined,
): { saved: SavedReview; stamp: Pick<Stamp, "lists"> } {
  if (lists === undefined) return { saved, stamp: {} };
  const found = new Map(lists.map((list) => [nameOfList(list), list]));
  for (const name of before?.lists ?? []) {
    const list = own(saved.lists, name);
    if (list) found.set(name, list);
  }
  const isPartOf = (one: FileList, other: FileList) =>
    Object.entries(one).every(([path, hash]) => own(other, path) === hash);
  const kept = [...found].filter(
    ([name, list]) =>
      ![...found].some(
        ([other, files]) => other !== name && isPartOf(list, files),
      ),
  );
  return {
    saved: { ...saved, lists: { ...saved.lists, ...Object.fromEntries(kept) } },
    stamp: { lists: kept.map(([name]) => name) },
  };
}

/** Leaves out the lists that no entry names any more. */
export function dropUnusedLists(saved: SavedReview): SavedReview {
  const used = new Set(
    [...Object.values(saved.approved), ...Object.values(saved.checks)].flatMap(
      ({ lists = [] }) => lists,
    ),
  );
  const entries = Object.entries(saved.lists);
  const kept = entries.filter(([name]) => used.has(name));
  return kept.length === entries.length
    ? saved
    : { ...saved, lists: Object.fromEntries(kept) };
}

/** The results of devices whose preview still has the same size. */
function keepSizes<T>(
  before: Stamp & { results: Record<string, T> },
  devices: Stamp["devices"],
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(before.results).filter(([key]) => {
      const device = key.split("/")[1];
      return (
        isDevice(device) && isSameSize(before.devices[device], devices[device])
      );
    }),
  );
}

function waive(
  review: Review,
  {
    item: id,
    story,
    rule,
    isWaived: isAccepted,
  }: Extract<SavedAction, { type: "waive" }>,
  now: number,
): ActionChange {
  const item = review.item(id);
  if (!item) return refuse(`There is no item "${id}".`);
  if (!item.stories.some(({ slug }) => slug === story))
    return refuse(`${item.name} has no story "${story}".`);
  if (isAccepted && !canWaive(rule))
    return refuse(
      rule === "error"
        ? "A story that did not render shows nothing to approve. Fix the story, then run its checks again."
        : "Nobody knows yet what this check finds. Run the checks again.",
    );
  const rules = review.waivers(id);
  if (isWaived(rules, story, rule) === isAccepted) return accept(review.saved);
  if (review.isCovered(id) && !canWaiveAfterApproval())
    return refuse(lockedText(item));
  return accept({
    ...review.saved,
    waived: {
      ...review.saved.waived,
      [id]: {
        rules: isAccepted
          ? [...rules, { story, rule }]
          : rules.filter(
              (other) => other.story !== story || other.rule !== rule,
            ),
        at: after(review, id, now),
      },
    },
  });

  /**
   * A check that fails later suspends the approval, and a waiver ends that. The
   * approval file does not have this waiver, so it can go again.
   */
  function canWaiveAfterApproval(): boolean {
    if (!isAccepted) return review.canUndoWaiver(id, story, rule);
    return review
      .review(id)
      .variations.some(
        (variation) =>
          variation.story === story &&
          variation.issues?.some((issue) => issue.rule === rule),
      );
  }
}

function findVariations(
  review: Review,
  id: string,
  keys: readonly VariationKey[],
): { item: ReviewItem } | { error: string } {
  const item = review.item(id);
  if (!item) return { error: `There is no item "${id}".` };
  const { variations } = review.review(id);
  if (variations.length === 0)
    return {
      error: `${item.name} has no variations yet. They need every decision settled and every change built.`,
    };
  const unknown = keys.find(
    (key) => !variations.some((other) => other.key === key),
  );
  return unknown === undefined
    ? { item }
    : { error: `${item.name} has no variation "${unknown}".` };
}

export const changedText = ({ name }: { name: string }) =>
  `${name} changed after you opened it. Look at it again.`;

const lockedText = ({ name }: ReviewItem) =>
  `${name} has an approval. Withdraw it before you change its review.`;

/** A time that is later than the item's approval file. */
function after({ facts }: Review, id: string, now: number): number {
  const approval = own(facts.approvals, id);
  return approval ? Math.max(now, timeOf(approval) + 1) : now;
}

// ---- Approval files that change

/**
 * Copies what the approval file says into the saved review. Without that,
 * withdrawing it in a fresh clone would also forget the reviewer's decisions.
 */
export function keepApproval(
  review: Review,
  id: string,
  now: number,
  lists?: readonly FileList[],
): SavedReview {
  const noted = noteLists(review.saved, null, lists);
  let { saved } = noted;
  for (const decision of review.facts.decisions) {
    if (!decision.items.includes(id)) continue;
    const progress = review.progress(decision);
    if (progress.choice)
      saved = withProgress(review, saved, decision, now, progress);
  }
  const time = after(review, id, now);
  return {
    ...saved,
    approved: {
      ...saved.approved,
      [id]: {
        source: own(review.facts.sources, id)?.source ?? "",
        devices: review.facts.devices,
        ...noted.stamp,
        isThemed: isThemed(review.facts),
        variations: review.approvedVariations(id),
        at: time,
      },
    },
    waived: {
      ...saved.waived,
      [id]: { rules: review.waivers(id), at: time },
    },
    moves: rememberMove(saved.moves, own(review.facts.approvals, id)),
  };
}

/**
 * A promoted draft can get another id. Its entries move with it. `waiting` has
 * the ids of comments that are about another draft with the same id.
 */
export function renameItem(
  saved: SavedReview,
  from: string,
  to: string,
  waiting: ReadonlySet<string> = new Set(),
): SavedReview {
  const move = <T>(record: Record<string, T>): Record<string, T> => {
    const entry = own(record, from);
    if (entry === undefined || from === to) return record;
    const { [from]: _, ...rest } = record;
    return { ...rest, [to]: entry };
  };
  return {
    ...saved,
    comments: saved.comments.map((comment) =>
      waiting.has(comment.id) ? comment : renameInComment(comment, from, to),
    ),
    ...renameInEvents(saved, from, to, waiting),
    decisions: Object.fromEntries(
      Object.entries(saved.decisions).map(([id, { question, ...progress }]) => [
        id,
        { ...progress, question: renameInQuestion(question, from, to) },
      ]),
    ),
    approved: move(saved.approved),
    checks: move(saved.checks),
    waived: move(saved.waived),
    ended: move(saved.ended),
  };
}

/** `ItemFacts.source` before and after a move. */
export interface MovedSource {
  from: string;
  to: string;
}

/** Lets the entries of an item count for its source after a move. */
export function moveSources(
  saved: SavedReview,
  moved: Record<string, MovedSource>,
): SavedReview {
  const move = <T extends Stamp>(
    record: Record<string, T>,
  ): Record<string, T> =>
    Object.fromEntries(
      Object.entries(record).map(([id, entry]) => {
        const change = own(moved, id);
        return change && entry.source === change.from
          ? [id, { ...entry, source: change.to }]
          : [id, entry];
      }),
    );
  return {
    ...saved,
    approved: move(saved.approved),
    checks: move(saved.checks),
  };
}

/** The same for the other files behind the entries, after files moved. */
export function moveLists(
  saved: SavedReview,
  changes: readonly FileChange[],
): SavedReview {
  const names = new Map<string, string>();
  const lists: SavedReview["lists"] = {};
  for (const [name, list] of Object.entries(saved.lists)) {
    const next = followChanges(list, changes);
    const nextName = isDeepStrictEqual(next, list) ? name : nameOfList(next);
    names.set(name, nextName);
    lists[nextName] = next;
  }
  const move = <T extends Stamp>(
    record: Record<string, T>,
  ): Record<string, T> =>
    Object.fromEntries(
      Object.entries(record).map(([id, entry]) => [
        id,
        entry.lists
          ? {
              ...entry,
              lists: entry.lists.map((name) => names.get(name) ?? name),
            }
          : entry,
      ]),
    );
  return {
    ...saved,
    lists,
    approved: move(saved.approved),
    checks: move(saved.checks),
  };
}

// ---- Untrusted actions

const MAX_VARIATIONS = 5000;
const MAX_ISSUES = 1000;
/** A count that no valid action reaches, so a large body stops early. */
const MAX_DECISIONS = 1000;
const MAX_SENT = 5000;
const MAX_MOVES = 1000;

export type ParsedAction =
  { ok: true; action: StudioAction } | { ok: false; error: string };

class InvalidAction extends Error {}

/** Checks the body of a request field by field. Unknown fields are dropped. */
export function parseAction(body: unknown): ParsedAction {
  try {
    return { ok: true, action: readAction(body) };
  } catch (error) {
    if (error instanceof InvalidAction)
      return { ok: false, error: error.message };
    throw error;
  }
}

function readAction(body: unknown): StudioAction {
  if (!isRecord(body)) throw new InvalidAction("The action must be an object.");
  const field = <T>(
    name: string,
    read: (value: unknown) => T | null,
    what: string,
  ): T => {
    const value = read(body[name]);
    if (value === null) throw new InvalidAction(`"${name}" must be ${what}.`);
    return value;
  };
  const id = (name: string) => field(name, readId, "an id");
  const flag = (name: string) =>
    field(
      name,
      (value) => (typeof value === "boolean" ? value : null),
      "true or false",
    );

  const source = () =>
    field("source", readId, "the source of the item on screen");
  const version = () =>
    field("version", readId, "the version of the decision on screen");
  const seen = () => field("version", readId, "the version on screen");
  /** Null stays null, and every other value must be right. */
  const orNull = <T>(name: string, read: () => T): T | null =>
    body[name] === null ? null : read();
  const text = () =>
    field(
      "text",
      readCommentText,
      `a text of at most ${MAX_COMMENT_LENGTH} characters`,
    );
  const severity = () =>
    field("severity", readSeverity, '"blocking" or "suggestion"');

  const seenChanges = () =>
    field(
      "changes",
      (value) => atMost(readList(value, readSeenChange), MAX_DECISIONS),
      "a list of decisions with the version on screen",
    );

  switch (body.type) {
    case "add-comment":
      return {
        type: "add-comment",
        item: orNull("item", () => id("item")),
        place: field("place", readPlace, "the place of the comment"),
        element: orNull("element", () =>
          field("element", readElement, "an element or null"),
        ),
        text: text(),
        severity: severity(),
        source: orNull("source", source),
        earlierMoves: field(
          "earlierMoves",
          (value) => atMost(readList(value, readId), MAX_MOVES),
          "the earlierMoves of the item on screen",
        ),
      };
    case "edit-comment":
      return {
        type: "edit-comment",
        comment: id("comment"),
        version: seen(),
        text: text(),
        severity: severity(),
      };
    case "delete-comment":
      return {
        type: "delete-comment",
        comment: id("comment"),
        version: seen(),
      };
    case "reply":
      return {
        type: "reply",
        comment: id("comment"),
        text: text(),
        isSent: flag("isSent"),
      };
    case "resolve-comment":
      return {
        type: "resolve-comment",
        comment: id("comment"),
        version: seen(),
        isResolved: flag("isResolved"),
      };
    case "send-feedback":
      return {
        type: "send-feedback",
        comments: field(
          "comments",
          (value) => atMost(readList(value, readSeenComment), MAX_SENT),
          "a list of comments with the version on screen",
        ),
        changes: seenChanges(),
      };
    case "decide":
      return {
        type: "decide",
        decision: id("decision"),
        version: version(),
        choice:
          body.choice === null
            ? null
            : field("choice", readChoice, "a choice or null"),
      };
    case "confirm-change":
      return {
        type: "confirm-change",
        decision: id("decision"),
        version: version(),
        isDone: flag("isDone"),
      };
    case "mark-variations":
      return {
        type: "mark-variations",
        item: id("item"),
        source: source(),
        variations: field(
          "variations",
          (value) => atMost(readList(value, readVariationKey), MAX_VARIATIONS),
          `a list of variations such as "default/${DEVICE_IDS[0]}/dark"`,
        ),
        isApproved: flag("isApproved"),
      };
    case "report-checks":
      return {
        type: "report-checks",
        item: id("item"),
        source: source(),
        results: field(
          "results",
          (value) => atMost(readList(value, readResult), MAX_VARIATIONS),
          "a list of variations with their issues",
        ),
      };
    case "waive":
      return {
        type: "waive",
        item: id("item"),
        source: source(),
        story: id("story"),
        rule: id("rule"),
        isWaived: flag("isWaived"),
      };
    case "approve":
      return {
        type: "approve",
        item: id("item"),
        source: source(),
        plan: field("plan", readId, "the version of the list on screen"),
      };
    case "withdraw":
      return {
        type: "withdraw",
        item: id("item"),
        approvedAt: field(
          "approvedAt",
          readId,
          "the time of the approval on screen",
        ),
        plan: field("plan", readId, "the version of the list on screen"),
      };
    default:
      throw new InvalidAction("The action has an unknown type.");
  }
}

function readSeenChange(value: unknown) {
  if (!isRecord(value)) return null;
  const decision = readId(value.decision);
  const version = readId(value.version);
  return decision !== null && version !== null ? { decision, version } : null;
}

function readSeenComment(value: unknown) {
  if (!isRecord(value)) return null;
  const comment = readId(value.comment);
  const version = readId(value.version);
  return comment !== null && version !== null ? { comment, version } : null;
}

function readResult(value: unknown) {
  if (!isRecord(value)) return null;
  const variation = readVariationKey(value.variation);
  const issues = atMost(readList(value.issues, readIssue), MAX_ISSUES);
  if (!variation || !issues) return null;
  return {
    variation,
    issues,
    ...(value.isAsked === true && { isAsked: true }),
  };
}

const atMost = <T>(list: T[] | null, limit: number): T[] | null =>
  list && list.length <= limit ? list : null;
