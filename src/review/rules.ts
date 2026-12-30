/**
 * The rules of a review. They read no file: the book passes in what it found.
 *
 * A person's input and an approval file can both answer the same question, for
 * example which design a decision keeps. The newer one counts. So a fresh clone
 * takes its answers from the approval files.
 */
import { sha256 } from "../core/transaction";
import type { ColorScheme } from "../theme/types";
import type { ApprovalRecord } from "./approvals";
import type { ReviewEvent } from "./comments";
import {
  isSameChoice,
  isSameQuestion,
  isSettled,
  listSteps,
  type Question,
  questionOf,
  readSavedChoice,
} from "./choices";
import {
  type ApprovalFile,
  type ApprovalStanding,
  type ApprovalState,
  canWaive,
  type CheckIssue,
  type Choice,
  type Decision,
  type DecisionState,
  type Design,
  type ItemReview,
  type ItemStatus,
  type OutdatedReason,
  type RequestedChange,
  type ReviewState,
  UNCHECKED,
  type Variation,
  type VariationKey,
} from "./contract";
import { createGraph, type ItemGraph } from "./graph";
import { listFileChanges, missingFor, missingTexts } from "./file-changes";
import type { FileList } from "./file-list";
import type { ReviewItem, ReviewStory } from "./items";
import { findEarlierMoves, listMoves, type SavedMove } from "./moves";
import {
  applyAnswer,
  isTesting,
  passedOnlyInTest,
  type PlayAnswer,
} from "./play-answers";
import {
  DEVICE_IDS,
  type Device,
  type DeviceSize,
  isSameSize,
  isThemed,
} from "./project";
import type { MissingFile } from "./repository";
import {
  commentTexts,
  openComments,
  type SavedComment,
  type SavedThreads,
  storyOf,
  versionOf,
} from "./threads";
import { own } from "./values";

// ---- What the book found

export interface ItemFacts {
  uses: string[];
  /** As in `ApprovalFile.files`. */
  files: Record<string, string>;
  /** Changes with `files`. */
  source: string;
  /** As in `ItemSources`. */
  missing?: MissingFile[];
  /** As in `ItemSources`, for the approvals of 0.5.0. */
  withTypes?: { files: Record<string, string>; missing?: MissingFile[] };
  /**
   * Why `files` is not complete, without a full stop. The texts of `problems` in
   * `ItemSources`. Nobody can approve the item then.
   */
  unread?: string[];
}

export type DesignSource = Pick<ItemFacts, "files" | "source">;

export interface Facts {
  items: readonly ReviewItem[];
  designs: Design[];
  decisions: readonly Decision[];
  /** By item id. */
  sources: Record<string, ItemFacts>;
  /**
   * By story file. The files behind each design that a decision compares. A
   * draft that is only a design has no item, so `sources` does not have it.
   */
  designSources?: Record<string, DesignSource>;
  /** By item id. Each one is from a review. */
  approvals: Record<string, ApprovalFile>;
  /** Items whose approval the default branch has too. */
  merged?: string[];
  /** The files of components that `promote` moved without a review. */
  promoted?: ApprovalFile[];
  /**
   * By item id. Storybook still lists these, and a story file of them is gone.
   * `earlierMoves` is from when the studio last saw that file, and null when
   * nobody can tell which draft Storybook lists.
   */
  goneItems?: Record<string, { earlierMoves: string[] | null }>;
  /** Items whose approval file is damaged. */
  unreadApprovals?: string[];
  devices: Record<Device, DeviceSize>;
  colorSchemes: readonly ColorScheme[];
  /** False while design-review.json has errors. */
  hasValidDesigns: boolean;
  /** As in `PlacedDesigns`. */
  blocked: Record<string, string[]>;
  /**
   * The names of the saved lists whose files all have the saved content. A mark
   * or a check counts only with these. Missing when nobody follows the previews.
   */
  currentLists?: ReadonlySet<string>;
}

// ---- What people and previews said

export interface SavedReview extends SavedThreads {
  /** By decision id. */
  decisions: Record<string, Progress>;
  /** By item id, as every record below. */
  approved: Record<string, SavedApprovals>;
  checks: Record<string, SavedChecks>;
  waived: Record<string, SavedWaivers>;
  /** Approvals that a decision or new code ended. Their files stay. */
  ended: Record<string, EndedApproval>;
  /** Of approvals that someone withdrew. The others are in their files. */
  moves: SavedMove[];
  /** The newest ones, the oldest first. */
  events: ReviewEvent[];
  /** The id of the last event, also when the list is empty. */
  lastEvent: number;
  /** Null until there is something to compare. */
  seen: SeenReview | null;
  /**
   * The files behind the marks and the checks, by the name of the list. Many
   * entries have the same shared files, so each list is here once.
   */
  lists: Record<string, FileList>;
}

