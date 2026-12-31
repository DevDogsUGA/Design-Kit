import { Check, ChevronDown, ChevronRight, LockKeyhole } from "lucide-react";
import { type ReactNode, useState } from "react";
import {
  type ItemReview,
  REVIEW_STEPS,
  type ReviewState,
  type ReviewStep,
} from "../contract";
import { unsentFeedback } from "../feedback";
import type { ReviewItem } from "../items";
import { countOpenThreads, threadsOf } from "../places";
import type { Annotations } from "./annotations";
import {
  type Approval,
  ApproveButton,
  ApproveStep,
  PromotionNote,
  ReopenedNote,
  type SeenApproval,
} from "./approve";
import { changesOf, otherChangesOf, RequestedChanges } from "./changes";
import type { CheckRun, Reports } from "./check-run";
import { Checks, CheckSummary } from "./checks";
import { Comments } from "./comments";
import { count, useStudio } from "./context";
import { decisionsOf, DesignDecisions } from "./decisions";
import { type OnSent, SendFeedback } from "./feedback";
import { Hierarchy } from "./hierarchy";
import {
  firstOpenStep,
  isCovered,
  isStepDone,
  nextDependency,
  SHOWN_STATUSES,
  shownStatus,
  STEP_NAMES,
} from "./status";
import { useLostDrafts } from "./strays";
import { cls, StudioLink } from "./ui";
import type { VariationReview } from "./variation-review";
import { Variations } from "./variations";

interface ReviewPanelProps {
  item: ReviewItem;
  /** The step in the address. It is the one that is open. */
  step: ReviewStep | null;
  review: ItemReview;
  state: ReviewState;
  variations: VariationReview | null;
  checks: CheckRun;
  reports: Reports;
  approval: Approval | null;
  tool: Annotations;
  onSent: OnSent;
  onApprove: (seen: SeenApproval) => void;
}

export function ReviewPanel(props: ReviewPanelProps) {
  const { item, step, review, state, tool } = props;
  const threads = threadsOf(item.id, state.comments);
  const lost = useLostDrafts(item.id).length;
  /**
   * Open comments show next to the other steps. The reviewer can close them,
   * until they ask for a thread or for the step.
   */
  const at = [item.id, tool.opened, step === "comments"].join(" ");
  const [choice, setChoice] = useState<{ at: string; isOpen: boolean }>();
  const hasComments =
    choice?.at === at
      ? choice.isOpen
      : countOpenThreads(threads) + lost > 0 ||
        step === "comments" ||
        threads.some(({ id }) => id === tool.focused);
  return (
    <>
      <div className="scroll steps">
        {step !== "approve" && (
          <>
            <ReopenedNote item={item} review={review} />
            <PromotionNote promoted={review.promoted} />
          </>
        )}
        {REVIEW_STEPS.map((id, index) => (
          <Step
            key={id}
            number={index + 1}
            title={STEP_NAMES[id]}
            meta={<Meta step={id} {...{ item, review, state }} />}
            isDone={isStepDone(review, id)}
            isCurrent={step === id}
            isOpen={id === "comments" ? hasComments : step === id}
            onToggle={
              id === "comments"
                ? () => setChoice({ at, isOpen: !hasComments })
                : undefined
            }
            isLocked={isLocked(review, id)}
            id={id}
            item={item}
          >
            <Body {...props} step={id} />
          </Step>
        ))}
      </div>
      <footer>
        <SendFeedback
          key={item.id}
          unsent={unsentFeedback(state, item.id)}
          state={state}
          onSent={props.onSent}
        />
        <Next {...props} />
      </footer>
    </>
  );
}

/** Nothing to look at before the requested changes are in the code. */
function isLocked({ variations }: ItemReview, step: ReviewStep): boolean {
  return (
    (step === "variations" || step === "checks") && variations.length === 0
  );
}

function Step({
  id,
  item,
  number,
  title,
  meta,
  isDone,
  isCurrent,
  isOpen,
  onToggle,
  isLocked: hasLock,
  children,
}: {
  id: ReviewStep;
  item: ReviewItem;
  number: number;
  title: string;
  meta: ReactNode;
  isDone: boolean;
  isCurrent: boolean;
  isOpen: boolean;
  /** For a step that opens next to the current one. The others are links. */
  onToggle: (() => void) | undefined;
  isLocked: boolean;
  children: ReactNode;
}) {
  const { links } = useStudio();
  const isComplete = isDone && !hasLock;
  const current = isCurrent ? "step" : undefined;
  const head = (
    <>
      <i className="stepNumber">
        {isComplete ? <Check aria-label="Done" role="img" /> : number}
      </i>
      {title}
      <small>{meta}</small>
      {hasLock ? (
        <LockKeyhole role="img" aria-label="Locked" />
      ) : isOpen ? (
        <ChevronDown />
      ) : (
        <ChevronRight />
      )}
    </>
  );
  return (
    <section
      className={cls("step", isComplete && "complete", isOpen && "open")}
    >
      <h2>
        {onToggle ? (
          <button
            type="button"
            aria-expanded={isOpen}
            aria-current={current}
            onClick={onToggle}
          >
            {head}
          </button>
        ) : (
          <StudioLink href={links.review(item, id)} aria-current={current}>
            {head}
          </StudioLink>
        )}
      </h2>
      {isOpen && <div className="stepBody">{children}</div>}
    </section>
  );
}

