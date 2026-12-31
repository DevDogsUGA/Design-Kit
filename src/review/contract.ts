/**
 * What the review server and the studio agree on.
 *
 * The server is the only writer. The studio and agents send it one action at a
 * time, and it works out every status. The studio shows those and decides
 * nothing itself.
 *
 *   GET  /_design-kit/project                    StudioProject
 *   GET  /_design-kit/review?revision=<n>        ReviewState, or 204 when <n> is
 *                                                current
 *   POST /_design-kit/review                     StudioAction in, ActionResult out
 *   GET  /_design-kit/review/approval?item=<id>  ApprovalPlan
 *   GET  /_design-kit/review/withdrawal?item=<id>  WithdrawalPlan
 *
 * `settings-form.ts` has the addresses under /_design-kit/settings.
 *
 * This file is safe to load in a browser.
 */
import type { ColorScheme } from "../theme/types";
import type { Comment, CommentAction } from "./comments";
import type { Device, DeviceSize, ShownProject } from "./project";

/**
 * The folder of every private address, and the path of the studio's cookie. A
 * cookie has no port, so the browser also sends it to the other servers on this
 * computer, but only for an address in this folder. No app uses it.
 */
export const PRIVATE_FOLDER = "/_design-kit";

// ---- design-review.json, which agents write and people commit

export const DESIGN_FILE_NAME = "design-review.json";

/** The designs to choose from, next to design-kit.json. The file is optional. */
export interface DesignFile {
  $schema?: string;
  schemaVersion: 1;
  designs: Design[];
  /** Items that have more than one design, or that are not built yet. */
  items: PlannedItem[];
  decisions: Decision[];
}

export interface Design {
  /** Lowercase letters, digits and hyphens. */
  id: string;
  name: string;
  description?: string;
}

export interface PlannedItem {
  /** Storybook's component id of the real component, also before it exists. */
  id: string;
  name: string;
  /** Design id to the Storybook component id that shows the item in it. */
  versions: Record<string, string>;
}

/** One question for the reviewer, such as "Banner". */
export interface Decision {
  id: string;
  name: string;
  description?: string;
  /** Ids of the items that it changes. */
  items: [string, ...string[]];
  /** Design id to a short text for what that design does here. */
  options: Record<string, string>;
}

// ---- Decisions

export interface Choice {
  /** Design ids in the order of `designs`. */
  keep: string[];
  /**
   * How two or more kept designs ship: as a prop of the component, or as an A/B
   * test. Null while that is open, and for a single design.
   */
  as: "prop" | "test" | null;
  /** Percent for each kept design. It adds up to 100. Empty unless a test. */
  split: Record<string, number>;
}

export interface DecisionState extends Decision {
  choice: Choice | null;
  /** One design, or several with a way to ship them. */
  isSettled: boolean;
  /**
   * Changes with everything that a reviewer sees of the decision and of its
   * change: the texts, the designs, the choice, and how far the change is.
   */
  version: string;
}

/** The work that a settled decision asks agents for. */
export interface RequestedChange {
  /** The decision's id. */
  decision: string;
  name: string;
  items: string[];
  steps: string[];
  /** Changes with the decision, its texts and the choice. */
  version: string;
  /**
   * draft: only the reviewer sees it. sent: agents can read it. addressed: an
   * agent says it is in the code. done: the reviewer agrees.
   */
  state: "draft" | "sent" | "addressed" | "done";
  addressed: { by: string; text: string; at: number } | null;
}

// ---- Variations

/** "<story slug>/<device>/<theme>", such as "outline/phone/dark". */
export type VariationKey = `${string}/${Device}/${ColorScheme}`;

/**
 * The rule of a result that is not complete, for example because axe sent no
 * report. The check stays open, next to the other issues of the result.
 */
export const UNCHECKED = "unchecked";

/**
 * The text of an `UNCHECKED` issue. A play function failed in a preview, where the
 * browser gives a story no reliable focus. Its story test decides.
 */
export const STORY_TEST_RUNNING = "The story test is running.";

/** A waiver accepts what a check found, and not that nothing was checked. */
export const canWaive = (rule: string): boolean =>
  rule !== "error" && rule !== UNCHECKED;

export interface CheckIssue {
  /**
   * An axe rule, "play" for a failed play function, "axe" when axe could not
   * run, "error" when the story did not render, or `UNCHECKED`. No waiver covers
   * the last two.
   */
  rule: string;
  text: string;
  /** CSS selector. */
  target?: string;
}

export interface Variation {
  key: VariationKey;
  story: string;
  device: Device;
  theme: ColorScheme;
  isApproved: boolean;
  /** The play function failed in the preview, and its story test passed. */
  passedOnlyInTest?: boolean;
  /** Null until a preview reported a result for the current source. */
  issues: ShownIssue[] | null;
}

export interface ShownIssue extends CheckIssue {
  isWaived: boolean;
  /**
   * False for a waiver that the approval file has. It ends with the approval.
   * False also without a waiver.
   */
  canUndoWaiver: boolean;
}

// ---- Items