/** What agents saw when the last event was worked out. See `events.ts`. */
export interface SeenReview {
  comments: Record<string, SeenComment>;
  changes: Record<
    string,
    { state: RequestedChange["state"]; addressedAt: number | null }
  >;
  items: Record<string, SeenItem>;
}

export interface SeenComment {
  /** A hash of the text and the severity. */
  asked: string;
  replies: number;
  addressedAt: number | null;
  isResolved: boolean;
}

export interface SeenItem {
  approvedAt: string | null;
  isOutdated: boolean;
}

export interface Progress {
  /** What the choice answers. Other texts open the decision again. */
  question: Question;
  choice: Choice | null;
  /** Another choice starts the requested change again. */
  isSent: boolean;
  addressed: RequestedChange["addressed"];
  isDone: boolean;
  at: number;
}

/** The source and the preview sizes that an entry is about. */
export interface Stamp {
  source: string;
  devices: Record<Device, DeviceSize>;
  /**
   * Names in `SavedReview.lists`: the files behind the previews that `source`
   * does not have. An entry without them does not count in a review that
   * follows the previews.
   */
  lists?: string[];
}

export interface SavedApprovals extends Stamp {
  /** As in `SavedChecks`. An older version did not save it. */
  isThemed?: boolean;
  variations: VariationKey[];
  at: number;
}

export interface SavedChecks extends Stamp {
  /** `isThemed` of the app at that time. */
  isThemed: boolean;
  /** By variation key, as the previews reported them. */
  results: Record<string, CheckIssue[]>;
  /**
   * What the story tests say about failed play functions, by variation key. They
   * count for the same source. Without one, the test still has to run.
   */
  plays?: Record<string, PlayAnswer>;
}

export interface Waiver {
  story: string;
  rule: string;
}

export interface SavedWaivers {
  rules: Waiver[];
  at: number;
}

export interface EndedApproval {
  /** `approvedAt` of the approval that ended. A later one counts again. */
  approvedAt: string;
  reason: string;
}

export const EMPTY_REVIEW: SavedReview = {
  decisions: {},
  approved: {},
  checks: {},
  waived: {},
  ended: {},
  moves: [],
  comments: [],
  lastNumber: 0,
  events: [],
  lastEvent: 0,
  seen: null,
  lists: {},
};

/** True while the previews still show what the entry is about. */
export const isAboutNow = (
  facts: Pick<Facts, "sources" | "currentLists">,
  id: string,
  { source, lists = [] }: Stamp,
): boolean =>
  source === own(facts.sources, id)?.source &&
  (facts.currentLists === undefined ||
    (lists.length > 0 && lists.every((name) => facts.currentLists?.has(name))));

/**
 * Whether the previews of an approval got a theme. An older version did not say
 * it, but an approval covers every variation, and only an app with two color
 * schemes has variations in both.
 */
const wasThemed = (
  approval: Pick<ApprovalFile, "isThemed" | "variations">,
): boolean => approval.isThemed ?? hasBothThemes(approval.variations);

const hasBothThemes = (variations: readonly VariationKey[]): boolean =>
  new Set(variations.map((key) => key.split("/")[2])).size > 1;

/**
 * Notes in the marks of an older version whether their previews got a theme.
 * Marks in only one theme do not tell, so they count as made with the color
 * schemes of now. Returns the same review when every mark says it already.
 */
export function noteThemes(
  saved: SavedReview,
  facts: Pick<Facts, "colorSchemes">,
): SavedReview {
  const entries = Object.entries(saved.approved);
  if (entries.every(([, { isThemed }]) => isThemed !== undefined)) return saved;
  return {
    ...saved,
    approved: Object.fromEntries(
      entries.map(([id, entry]) => [
        id,
        {
          ...entry,
          isThemed:
            entry.isThemed ??
            (hasBothThemes(entry.variations) || isThemed(facts)),
        },
      ]),
    ),
  };
}

// ---- The review

export interface Review {
  facts: Facts;
  saved: SavedReview;
  graph: ItemGraph;
  item: (id: string) => ReviewItem | undefined;
  decision: (id: string) => Decision | undefined;
  progress: (decision: Decision) => Progress;
  /** Throws for an item that does not exist. */
  review: (id: string) => ItemReview;
  /**
   * True while the approval file covers every variation of the current source.
   * A failed check can still suspend it, and another item can hold it up.
   */
  isCovered: (id: string) => boolean;
  approvedVariations: (id: string) => VariationKey[];
  /** The open comments that hold up a story of the item. */
  commentsOn: (id: string, story: string) => SavedComment[];
  canUndoWaiver: (id: string, story: string, rule: string) => boolean;
  waivers: (id: string) => Waiver[];
  changes: RequestedChange[];
  decisions: DecisionState[];
}

