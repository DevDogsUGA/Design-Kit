import { Check, ChevronDown, ChevronRight, LockKeyhole } from "lucide-react";
import type { ReactNode } from "react";
import {
  type ItemReview,
  REVIEW_STEPS,
  type ReviewState,
  type ReviewStep,
} from "../contract";
import type { ReviewItem } from "../items";
import { type Approval, ApproveButton, ApproveStep } from "./approve";
import {
  changesOf,
  otherChangesOf,
  RequestedChanges,
  SendChanges,
} from "./changes";
import type { CheckRun, Reports } from "./check-run";
import { Checks, CheckSummary } from "./checks";
import { count, useStudio } from "./context";
import { decisionsOf, DesignDecisions } from "./decisions";
import { Hierarchy } from "./hierarchy";
import {
  firstOpenStep,
  isStepDone,
  nextDependency,
  STEP_NAMES,
} from "./status";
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
  onApprove: (source: string) => void;
}

export function ReviewPanel(props: ReviewPanelProps) {
  const { item, step, review, state } = props;
  return (
    <>
      <div className="scroll steps">
        {REVIEW_STEPS.map((id, index) => (
          <Step
            key={id}
            number={index + 1}
            title={STEP_NAMES[id]}
            meta={<Meta step={id} {...{ item, review, state }} />}
            isDone={isStepDone(review, id)}
            isOpen={step === id}
            isLocked={isLocked(review, id)}
            id={id}
            item={item}
          >
            {step === id && <Body {...props} step={id} />}
          </Step>
        ))}
      </div>
      <footer>
        <SendChanges item={item} state={state} />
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
  isOpen,
  isLocked: hasLock,
  children,
}: {
  id: ReviewStep;
  item: ReviewItem;
  number: number;
  title: string;
  meta: ReactNode;
  isDone: boolean;
  isOpen: boolean;
  isLocked: boolean;
  children: ReactNode;
}) {
  const { links } = useStudio();
  const isComplete = isDone && !hasLock;
  return (
    <section
      className={cls("step", isComplete && "complete", isOpen && "open")}
    >
      <h2>
        <StudioLink
          href={links.review(item, id)}
          aria-current={isOpen ? "step" : undefined}
        >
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
        </StudioLink>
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
      return variations.length > 0 && <CheckSummary variations={variations} />;
    case "comments":
      return "None";
    case "approve":
      return review.status === "approved" && "Approved";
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
    // TODO(comments): The interface half of phase 3 lists the threads here.
    case "comments":
      return <p>{item.name} has no comments.</p>;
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
  const { project, links } = useStudio();
  if (review.status === "approved")
    return (
      <StudioLink className="button" href={links.library(item)}>
        Open in Library
      </StudioLink>
    );
  const open = firstOpenStep(review);
  const reason = review.missing.find((missing) => missing.step === open)?.text;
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
            Open {dependency.name}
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