function Meta({
  step,
  item,
  review,
  state,
}: {
  step: ReviewStep;
  item: ReviewItem;
  review: ItemReview;
  state: ReviewState;
}) {
  const { variations, uses } = review;
  switch (step) {
    case "decisions": {
      const all = decisionsOf(item, state);
      const settled = all.filter(({ isSettled }) => isSettled).length;
      return all.length > 0 ? `${settled} / ${all.length}` : "None";
    }
    case "changes": {
      const all = changesOf(item, state);
      const done = all.filter((change) => change.state === "done").length;
      if (all.length > 0) return `${done} / ${all.length} done`;
      return otherChangesOf(item, state).length > 0 ? "Fix the files" : "None";
    }
    case "dependencies": {
      const approved = uses.filter(
        (id) => state.items[id]?.status === "approved",
      ).length;
      return uses.length > 0 ? `${approved} / ${uses.length}` : "None";
    }
    case "variations": {
      const approved = variations.filter(({ isApproved }) => isApproved).length;
      return variations.length > 0 && `${approved} / ${variations.length}`;
    }
    case "checks":
      return (
        variations.length > 0 && (
          <CheckSummary
            variations={variations}
            isApproved={isCovered(review)}
          />
        )
      );
    case "comments": {
      const open = countOpenThreads(threadsOf(item.id, state.comments));
      return open > 0 ? `${open} open` : "None open";
    }
    case "approve":
      return (
        review.status === "approved" && SHOWN_STATUSES[shownStatus(review)]
      );
    default: {
      const _exhaustive: never = step;
      return _exhaustive;
    }
  }
}

function Body({
  item,
  step,
  review,
  state,
  variations,
  checks,
  reports,
  approval,
  tool,
}: ReviewPanelProps & { step: ReviewStep }) {
  switch (step) {
    case "decisions":
      return <DesignDecisions key={item.id} item={item} state={state} />;
    case "changes":
      return <RequestedChanges key={item.id} item={item} state={state} />;
    case "dependencies":
      return (
        <>
          <p>
            Approve the items that {item.name} uses first. A later change to one
            of them opens {item.name} again.
          </p>
          <Hierarchy key={item.id} area="review" item={item} state={state} />
        </>
      );
    case "variations":
      if (!variations) return <LockReason review={review} />;
      return <Variations item={item} review={review} current={variations} />;
    case "checks":
      if (isLocked(review, step)) return <LockReason review={review} />;
      return <Checks {...{ item, review, checks, reports }} />;
    case "comments":
      return <Comments key={item.id} item={item} tool={tool} />;
    case "approve":
      return <ApproveStep key={item.id} {...{ item, review, approval }} />;
    default: {
      const _exhaustive: never = step;
      return _exhaustive;
    }
  }
}

function LockReason({ review }: { review: ItemReview }) {
  const [first] = review.missing;
  return (
    <p>
      This step opens when agents have built the requested changes.
      {first && ` ${first.text}`}
    </p>
  );
}

/** The one thing to do next. Its button is always at the same place. */
function Next({
  item,
  step,
  review,
  state,
  variations,
  approval,
  onApprove,
}: ReviewPanelProps) {
  const { project, links, storybook } = useStudio();
  if (review.status === "approved")
    return (
      <StudioLink className="button" href={links.library(item)}>
        Open in Library
      </StudioLink>
    );
  const open = firstOpenStep(review);
  const reason =
    review.missing.find((missing) => missing.step === open)?.text ??
    (open === "approve" && step === "approve" && storybook.isStarting
      ? "Storybook is starting again."
      : undefined);
  const go = (label: string) =>
    step !== open && (
      <StudioLink className="button primary" href={links.review(item, open)}>
        {label}
        <ChevronRight />
      </StudioLink>
    );
  function action() {
    switch (open) {
      case "decisions":
        return go("Decide the design");
      case "changes":
        return go("Open requested changes");
      case "dependencies": {
        const id = nextDependency(item.id, state);
        const dependency = project.items.find((other) => other.id === id);
        return dependency ? (
          <StudioLink
            className="button primary"
            href={links.review(dependency)}
          >
            Review {dependency.name} first
            <ChevronRight />
          </StudioLink>
        ) : (
          go("Open dependencies")
        );
      }
      case "variations":
        return go("Review variations");
      case "checks":
        return go("Open checks");
      case "comments":
        return go("Open comments");
      case "approve":
        return step === "approve" ? (
          <ApproveButton {...{ item, review, approval, onApprove }} />
        ) : (
          go("Go to approval")
        );
      default: {
        const _exhaustive: never = open;
        return _exhaustive;
      }
    }
  }
  return (
    <>
      <small>
        {step === "variations" && variations && variations.pending.length > 0
          ? `${count(variations.pending.length, "variation")} left to approve`
          : reason}
      </small>
      {action()}
    </>
  );
}