const NO_PROGRESS: Progress = {
  question: { name: "", items: [], options: {}, designs: {} },
  choice: null,
  isSent: false,
  addressed: null,
  isDone: false,
  at: 0,
};

/** Works out everything that follows from the facts and the saved review. */
export const createReview = (facts: Facts, saved: SavedReview): Review =>
  applyRules(facts, saved, (progress) => progress);

/**
 * What agents may know. An unsent comment is not there. A decision with an unsent
 * choice looks open, so agents stop work on the old choice and see no new one. A
 * sent choice can become unsent without an action, when the decision gets another
 * item. So this looks at what the rules make of it. They run on the result, so no
 * status and no sentence tells more.
 */
export const createAgentReview = (facts: Facts, saved: SavedReview): Review =>
  applyRules(
    facts,
    { ...saved, comments: saved.comments.filter(({ isSent }) => isSent) },
    (progress) =>
      progress.isSent || progress.isDone
        ? progress
        : { ...progress, choice: null },
  );

function applyRules(
  facts: Facts,
  saved: SavedReview,
  show: (progress: Progress) => Progress,
): Review {
  const items = new Map(facts.items.map((item) => [item.id, item]));
  const graph = createGraph(
    [...items.keys()],
    (id) => own(facts.sources, id)?.uses ?? [],
  );
  const moves = listMoves(facts.approvals, saved.moves);
  const recorded = newestChoices(facts.approvals);
  const progress = new Map(
    facts.decisions.map((decision) => [
      decision.id,
      show(
        progressOf(decision, saved, recorded.get(decision.id), facts.designs),
      ),
    ]),
  );
  const progressFor = (decision: Decision) =>
    progress.get(decision.id) ?? NO_PROGRESS;
  const nameOf = (id: string) => items.get(id)?.name ?? id;
  /**
   * The stories that show each design, and the code behind them, because the
   * reviewer compares them.
   */
  const versionsOf = (ids: readonly string[]) =>
    ids.map((id) =>
      storiesOfDesigns(items.get(id)).map((shown) => ({
        ...shown,
        source: own(facts.designSources ?? {}, shown.file)?.source,
      })),
    );

  const decisions = facts.decisions.map((decision): DecisionState => {
    const { choice, isSent, addressed, isDone } = progressFor(decision);
    return {
      ...decision,
      choice,
      isSettled: isSettled(choice),
      version: sha256(
        JSON.stringify([
          decision.id,
          questionOf(decision, facts.designs),
          versionsOf(decision.items),
          ...[choice, isSent, addressed, isDone],
        ]),
      ),
    };
  });
  const changes = facts.decisions.flatMap((decision): RequestedChange[] => {
    const found = progressFor(decision);
    if (!isSettled(found.choice)) return [];
    const asked = [questionOf(decision, facts.designs), found.choice];
    return [
      {
        decision: decision.id,
        name: decision.name,
        items: decision.items,
        steps: listSteps(
          decision,
          found.choice,
          facts.designs,
          decision.items.map(nameOf),
          decision.items.some(
            (id) => (items.get(id)?.versions ?? []).length > 0,
          ),
        ),
        version: sha256(JSON.stringify(asked)).slice(0, 16),
        state: stateOf(found),
        addressed: found.addressed,
      },
    ];
  });

  const details = new Map(
    facts.items.map((item) => [item.id, createDetails(item)]),
  );
  const reviews = new Map<string, ItemReview>();
  function review(id: string): ItemReview {
    const known = reviews.get(id);
    if (known) return known;
    const found = details.get(id);
    if (!found) throw new Error(`There is no item "${id}".`);
    // An item never waits for itself, so this ends.
    const used = graph.waitsFor(id).map((other) => ({
      name: nameOf(other),
      isCovered: details.get(other)?.isCovered ?? false,
      ...review(other),
    }));
    const result = reviewItem(found, used);
    reviews.set(id, result);
    return result;
  }

  function createDetails(item: ReviewItem) {
    const approval = own(facts.approvals, item.id);
    const source = own(facts.sources, item.id);
    const mine = facts.decisions.filter(({ items }) => items.includes(item.id));
    const keys = listVariations(item, facts.colorSchemes);
    const end = own(saved.ended, item.id);
    const changed = !approval
      ? []
      : [
          // A changed decision also ends the approval, with the same reason.
          ...because(
            "decision",
            new Set([
              ...(end?.approvedAt === approval.approvedAt ? [end.reason] : []),
              ...changedDecisions(approval, mine, facts.designs, progressFor),
            ]),
          ),
          ...because(
            "files",
            describeChanges(approval.files, source ?? { files: {} }),
          ),
        ];
    const blocked = own(facts.blocked, item.id) ?? [];
    const shared = sharedIdText(item);
    const isSame = !!approval && changed.length === 0;
    const unbuilt = missingTexts(
      // A new approval needs no file that only gives types.
      isSame && source ? missingFor(approval.files, source) : source?.missing,
      isSame,
    );
    const unread = source?.unread ?? [];
    const uncovered = !approval
      ? []
      : [
          ...changed,
          ...because("missing", unbuilt),
          // The other reasons have no full stop.
          ...because(
            "blocked",
            [...blocked, ...shared, ...unread].map((text) =>
              text.replace(/\.$/, ""),
            ),
          ),
          ...because("size", changedSizes(approval, facts.devices)),
          ...because("variations", changedTheming(approval, facts)),
          ...because("variations", newVariations(approval, keys, item.stories)),
        ];
    const isCovered = !!approval && uncovered.length === 0;
    const approved = approvedOf(item, keys, approval, changed.length === 0);
    const comments = openComments(saved.comments, item.id);
    const waivers = waiversOf(item.id, approval);
    const kept = isCovered ? approval.waived : [];
    const variations = showVariations(
      item,
      keys,
      waivers,
      ({ key, story }) =>
        (isCovered || approved.has(key)) &&
        !comments.some((comment) => storyOf(comment) === story),
      kept,
    );
    const failures = listFailures(item, variations);
    return {
      item,
      approval,
      mine,
      blocked,
      shared,
      unbuilt,
      unread,
      comments,
      variations,
      failures,
      // A check on another computer can find what this approval missed. Checks
      // that did not run here say nothing.
      outdated: approval ? [...uncovered, ...because("checks", failures)] : [],
      isCovered,
      approved,
      waivers,
      kept,
      code: sha256(
        JSON.stringify([
          source?.source ?? "",
          DEVICE_IDS.map((device) => facts.devices[device]),
          isThemed(facts),
        ]),
      ),
      source: sha256(
        JSON.stringify([
          source?.source ?? "",
          DEVICE_IDS.map((device) => facts.devices[device]),
          isThemed(facts),
          mine.map((decision) => {
            const { choice } = progressFor(decision);
            return [
              decision.id,
              questionOf(decision, facts.designs),
              versionsOf(decision.items),
              isSettled(choice) ? choice : null,
            ];
          }),
        ]),
      ),
    };
  }

  function showVariations(
    { id }: ReviewItem,
    keys: readonly VariationParts[],
    waivers: readonly Waiver[],
    isApproved: (variation: VariationParts) => boolean,
    kept: readonly Waiver[],
  ): Variation[] {
    const checks = own(saved.checks, id);
    const isUsable =
      checks &&
      checks.isThemed === isThemed(facts) &&
      isAboutNow(facts, id, checks);
    return keys.map((variation) => {
      const { key, story, device, theme } = variation;
      const issues =
        isUsable && hasSizeOf(checks, device)
          ? own(checks.results, key)
          : undefined;
      const answer = own(checks?.plays ?? {}, key);
      return {
        key,
        story,
        device,
        theme,
        isApproved: isApproved(variation),
        ...(issues && passedOnlyInTest(issues, answer)
          ? { passedOnlyInTest: true }
          : {}),
        issues:
          (issues && applyAnswer(issues, answer))?.map((issue) => ({
            ...issue,
            isWaived: isWaived(waivers, story, issue.rule),
            canUndoWaiver: canUndo(waivers, kept, story, issue.rule),
          })) ?? null,
      };
    });
  }

  function hasSizeOf(
    { devices }: Pick<Stamp, "devices">,
    device: Device,
  ): boolean {
    return isSameSize(devices[device], facts.devices[device]);
  }

  function approvedOf(
    { id }: ReviewItem,
    keys: readonly VariationParts[],
    approval: ApprovalFile | undefined,
    isUnchanged: boolean,
  ): Set<VariationKey> {
    const entry = own(saved.approved, id);
    const inFile =
      approval && isUnchanged && wasThemed(approval) === isThemed(facts)
        ? approval
        : undefined;
    const isUsable =
      entry &&
      isAboutNow(facts, id, entry) &&
      (entry.isThemed ?? isThemed(facts)) === isThemed(facts);
    const answer =
      isUsable && !(inFile && timeOf(inFile) > entry.at) ? entry : inFile;
    return new Set(
      keys
        .filter(
          ({ key, device }) =>
            answer?.variations.includes(key) && hasSizeOf(answer, device),
        )
        .map(({ key }) => key),
    );
  }

  function waiversOf(id: string, approval: ApprovalFile | undefined): Waiver[] {
    const entry = own(saved.waived, id);
    const rules =
      approval && !(entry && entry.at >= timeOf(approval))
        ? approval.waived
        : (entry?.rules ?? []);
    // A person can add one to a file. The story still shows nothing.
    return rules.filter(({ rule }) => canWaive(rule));
  }

  function reviewItem(
    found: ReturnType<typeof createDetails>,
    used: readonly UsedItem[],
  ): ItemReview {
    const {
      item,
      approval,
      mine,
      blocked,
      shared,
      unbuilt,
      unread,
      comments,
      outdated,
      isCovered,
      approved,
    } = found;
    const open = mine.filter(
      (decision) => !isSettled(progressFor(decision).choice),
    );
    const requested = changes.filter(({ items }) => items.includes(item.id));
    const isReviewable =
      item.isBuilt &&
      unbuilt.length === 0 &&
      open.length === 0 &&
      requested.every(({ state }) => state === "addressed" || state === "done");
    const variations = isReviewable ? found.variations : [];
    const status = statusOf({
      hasFeedback: comments.length > 0,
      // Nobody can answer a decision that names an unknown design.
      isUndecided: open.length > 0 || blocked.length > 0,
      hasDrafts: requested.some(({ state }) => state === "draft"),
      isBuilding: !isReviewable,
      isWaiting: used.some((other) => other.status !== "approved"),
      isApproved: !!approval && outdated.length === 0,
      // The same code can fail a check later. Nothing changed then.
      isOutdated: !!approval && !isCovered,
    });
    const missing: ItemReview["missing"] = [
      ...(facts.hasValidDesigns
        ? []
        : [
            {
              step: "decisions" as const,
              text: "Fix the errors in design-review.json.",
            },
          ]),
      ...blocked.map((text) => ({
        step: "decisions" as const,
        text,
      })),
      ...open.map((decision) => ({
        step: "decisions" as const,
        text:
          (progressFor(decision).choice?.keep.length ?? 0) > 1
            ? `Choose how the designs for ${decision.name} ship.`
            : `Choose a design for ${decision.name}.`,
      })),
      ...requested.flatMap(({ name, state }) => {
        const text = changeText(name, state);
        return text === null ? [] : [{ step: "changes" as const, text }];
      }),
      ...(item.isBuilt
        ? []
        : [
            {
              step: "changes" as const,
              text: `Storybook has no stories for the built ${item.name}.`,
            },
          ]),
      ...shared.map((text) => ({ step: "changes" as const, text })),
      ...[...unbuilt, ...unread].map((text) => ({
        step: "changes" as const,
        text: `${text}.`,
      })),
      ...used.flatMap((other) => {
        const text = dependencyText(other);
        return text === null ? [] : [{ step: "dependencies" as const, text }];
      }),
      ...draftCircle(item),
      ...(isCovered
        ? []
        : [
            // An open comment only suspends the mark of a variation.
            ...missingApprovals(
              variations.filter(({ key }) => !approved.has(key)).length,
            ),
            ...missingChecks(variations),
          ]),
      ...(isReviewable ? found.failures : []).map((text) => ({
        step: "checks" as const,
        text: `${text}.`,
      })),
      ...runningTests(item, variations),
      ...commentTexts(comments).map((text) => ({
        step: "comments" as const,
        text,
      })),
    ];
    const { uses, usedBy } = graph;
    return {
      status,
      source: found.source,
      code: found.code,
      earlierMoves: findEarlierMoves(item.id, moves, facts),
      uses: uses(item.id),
      usedBy: usedBy(item.id),
      decisions: mine.map(({ id }) => id),
      changes: requested
        .filter(({ state }) => state !== "done")
        .map(({ decision }) => decision),
      variations,
      missing: status === "approved" ? [] : missing,
      approval: approval
        ? describeApproval(
            approval,
            outdated,
            facts.merged?.includes(item.id) ? "approved" : "proposed",
          )
        : null,
      promoted: approval ? null : findPromotion(item, facts.promoted),
    };

    /** Approve moves one draft, and the other one would still import it. */
    function draftCircle({ id, name, group }: ReviewItem) {
      if (group !== "Drafts") return [];
      const circle = graph.circle(id);
      const drafts = graph
        .uses(id)
        .filter(
          (other) =>
            circle.includes(other) && items.get(other)?.group === "Drafts",
        );
      if (drafts.length === 0) return [];
      return [
        {
          step: "dependencies" as const,
          text: `${name} and ${new Intl.ListFormat("en").format(drafts.map(nameOf))} are drafts that import each other, so Approve cannot move them one at a time. Remove one of the imports, or run design-kit promote with --with-deps.`,
        },
      ];
    }
  }

  return {
    facts,
    saved,
    graph,
    item: (id) => items.get(id),
    decision: (id) => facts.decisions.find((other) => other.id === id),
    progress: progressFor,
    review,
    isCovered: (id) => details.get(id)?.isCovered ?? false,
    approvedVariations: (id) => [...(details.get(id)?.approved ?? [])],
    commentsOn: (id, story) =>
      (details.get(id)?.comments ?? []).filter(
        (comment) => storyOf(comment) === story,
      ),
    canUndoWaiver: (id, story, rule) => {
      const found = details.get(id);
      return !!found && canUndo(found.waivers, found.kept, story, rule);
    },
    waivers: (id) => details.get(id)?.waivers ?? [],
    changes,
    decisions,
  };
}

