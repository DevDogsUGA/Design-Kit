import { Check, CheckCircle2, LoaderCircle, Undo2 } from "lucide-react";
import { useState } from "react";
import type { ApprovalPlan, ApprovalState, ItemReview } from "../contract";
import type { ReviewItem } from "../items";
import { FailureNote, useAction, useStudio } from "./context";
import { type Failure, useApprovalPlan } from "./data";
import { Dialog } from "./dialog";
import { isCovered } from "./status";
import { StudioLink } from "./ui";

/** The last approval that this page started. It can run for a minute. */
export interface Approval {
  item: string;
  isRunning: boolean;
  failure: Failure | null;
}

const dates = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
});

function dateOf(text: string): string {
  const date = new Date(text);
  // A person can edit the approval file.
  return Number.isNaN(date.getTime()) ? text : dates.format(date);
}

/** Who approved the item, and why that no longer counts. */
export function ApprovalNote({
  review,
  approval: { by, at, outdated },
}: {
  review: ItemReview;
  approval: ApprovalState;
}) {
  if (outdated.length === 0)
    return (
      <p className="approvalNote">
        <strong className="done">
          <CheckCircle2 />
          Approved
        </strong>{" "}
        by {by} on {dateOf(at)}.
      </p>
    );
  return (
    <div className="notice">
      <p>
        {isCovered(review)
          ? `${by} approved this version on ${dateOf(at)}. The approval does not count while a check fails:`
          : `${by} approved an earlier version on ${dateOf(at)}. The approval no longer counts:`}
      </p>
      <ul>
        {outdated.map((reason) => (
          <li key={reason}>{reason}</li>
        ))}
      </ul>
    </div>
  );
}

export function ApproveStep({
  item,
  review,
  approval,
}: {
  item: ReviewItem;
  review: ItemReview;
  approval: Approval | null;
}) {
  const { state, links } = useStudio();
  const [isWithdrawing, setWithdrawing] = useState(false);
  const running = state?.approving ?? null;
  const mine = approval?.item === item.id ? approval : null;
  const isApproved = review.status === "approved";
  const isRunning = running?.item === item.id || mine?.isRunning === true;
  return (
    <div className="approve">
      {review.approval && (
        <ApprovalNote review={review} approval={review.approval} />
      )}
      {review.missing.length > 0 && (
        <>
          <p>
            {isCovered(review)
              ? "Before the approval counts again:"
              : `Before you can approve ${item.name}:`}
          </p>
          <ul className="missing">
            {review.missing.map(({ step, text }) => (
              <li key={step + text}>
                {step === "approve" ? (
                  text
                ) : (
                  <StudioLink href={links.review(item, step)}>
                    {text}
                  </StudioLink>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {!isApproved && review.missing.length === 0 && !isRunning && (
        <p>
          Everything is reviewed. Approve writes the approval file. A draft also
          moves to its final folder.
        </p>
      )}
      {isRunning && (
        <p role="status" className="running">
          <LoaderCircle />
          {/* The server names a step at the next poll. */}
          {running?.step ?? "Starting the approval"}
        </p>
      )}
      {running && running.item !== item.id && (
        <p role="status">Another approval is running.</p>
      )}
      <FailureNote failure={mine?.failure ?? null} />
      {review.approval && (
        <button
          type="button"
          disabled={running !== null}
          onClick={() => setWithdrawing(true)}
        >
          <Undo2 />
          Withdraw approval
        </button>
      )}
      {isWithdrawing && (
        <WithdrawDialog item={item} onClose={() => setWithdrawing(false)} />
      )}
    </div>
  );
}

function WithdrawDialog({
  item,
  onClose,
}: {
  item: ReviewItem;
  onClose: () => void;
}) {
  const { run, isRunning, failure } = useAction();
  return (
    <Dialog title={`Withdraw the approval of ${item.name}?`} onClose={onClose}>
      {(close) => (
        <>
          <p>
            This deletes the approval file. The component stays where it is, and
            items that use it wait for a new approval.
          </p>
          <FailureNote failure={failure} />
          <footer>
            <button type="button" onClick={close}>
              Cancel
            </button>
            <button
              type="button"
              className="danger"
              disabled={isRunning}
              onClick={() =>
                void run({ type: "withdraw", item: item.id }).then(
                  ({ ok }) => ok && close(),
                )
              }
            >
              Withdraw approval
            </button>
          </footer>
        </>
      )}
    </Dialog>
  );
}

/** Opens a dialog that shows what Approve does before it runs. */
export function ApproveButton({
  item,
  review,
  approval,
  onApprove,
}: {
  item: ReviewItem;
  review: ItemReview;
  approval: Approval | null;
  onApprove: (source: string) => void;
}) {
  /** The source when the dialog opened. The reviewer decided about that one. */
  const [opened, setOpened] = useState<string | null>(null);
  const isRunning =
    approval?.isRunning === true || useStudio().state?.approving != null;
  return (
    <>
      <button
        type="button"
        className="primary"
        disabled={review.missing.length > 0 || isRunning}
        onClick={() => setOpened(review.source)}
      >
        <Check />
        Approve
      </button>
      {opened !== null && (
        <ApproveDialog
          item={item}
          onClose={() => setOpened(null)}
          onApprove={() => onApprove(opened)}
        />
      )}
    </>
  );
}

function ApproveDialog({
  item,
  onClose,
  onApprove,
}: {
  item: ReviewItem;
  onClose: () => void;
  onApprove: () => void;
}) {
  const plan = useApprovalPlan(item.id);
  const { state } = useStudio();
  const canRun = plan.status === "ready" && plan.value.problem === null;
  return (
    <Dialog title={`Approve ${item.name}`} onClose={onClose}>
      {(close) => (
        <>
          {plan.status === "loading" && <p>Loading the file changes.</p>}
          {plan.status === "failed" && <p role="alert">{plan.error}</p>}
          {plan.status === "ready" && <Plan plan={plan.value} />}
          {canRun && state?.reviewer && (
            <p>The approval file names {state.reviewer} as the reviewer.</p>
          )}
          <footer>
            <button type="button" onClick={close}>
              Cancel
            </button>
            <button
              type="button"
              className="primary"
              disabled={!canRun}
              onClick={() => {
                close();
                onApprove();
              }}
            >
              <Check />
              Approve
            </button>
          </footer>
        </>
      )}
    </Dialog>
  );
}

const CHANGES = {
  create: "New",
  update: "Changed",
  move: "Moved",
  delete: "Deleted",
} as const satisfies Record<ApprovalPlan["files"][number]["change"], string>;

function Plan({ plan }: { plan: ApprovalPlan }) {
  return (
    <>
      {plan.problem !== null && <p role="alert">{plan.problem}</p>}
      {plan.files.length > 0 && (
        <>
          <p>Approve changes these files, then runs the checks of the app.</p>
          <ul className="fileChanges">
            {plan.files.map(({ path, change, to }) => (
              <li key={`${change} ${path}`}>
                <small className={change}>{CHANGES[change]}</small>
                <span>
                  <code>{path}</code>
                  {to !== undefined && (
                    <>
                      {" to "}
                      <code>{to}</code>
                    </>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
