/**
 * What an action changes. Every function returns a new saved review and reads no
 * file. `approve` and `withdraw` are not here, because they change files.
 */
import {
  isSameChoice,
  normalizeChoice,
  questionOf,
  renameInQuestion,
} from "./choices";
import {
  canWaive,
  type Choice,
  type Decision,
  type RequestedChange,
  type ReviewAction,
  type VariationKey,
} from "./contract";
import type { ReviewItem } from "./items";
import { DEVICE_IDS, isSameSize } from "./project";
import {
  isWaived,
  type Progress,
  type Review,
  type SavedReview,
  type Stamp,
  timeOf,
} from "./rules";
import {
  isDevice,
  isRecord,
  own,
  readChoice,
  readId,
  readIssue,
  readList,
  readVariationKey,
} from "./values";

/** An agent says that a sent change is in the code. No route accepts it yet. */
export interface AddressAction {
  type: "mark-addressed";
  decision: string;
  /** What the agent did, for the reviewer. */
  text: string;
}

export type BookAction = ReviewAction | AddressAction;
export type SavedAction = Exclude<BookAction, { type: "approve" | "withdraw" }>;

export type Actor = { role: "reviewer" } | { role: "agent"; name: string };

/**
 * The only place that decides who may do what. Returns the reason for a refusal.
 * An agent can only say that a change is built. It cannot report checks, because
 * an empty report would hide a failure as a waiver does.
 */
export function refuseActor(actor: Actor, action: BookAction): string | null {
  switch (action.type) {
    case "mark-addressed":
      return actor.role === "agent"
        ? null
        : "Only an agent reports a change. The reviewer confirms it.";
    case "decide":
    case "send-changes":
    case "confirm-change":
    case "mark-variations":
    case "report-checks":
    case "waive":
    case "approve":
    case "withdraw":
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
    case "send-changes":
      return new Set();
  }
}

/** Returns the same saved review when the action changes nothing. */
export function applyAction(
  review: Review,
  action: SavedAction,
  actor: Actor,
  now: number,
): ActionChange {
  // A file can still change after the review was read. Then the answer is saved
  // for the old source, and does not count for the new one.
  if ("source" in action) {
    const item = review.item(action.item);
    if (item && action.source !== review.review(item.id).source)
      return refuse(changedText(item));
  }
  if ("version" in action) {
    const now = review.decisions.find(({ id }) => id === action.decision);
    if (now && action.version !== now.version) return refuse(changedText(now));
  }
  switch (action.type) {
    case "decide":
      return decide(review, action.decision, action.choice, now);
    case "send-changes":
      return sendChanges(review, action.changes, now);
    case "confirm-change":
      return confirmChange(review, action.decision, action.isDone, now);
    case "mark-addressed":
      return markAddressed(review, action, actor, now);
    case "mark-variations":
      return markVariations(review, action, now);
    case "report-checks":
      return reportChecks(review, action);
    case "waive":
      return waive(review, action, now);
  }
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
  changes: Extract<SavedAction, { type: "send-changes" }>["changes"],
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
  { decision: id, text }: AddressAction,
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
): ActionChange {
  const found = findVariations(review, id, variations);
  if ("error" in found) return refuse(found.error);
  if (review.isCovered(id))
    return isApproved ? accept(review.saved) : refuse(lockedText(found.item));
  const approved = new Set(review.approvedVariations(id));
  for (const key of variations) {
    if (isApproved) approved.add(key);
    else approved.delete(key);
  }
  return accept({
    ...review.saved,
    approved: {
      ...review.saved.approved,
      [id]: {
        source: own(review.facts.sources, id)?.source ?? "",
        devices: review.facts.devices,
        variations: [...approved],
        at: after(review, id, now),
      },
    },
  });
}

function reportChecks(
  review: Review,
  { item: id, results }: Extract<SavedAction, { type: "report-checks" }>,
): ActionChange {
  const found = findVariations(
    review,
    id,
    results.map(({ variation }) => variation),
  );
  if ("error" in found) return refuse(found.error);
  const source = own(review.facts.sources, id)?.source ?? "";
  const { devices } = review.facts;
  const before = own(review.saved.checks, id);
  return accept({
    ...review.saved,
    checks: {
      ...review.saved.checks,
      [id]: {
        source,
        devices,
        results: {
          ...(before?.source === source ? keepSizes(before, devices) : {}),
          ...Object.fromEntries(
            results.map(({ variation, issues }) => [variation, issues]),
          ),
        },
      },
    },
  });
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
    if (!isAccepted)
      return !isWaived(
        own(review.facts.approvals, id)?.waived ?? [],
        story,
        rule,
      );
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
  `${name} is approved. Withdraw the approval before you change its review.`;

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
): SavedReview {
  let { saved } = review;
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
        variations: review.approvedVariations(id),
        at: time,
      },
    },
    waived: {
      ...saved.waived,
      [id]: { rules: review.waivers(id), at: time },
    },
  };
}

/** A promoted draft can get another id. Its entries move with it. */
export function renameItem(
  saved: SavedReview,
  from: string,
  to: string,
): SavedReview {
  const move = <T>(record: Record<string, T>): Record<string, T> => {
    const entry = own(record, from);
    if (entry === undefined || from === to) return record;
    const { [from]: _, ...rest } = record;
    return { ...rest, [to]: entry };
  };
  return {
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

// ---- Untrusted actions

const MAX_VARIATIONS = 5000;
const MAX_ISSUES = 1000;
/** A count that no valid action reaches, so a large body stops early. */
const MAX_DECISIONS = 1000;

export type ParsedAction =
  { ok: true; action: ReviewAction } | { ok: false; error: string };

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

function readAction(body: unknown): ReviewAction {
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

  switch (body.type) {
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
    case "send-changes":
      return {
        type: "send-changes",
        changes: field(
          "changes",
          (value) => atMost(readList(value, readSeenChange), MAX_DECISIONS),
          "a list of decisions with the version on screen",
        ),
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
      return { type: "approve", item: id("item"), source: source() };
    case "withdraw":
      return {
        type: "withdraw",
        item: id("item"),
        approvedAt: field(
          "approvedAt",
          readId,
          "the time of the approval on screen",
        ),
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

function readResult(value: unknown) {
  if (!isRecord(value)) return null;
  const variation = readVariationKey(value.variation);
  const issues = atMost(readList(value.issues, readIssue), MAX_ISSUES);
  return variation && issues ? { variation, issues } : null;
}

const atMost = <T>(list: T[] | null, limit: number): T[] | null =>
  list && list.length <= limit ? list : null;