/** Everything in `ReviewState` that the rules decide. */
export function describeReview(
  review: Review,
): Pick<
  ReviewState,
  "designs" | "decisions" | "changes" | "comments" | "items"
> {
  return {
    designs: review.facts.designs,
    decisions: review.decisions,
    changes: review.changes,
    comments: review.saved.comments.map((comment) => ({
      ...comment,
      version: versionOf(comment),
    })),
    items: Object.fromEntries(
      review.facts.items.map(({ id }) => [id, review.review(id)]),
    ),
  };
}

/** What the approval file says about the review. */
export function recordApproval(review: Review, id: string): ApprovalRecord {
  const { decisions, variations } = review.review(id);
  const stories = new Set(variations.map(({ story }) => story));
  return {
    decisions: review.decisions.flatMap(({ choice, ...decision }) =>
      choice && decisions.includes(decision.id)
        ? [
            {
              id: decision.id,
              ...questionOf(decision, review.facts.designs),
              choice,
            },
          ]
        : [],
    ),
    variations: variations.map(({ key }) => key),
    devices: review.facts.devices,
    isThemed: isThemed(review.facts),
    waived: review.waivers(id).filter(({ story }) => stories.has(story)),
  };
}

interface ShownDesigns {
  item: string;
  designs: { design: string; file: string; stories: string[] }[];
}

