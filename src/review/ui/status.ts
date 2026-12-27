/** How the studio lists items. The server decides every status itself. */
import type { Comment } from "../comments";
import {
  ITEM_STATUSES,
  type ItemReview,
  type ItemStatus,
  type RequestedChange,
  REVIEW_STEPS,
  type ReviewState,
  type ReviewStep,
} from "../contract";
import type { ReviewItem } from "../items";
import { commentsOn, isBlocking } from "../places";

/** The sections of the Review list, in the order in which a reviewer works. */
const SECTIONS = [
  ["feedback", "With feedback"],
  ["ready", "Ready to review"],
  ["outdated", "Changed since approval"],
  ["send", "Changes to send"],
  ["decide", "Needs design decisions"],
  ["building", "Waiting on changes"],
  ["waiting", "Waiting on dependencies"],
] as const satisfies readonly [Exclude<ItemStatus, "approved">, string][];

/**
 * The status that a person sees. The server counts an item with an approval as
 * approved. It is only proposed until the default branch has the approval.
 */
export type ShownStatus = ItemStatus | "proposed";

export const SHOWN_STATUSES = {
  ...ITEM_STATUSES,
  proposed: "Proposed",
} as const satisfies Record<ShownStatus, string>;

export const shownStatus = ({
  status,
  approval,
}: Pick<ItemReview, "status" | "approval">): ShownStatus =>
  status === "approved" && approval ? approval.standing : status;

/** `promote` sets the tag `agreed` too, also when nobody approved anything. */
export const storyTagText = (
  tag: NonNullable<ReviewItem["status"]>,
  promoted: ItemReview["promoted"],
): string =>
  `Story tag: ${tag}${tag === "agreed" && promoted ? ", promoted without a review" : ""}`;

export const STEP_NAMES = {
  decisions: "Design decisions",
  changes: "Requested changes",
  dependencies: "Dependencies",
  variations: "Variations",
  checks: "Checks",
  comments: "Comments",
  approve: "Approve",
} as const satisfies Record<ReviewStep, string>;

export interface ListSection {
  title: string;
  items: ReviewItem[];
}

export function reviewSections(
  items: readonly ReviewItem[],
  state: ReviewState,
): ListSection[] {
  return SECTIONS.map(([status, title]) => ({
    title,
    items: items.filter(({ id }) => state.items[id]?.status === status),
  })).filter((section) => section.items.length > 0);
}

/** The item at the top of the Review list. */
export function firstToReview(
  items: readonly ReviewItem[],
  state: ReviewState,
): ReviewItem | null {
  return reviewSections(items, state)[0]?.items[0] ?? null;
}

export function countOpen(state: ReviewState): number {
  return Object.values(state.items).filter(
    ({ status }) => status !== "approved",
  ).length;
}

/** For the places that list open items, when there are none. */
export const nothingOpenText = ({
  items,
}: {
  items: Record<string, Pick<ItemReview, "status" | "approval">>;
}): string =>
  Object.values(items).some((review) => shownStatus(review) === "proposed")
    ? "Every item is proposed or approved."
    : "Every item is approved.";

export function isStepDone(review: ItemReview, step: ReviewStep): boolean {
  if (step === "approve") return review.status === "approved";
  // An open decision has not asked for its change yet.
  if (step === "changes" && !isStepDone(review, "decisions")) return false;
  // A comment suspends them. Approval waits for the comment, and names no step
  // for the variations.
  if (step === "variations" && review.variations.some((one) => !one.isApproved))
    return false;
  return review.missing.every((missing) => missing.step !== step);
}

/**
 * True while the approval file covers the item as it is. The server then refuses
 * to take back a variation. An item that waits for another one is covered too,
 * and so is one with a check that failed after the approval. A waiver ends that.
 */
export const isCovered = ({
  approval,
}: Pick<ItemReview, "approval">): boolean =>
  approval?.reasons.every((reason) => reason === "checks") ?? false;

/**
 * True when only a comment holds up the approval. A comment on the whole item
 * or on a design flags no variation, and still counts.
 */
export const waitsForComment = (
  id: string,
  review: Pick<ItemReview, "approval">,
  comments: readonly Comment[],
): boolean => isCovered(review) && commentsOn(id, comments).some(isBlocking);

/**
 * "Mark all done" is only for these. Agents see a change when the reviewer
 * marks it as done, so a draft needs a click of its own.
 */
export const isWithAgents = ({
  state,
}: Pick<RequestedChange, "state">): boolean =>
  state === "sent" || state === "addressed";

/**
 * What else the code needs, such as a second file with the same component id.
 * The server lists these after one sentence for each of the `open` changes.
 */
export function otherChanges(
  { missing }: Pick<ItemReview, "missing">,
  open: number,
): string[] {
  return missing
    .filter(({ step }) => step === "changes")
    .slice(open)
    .map(({ text }) => text);
}

/** Approve comes last, so it opens when nothing else is missing. */
export function firstOpenStep(review: ItemReview): ReviewStep {
  return (
    REVIEW_STEPS.find((step) =>
      review.missing.some((missing) => missing.step === step),
    ) ?? "approve"
  );
}

/**
 * Proposed and approved items need nothing. A blocked item cannot be reviewed
 * yet, so the lists show it in gray.
 */
export type Emphasis = "approved" | "active" | "blocked";
export function emphasisOf(status: ShownStatus): Emphasis {
  switch (status) {
    case "proposed":
    case "approved":
      return "approved";
    case "feedback":
    case "send":
    case "outdated":
    case "ready":
      return "active";
    case "decide":
    case "building":
    case "waiting":
      return "blocked";
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

/**
 * The item after its approval. A draft moves to another folder, and Storybook
 * can give it a new id. Its story file keeps its name.
 */
export function findAfterMove(
  { id, file }: Pick<ReviewItem, "id" | "file">,
  items: readonly ReviewItem[],
): ReviewItem | null {
  const same = items.find((item) => item.id === id);
  if (same) return same;
  const nameOf = (path: string) => path.split("/").at(-1);
  const [found, ...others] = items.filter(
    (item) => item.group !== "Drafts" && nameOf(item.file) === nameOf(file),
  );
  return found && others.length === 0 ? found : null;
}

/** The approved items that a change to these items would open again. */
export function reopenedBy(
  ids: readonly string[],
  state: ReviewState,
): string[] {
  const found = new Set<string>();
  const queue = [...ids];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    if (found.has(id)) continue;
    found.add(id);
    queue.push(...(state.items[id]?.usedBy ?? []));
  }
  return [...found].filter((id) => state.items[id]?.status === "approved");
}

/**
 * The item to approve before this one. A dependency can wait for its own
 * dependencies, so the search goes on until it finds one that waits for nothing.
 */
export function nextDependency(id: string, state: ReviewState): string | null {
  const seen = new Set([id]);
  const queue = [id];
  const open: string[] = [];
  for (const current of queue)
    for (const used of state.items[current]?.uses ?? []) {
      if (seen.has(used)) continue;
      seen.add(used);
      queue.push(used);
      if (state.items[used] && state.items[used].status !== "approved")
        open.push(used);
    }
  return (
    open.find((used) => state.items[used]?.status !== "waiting") ??
    open[0] ??
    null
  );
}