export const ITEM_STATUSES = {
  feedback: "Open feedback",
  decide: "Design decisions needed",
  send: "Changes to send",
  building: "Waiting on changes",
  waiting: "Waiting on other items",
  outdated: "Changed since approval",
  ready: "Ready for review",
  approved: "Approved",
} as const;
export type ItemStatus = keyof typeof ITEM_STATUSES;

/** In the order in which a reviewer works. The address uses these names. */
export const REVIEW_STEPS = [
  "decisions",
  "changes",
  "dependencies",
  "variations",
  "checks",
  "comments",
  "approve",
] as const;
export type ReviewStep = (typeof REVIEW_STEPS)[number];

export interface ItemReview {
  status: ItemStatus;
  /**
   * Changes with what a reviewer sees of the item: its files, the device sizes,
   * whether previews get a theme, and its decisions with their texts, choices and
   * the stories and files of each design.
   */
  source: string;
  /**
   * Changes with the item's files, the device sizes and whether previews get a
   * theme only. A preview that loaded its page for another value may show old code.
   */
  code: string;
  /**
   * Approvals that moved an earlier draft with this id away, before this item
   * came. Empty for almost every item. A comment takes them along. While nobody
   * can tell which draft Storybook lists, a key says that instead, and the
   * server refuses the comment. See `moves.ts`.
   */
  earlierMoves: string[];
  /** Items that this one imports directly, and the reverse. */
  uses: string[];
  usedBy: string[];
  /** Ids of the decisions that change this item. */
  decisions: string[];
  /** Ids of the decisions whose change is not done. */
  changes: string[];
  /** Empty until every requested change is addressed. */
  variations: Variation[];
  /**
   * What approval still needs, as sentences for the reviewer, with the step that
   * settles each one. Empty when Approve can run.
   */
  missing: { step: ReviewStep; text: string }[];
  approval: ApprovalState | null;
  /**
   * Who promoted the item without a review, and when. Null for every other item,
   * and after an approval.
   */
  promoted: { by: string; at: string } | null;
}

/**
 * approved: the default branch has the same approval file. proposed: it does
 * not, or nobody knows the default branch. `ItemStatus` has the word "approved"
 * for both.
 */
export type ApprovalStanding = "proposed" | "approved";

export interface ApprovalState {
  by: string;
  /** ISO 8601. */
  at: string;
  standing: ApprovalStanding;
  /**
   * Why it no longer counts, such as "src/ui/button.tsx changed". Empty while it
   * counts.
   */
  outdated: string[];
  /** The kinds of reasons in `outdated`, each one once. */
  reasons: OutdatedReason[];
}

/**
 * files: a file of the item changed. decision: a decision changed or is gone.
 * size: a preview size changed. variations: a story or theme is new, or the app
 * went from two color schemes to one or back. blocked: the item has a problem in
 * its files. checks: a check failed after the approval.
 * missing: another package in the repository is not built.
 */
export type OutdatedReason =
  | "files"
  | "decision"
  | "size"
  | "variations"
  | "blocked"
  | "checks"
  | "missing";

export interface ReviewState {
  /** Grows with every change, also one in the app's files. */
  revision: number;
  /** Git's user.name, or null when Git has none. */
  reviewer: string | null;
  /** The items, sizes and themes that this review is about. */
  project: ShownProject;
  designs: Design[];
  decisions: DecisionState[];
  changes: RequestedChange[];
  /** All of them, also resolved ones, in the order of their numbers. */
  comments: Comment[];
  /** True after an agent has connected to this studio since it started. */
  hasAgent: boolean;
  /** By item id. It has every item of `project`. */
  items: Record<string, ItemReview>;
  /**
   * Set while an approval moves files and runs the checks, also one that another
   * studio of this app runs.
   */
  approving: { item: string; step: string } | null;
  /** Problems with files that people edit, such as design-review.json. */
  problems: string[];
}

// ---- Actions

/**
 * `source` is `ItemReview.source`, `version` is `DecisionState.version`,
 * `approvedAt` is `ApprovalState.at`, and `plan` is `ApprovalPlan.version`, each
 * from what was on screen. The server refuses an action when they are not the
 * current ones.
 */
export type ReviewAction =
  /** Null opens the decision again. */
  | { type: "decide"; decision: string; version: string; choice: Choice | null }
  /** Only for the reviewer. False sends the change back to agents. */
  | {
      type: "confirm-change";
      decision: string;
      version: string;
      isDone: boolean;
    }
  | {
      type: "mark-variations";
      item: string;
      source: string;
      variations: VariationKey[];
      isApproved: boolean;
    }
  /**
   * What the previews reported. A later result replaces an earlier one, except a
   * failed play function. Only its story test or `isAsked` clears that.
   */
  | {
      type: "report-checks";
      item: string;
      source: string;
      results: {
        variation: VariationKey;
        issues: CheckIssue[];
        /**
         * The reviewer ran the check again, so a story test that did not pass runs
         * again too. A preview that only opens keeps its answer.
         */
        isAsked?: boolean;
      }[];
    }
  /**
   * Accepts a failed rule in every variation of one story. For an approved item
   * this works only for a rule that fails now, and it can be undone.
   */
  | {
      type: "waive";
      item: string;
      source: string;
      story: string;
      rule: string;
      isWaived: boolean;
    }
  /** Writes the approval file. A draft is also promoted. */
  | { type: "approve"; item: string; source: string; plan: string }
  /**
   * Deletes the approval file, and takes back the tag `agreed` of the story. It
   * moves no component back.
   */
  /** `plan` is the version of the list that the dialog showed. */
  | { type: "withdraw"; item: string; approvedAt: string; plan: string };