function storiesOfDesigns(
  item: ReviewItem | undefined,
): ShownDesigns["designs"] {
  return (item?.versions ?? []).map(({ design, file, stories }) => ({
    design,
    file,
    stories: stories.map((story) => story.id),
  }));
}

/**
 * The story file and the stories that show each design in the item's decisions.
 * The approval file does not have them, so an approval compares them before the
 * write. A promotion can change the code behind them, so `source` is not here.
 */
export function listShownDesigns(review: Review, id: string): ShownDesigns[] {
  const mine = review.review(id).decisions;
  return review.decisions
    .filter((decision) => mine.includes(decision.id))
    .flatMap(({ items }) => items)
    .map((item) => ({ item, designs: storiesOfDesigns(review.item(item)) }));
}

/** A story file that shows a design. `design` is the name. */
export interface DesignStory {
  design: string;
  file: string;
}

/** The story files behind `listShownDesigns`. */
export function listDesignFiles(review: Review, id: string): DesignStory[] {
  const mine = review.review(id).decisions;
  const nameOf = (id: string) =>
    review.facts.designs.find((design) => design.id === id)?.name ?? id;
  return review.decisions
    .filter((decision) => mine.includes(decision.id))
    .flatMap(({ items }) => items)
    .flatMap((item) => review.item(item)?.versions ?? [])
    .map(({ design, file }) => ({ design: nameOf(design), file }));
}

