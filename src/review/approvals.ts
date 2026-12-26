/** The approval files, and what Approve does to the app. */
import type { DesignKitConfig } from "../core/config";
import type { ApprovalFile, ApprovalPlan } from "./contract";
import type { ReviewItem } from "./items";

export interface ApprovalOptions {
  appDir: string;
  config: DesignKitConfig;
}

/** Everything in an approval file that the review knows before it runs. */
export type ApprovalRecord = Pick<
  ApprovalFile,
  "decisions" | "variations" | "waived"
>;

export type ApprovalOutcome =
  /** `item` is the id after the move. */
  | { ok: true; item: string; approval: ApprovalFile }
  | { ok: false; error: string; details?: string };

/** Reads every approval file. A damaged one becomes a problem, not an error. */
export function readApprovals(_appDir: string): Promise<{
  /** By item id. */
  approvals: Record<string, ApprovalFile>;
  problems: string[];
}> {
  return Promise.resolve({ approvals: {}, problems: [] });
}

/** Changes nothing. */
export function planApproval(
  _options: ApprovalOptions,
  _item: ReviewItem,
): Promise<ApprovalPlan> {
  return Promise.resolve({ files: [], problem: "Approve is not built yet." });
}

/**
 * Promotes a draft, and then writes the approval file. A failure restores every
 * file. The caller has checked that the review is complete.
 */
export function runApproval(
  _options: ApprovalOptions & {
    item: ReviewItem;
    record: ApprovalRecord;
    /** A short text for the reviewer, such as "Running the story tests". */
    onStep: (step: string) => void;
    /** The items after the move, from Storybook's new index. */
    listItems: () => Promise<ReviewItem[]>;
  },
): Promise<ApprovalOutcome> {
  return Promise.resolve({ ok: false, error: "Approve is not built yet." });
}

/** Deletes the file. Does nothing when there is none. */
export function removeApproval(_appDir: string, _item: string): Promise<void> {
  return Promise.resolve();
}