/** Everything that the studio sends. */
export type StudioAction = ReviewAction | CommentAction;

export type ActionResult =
  | {
      ok: true;
      state: ReviewState;
      /** The item's id after an approval, because a move can change it. */
      item?: string;
    }
  /**
   * `details` is the output of a failed command. `hasOtherPlan` when Approve
   * would change other files than the dialog listed. `isStale` when a file of
   * the item changed after Storybook started. `isForNow` when nobody knows yet
   * whether the item uses that file, or while a preview still loads one, so the
   * next try can work. `isStale` is there too then.
   * `isFromOldPreview` when Storybook ended while the action waited.
   */
  | {
      ok: false;
      error: string;
      details?: string;
      hasOtherPlan?: true;
      isStale?: true;
      isForNow?: true;
      isFromOldPreview?: true;
      state: ReviewState;
    };

/** The server's answer to an action from a preview of a Storybook that has ended. */
export interface OldPreviewResult {
  ok: false;
  error: string;
  isFromOldPreview: true;
}

/** What Approve will do. The dialog shows it first. */
export interface ApprovalPlan {
  files: {
    path: string;
    change: "create" | "update" | "move" | "delete";
    /** The new path of a moved file. */
    to?: string;
  }[];
  /** Why it cannot run, such as a missing Git user name. */
  problem: string | null;
  /** Changes with `files`. */
  version: string;
}

/** What Withdraw will do. It moves no file. */
export type WithdrawalPlan = ApprovalPlan;

// ---- design-approvals/<item id>.json, which the server writes and people commit

export const APPROVALS_FOLDER = "design-approvals";

/** True for a file that holds the review, and no code. */
export const isReviewFile = (path: string): boolean =>
  path === DESIGN_FILE_NAME || path.startsWith(`${APPROVALS_FOLDER}/`);

export interface ApprovalFile {
  schemaVersion: 1;
  item: string;
  name: string;
  /**
   * The Git user who pressed Approve. On a branch that is a proposal, which the
   * review of its pull request accepts.
   */
  proposedBy: string;
  /** ISO 8601. */
  approvedAt: string;
  /**
   * `design-kit promote` writes false, because nobody reviewed the component.
   * Then `proposedBy` and `approvedAt` say who promoted it and when. The file has
   * no variations, so 0.5.0 asks for a review too. Approve leaves the field out.
   */
  reviewed?: false;
  /**
   * With the texts that the reviewer read. The choice counts only for them. The
   * change counts as built only for the listed items.
   */
  decisions: {
    id: string;
    name: string;
    description?: string;
    items: string[];
    options: Record<string, string>;
    /** The name of each option's design, by design id. */
    designs: Record<string, string>;
    choice: Choice;
  }[];
  variations: VariationKey[];
  /** The preview sizes that the variations had. */
  devices: Record<Device, DeviceSize>;
  /**
   * True when each preview got a theme, because the app had two color schemes.
   * An older version did not write it.
   */
  isThemed?: boolean;
  waived: { story: string; rule: string }[];
  /**
   * `ReviewItem.file` at the time of the approval. `design-kit doctor` runs
   * without Storybook, so this file tells it whether the item still exists.
   */
  storyFile?: string;
  /** The id of the draft, when this approval promoted it. Comments follow it. */
  movedFrom?: string;
  /**
   * ISO 8601. When the draft moved, in an approval that replaced the one that
   * moved it. Without it, the draft moved at `approvedAt`.
   */
  movedAt?: string;
  /**
   * SHA-256 of the story file or MDX page, of everything in the app that it
   * imports, and of the theme stylesheet with the local files that it imports.
   * The preview loads the theme (`paths.theme` in design-kit.json) for every
   * item. The hashes are for LF line ends. Two kinds of files are left out:
   * those that Git ignores, because another checkout does not have them, and
   * those in `.storybook`.
   * An index file that only exports from other files has no hash of its bytes,
   * because `design-kit promote` adds lines to it. Its value is the SHA-256 of
   * the names that the item takes through it: for each name, the name in the next
   * file and the path of that file with its query, such as `?raw`, one per line
   * and sorted. A draft counts as the file in the `ui` folder that it will
   * become, unless that file exists already. Then `promote` refuses the draft,
   * and each of the two keeps its own path. An index file with its own story has
   * the hash of its bytes.
   * Paths are relative to design-kit.json and sorted. When `design-kit promote`
   * moves or edits an approved file, it updates the path and the hash here.
   */
  files: Record<string, string>;
}