// ---- Parts of the rules

/** In the order in which a reviewer works. */
export function statusOf(found: {
  hasFeedback: boolean;
  isUndecided: boolean;
  hasDrafts: boolean;
  isBuilding: boolean;
  isWaiting: boolean;
  isApproved: boolean;
  isOutdated: boolean;
}): ItemStatus {
  if (found.hasFeedback) return "feedback";
  if (found.isUndecided) return "decide";
  if (found.hasDrafts) return "send";
  if (found.isBuilding) return "building";
  if (found.isWaiting) return "waiting";
  if (found.isOutdated) return "outdated";
  return found.isApproved ? "approved" : "ready";
}

export function isWaived(
  waivers: readonly Waiver[],
  story: string,
  rule: string,
): boolean {
  return waivers.some((other) => other.story === story && other.rule === rule);
}

/** `kept` has the waivers of an approval file that counts. They end with it. */
const canUndo = (
  waivers: readonly Waiver[],
  kept: readonly Waiver[],
  story: string,
  rule: string,
): boolean => isWaived(waivers, story, rule) && !isWaived(kept, story, rule);

/** 0 for a time that nobody can read. Then the reviewer's input counts. */
export function timeOf({ approvedAt }: Pick<ApprovalFile, "approvedAt">) {
  return Date.parse(approvedAt) || 0;
}

interface RecordedChoice {
  question: Question;
  choice: Choice;
  at: number;
}

function newestChoices(
  approvals: Facts["approvals"],
): Map<string, RecordedChoice> {
  const newest = new Map<string, RecordedChoice>();
  for (const approval of Object.values(approvals)) {
    const at = timeOf(approval);
    for (const { id, choice, ...question } of approval.decisions)
      if (at > (newest.get(id)?.at ?? -1))
        newest.set(id, { question, choice, at });
  }
  return newest;
}

function progressOf(
  decision: Decision,
  saved: SavedReview,
  recorded: RecordedChoice | undefined,
  designs: readonly Design[],
): Progress {
  const entry = own(saved.decisions, decision.id) ?? null;
  // An approval needs every change done, so its choices are in the code.
  const found: Progress | null =
    recorded && !(entry && entry.at >= recorded.at)
      ? { ...recorded, isSent: true, addressed: null, isDone: true }
      : entry;
  if (!found?.choice) return found ?? NO_PROGRESS;
  if (!isSameQuestion(found.question, questionOf(decision, designs)))
    return { ...NO_PROGRESS, at: found.at };
  const choice = readSavedChoice(found.choice, decision, designs);
  if (!choice) return { ...NO_PROGRESS, at: found.at };
  const isBuiltFor = (id: string) => found.question.items.includes(id);
  return decision.items.every(isBuiltFor)
    ? { ...found, choice }
    : { ...NO_PROGRESS, question: found.question, choice, at: found.at };
}

function stateOf({
  isSent,
  addressed,
  isDone,
}: Progress): RequestedChange["state"] {
  if (isDone) return "done";
  if (addressed) return "addressed";
  return isSent ? "sent" : "draft";
}

function changeText(
  name: string,
  state: RequestedChange["state"],
): string | null {
  switch (state) {
    case "draft":
      return `Send the change for ${name}.`;
    case "sent":
      return `The change for ${name} is not built yet.`;
    case "addressed":
      return `Confirm the change for ${name}.`;
    case "done":
      return null;
  }
}

/** The approval would cover only the first file. */
function sharedIdText({ id, file, otherFiles }: ReviewItem): string[] {
  if (otherFiles.length === 0) return [];
  const files = new Intl.ListFormat("en").format([file, ...otherFiles]);
  return [
    `${files} have the same component id "${id}". Put the stories in one file, or give the second file its own title.`,
  ];
}

interface UsedItem extends ItemReview {
  name: string;
  isCovered: boolean;
}

function dependencyText({
  name,
  status,
  approval,
  isCovered,
}: UsedItem): string | null {
  if (status === "approved") return null;
  if (status === "feedback") return `${name} has an open comment.`;
  if (!approval) return `${name} is not approved.`;
  if (!isCovered) return `${name} changed since its approval.`;
  return approval.outdated.length > 0
    ? `${name} fails a check.`
    : `${name} waits for another item.`;
}

interface VariationParts {
  key: VariationKey;
  story: string;
  device: Device;
  theme: ColorScheme;
}

function listVariations(
  item: ReviewItem,
  colorSchemes: readonly ColorScheme[],
): VariationParts[] {
  return item.stories.flatMap(({ slug: story }) =>
    DEVICE_IDS.flatMap((device) =>
      colorSchemes.map((theme) => ({
        key: `${story}/${device}/${theme}` as const,
        story,
        device,
        theme,
      })),
    ),
  );
}

/**
 * A decision that is no longer in design-review.json changes nothing. Its answer
 * was in the code when the reviewer approved it.
 */
function changedDecisions(
  approval: ApprovalFile,
  decisions: readonly Decision[],
  designs: readonly Design[],
  progress: (decision: Decision) => Progress,
): string[] {
  return decisions.flatMap((decision) => {
    const before = approval.decisions.find(({ id }) => id === decision.id);
    if (!before) return [`The decision ${decision.name} is new`];
    return isSameQuestion(before, questionOf(decision, designs)) &&
      isSameChoice(before.choice, progress(decision).choice)
      ? []
      : [`The decision ${decision.name} changed`];
  });
}

function describeChanges(
  before: ApprovalFile["files"],
  after: Pick<ItemFacts, "files" | "missing" | "withTypes">,
): string[] {
  return listFileChanges(before, after).map(({ path, kind }) =>
    kind === "changed" ? `${path} changed` : `${path} is ${kind}`,
  );
}

function changedSizes(
  { devices: before }: ApprovalFile,
  after: Facts["devices"],
): string[] {
  const text = ({ width, height }: DeviceSize) => `${width} by ${height}`;
  return DEVICE_IDS.filter(
    (device) => !isSameSize(before[device], after[device]),
  ).map(
    (device) =>
      `The ${device} size changed from ${text(before[device])} to ${text(after[device])}`,
  );
}

/** Without a theme, a preview shows what the app does on its own. */
function changedTheming(approval: ApprovalFile, facts: Facts): string[] {
  if (wasThemed(approval) === isThemed(facts)) return [];
  return [
    isThemed(facts)
      ? "The app has two color schemes now, so each preview gets a theme"
      : "The app has one color scheme now, so the previews get no theme",
  ];
}

/** Says which story or theme the approval does not have. */
function newVariations(
  { variations }: ApprovalFile,
  keys: readonly VariationParts[],
  stories: readonly ReviewStory[],
): string[] {
  const missing = keys.filter(({ key }) => !variations.includes(key));
  if (missing.length === 0) return [];
  const known = keys.filter(({ key }) => variations.includes(key));
  const isKnown = (part: "story" | "theme", value: string) =>
    known.some((other) => other[part] === value);
  const newStories = stories.filter(({ slug }) => !isKnown("story", slug));
  const newThemes = new Set(
    missing
      .map(({ theme }) => theme)
      .filter((theme) => !isKnown("theme", theme)),
  );
  // With no known variation at all, every theme looks new.
  const reasons = [
    ...newStories.map(({ name }) => `The story ${name} is new`),
    ...(known.length > 0
      ? [...newThemes].map((theme) => `The ${theme} theme is new`)
      : []),
  ];
  return reasons.length > 0 ? reasons : ["It has variations without approval"];
}

interface Reason {
  kind: OutdatedReason;
  text: string;
}

const because = (kind: OutdatedReason, texts: Iterable<string>): Reason[] =>
  [...texts].map((text) => ({ kind, text }));

function describeApproval(
  { proposedBy, approvedAt }: ApprovalFile,
  outdated: readonly Reason[],
  standing: ApprovalStanding,
): ApprovalState {
  return {
    by: proposedBy,
    at: approvedAt,
    standing,
    outdated: outdated.map(({ text }) => text),
    reasons: [...new Set(outdated.map(({ kind }) => kind))],
  };
}

/**
 * `promote` runs without Storybook, so it cannot know the item's id. The story
 * file says which item the promotion is about.
 */
function findPromotion(
  { file }: ReviewItem,
  promoted: Facts["promoted"] = [],
): ItemReview["promoted"] {
  const found = promoted.find(({ storyFile }) => storyFile === file);
  return found ? { by: found.proposedBy, at: found.approvedAt } : null;
}

const count = (total: number) =>
  `${total} more variation${total === 1 ? "" : "s"}`;

function missingApprovals(open: number): ItemReview["missing"] {
  return open > 0
    ? [{ step: "variations", text: `Approve ${count(open)}.` }]
    : [];
}

function missingChecks(
  variations: readonly Variation[],
): ItemReview["missing"] {
  const open = variations.filter(({ issues }) => issues === null).length;
  return open > 0 ? [{ step: "checks", text: `Check ${count(open)}.` }] : [];
}

/** A running test is no failure, so it never ends an approval. */
function runningTests(
  { stories }: ReviewItem,
  variations: readonly Variation[],
): ItemReview["missing"] {
  return stories
    .filter(({ slug }) =>
      variations.some(
        ({ story, issues }) => story === slug && issues?.some(isTesting),
      ),
    )
    .map(({ name }) => ({
      step: "checks",
      text: `The story test of ${name} is running.`,
    }));
}

/** Each rule that fails in a story, unless the reviewer waived it. */
function listFailures(
  { kind, stories }: ReviewItem,
  variations: readonly Variation[],
): string[] {
  return stories.flatMap(({ slug, name }) => {
    const rules = new Set(
      variations
        .filter(({ story }) => story === slug)
        .flatMap(({ issues }) => issues ?? [])
        .filter((issue) => !issue.isWaived && !isTesting(issue))
        .map(({ rule }) => rule)
        // Axe does not run on an MDX page. It only has to load.
        .filter(
          (rule) => kind !== "docs" || rule === "error" || rule === UNCHECKED,
        ),
    );
    return [...rules].map((rule) => failureText(rule, name));
  });
}

function failureText(rule: string, story: string): string {
  switch (rule) {
    case "error":
      return `${story} shows an error`;
    case "play":
      return `The play function of ${story} fails`;
    case "axe":
      return `axe could not check ${story}`;
    case UNCHECKED:
      return `The checks of ${story} are not complete`;
    default:
      return `${story} fails the check ${rule}`;
  }
}
