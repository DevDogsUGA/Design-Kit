import {
  Check,
  CheckCircle2,
  GitPullRequest,
  LoaderCircle,
  Undo2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type ApprovalPlan,
  type ApprovalState,
  DESIGN_FILE_NAME,
  isReviewFile,
  type ItemReview,
  type WithdrawalPlan,
} from "../contract";
import type { ReviewItem } from "../items";
import { count, FailureNote, useAction, useStudio } from "./context";
import { type Failure, useApprovalPlan, useWithdrawalPlan } from "./data";
import { Dialog } from "./dialog";
import { isCovered, SHOWN_STATUSES } from "./status";
import { StudioLink } from "./ui";

/** The last approval that this page started. It can run for a minute. */
export interface Approval {
  item: string;
  isRunning: boolean;
  failure: Failure | null;
  /** Approve would change other files than its dialog listed. */
  hasOtherPlan?: boolean;
}

/**
 * What the page says about an approval that the server refused. The dialog opens
 * again only for the Storybook whose previews the reviewer saw.
 */
export function refusedApproval(
  item: string,
  failure: Failure & { hasOtherPlan?: boolean },
  { askedAt, now }: Record<"askedAt" | "now", number>,
): Approval {
  const hasOtherPlan = failure.hasOtherPlan === true && askedAt === now;
  return {
    ...{ item, isRunning: false, hasOtherPlan },
    failure:
      failure.hasOtherPlan === true && !hasOtherPlan
        ? {
            error:
              "Storybook started again after you clicked Approve, and Approve would now change other files. Look at the new previews, then approve again.",
          }
        : failure,
  };
}

/** What was on screen when the reviewer pressed Approve. */
export interface SeenApproval {
  source: string;
  /** `ApprovalPlan.version`. */
  plan: string;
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

/** Who proposed or approved the item, and why that no longer counts. */
export function ApprovalNote({
  review,
  approval: { by, at, standing, outdated, reasons },
}: {
  review: ItemReview;
  approval: ApprovalState;
}) {
  // A comment, or another item, can hold up an approval that is still right.
  if (outdated.length === 0 && review.status !== "approved")
    return (
      <p className="notice">
        {by} {standing} this version on {dateOf(at)}. The approval does not
        count yet.
      </p>
    );
  if (outdated.length === 0)
    return (
      <p className="approvalNote">
        <strong className="done">
          {standing === "approved" ? <CheckCircle2 /> : <GitPullRequest />}
          {SHOWN_STATUSES[standing]}
        </strong>{" "}
        by {by} on {dateOf(at)}.
        {standing === "proposed" &&
          " It is approved when this approval is on the default branch."}
      </p>
    );
  return (
    <div className="notice">
      <p>
        {reasons.every((reason) => reason === "missing")
          ? `${by} ${standing} this item on ${dateOf(at)}. The approval does not count now:`
          : isCovered(review)
            ? `${by} ${standing} this version on ${dateOf(at)}. The approval does not count while a check fails:`
            : `${by} ${standing} an earlier version on ${dateOf(at)}. The approval no longer counts:`}
      </p>
      <ul>
        {outdated.map((reason) => (
          <li key={reason}>{reason}</li>
        ))}
      </ul>
    </div>
  );
}

/** For a component that `design-kit promote` moved and nobody reviewed. */
export function PromotionNote({ promoted }: Pick<ItemReview, "promoted">) {
  if (!promoted) return null;
  return (
    <p className="notice">
      Promoted without a review on {dateOf(promoted.at)} by {promoted.by}.
      Nobody has approved it yet.
    </p>
  );
}

/** What opened an approved item again. The Approve step lists all of it. */
export function ReopenedNote({
  item,
  review,
}: {
  item: ReviewItem;
  review: ItemReview;
}) {
  const { links } = useStudio();
  const [first, ...others] = review.approval?.outdated ?? [];
  // The Checks step says which check failed.
  if (first === undefined || isCovered(review)) return null;
  return (
    <p className="notice reopened">
      The last approval does not count now: {first}
      {others.length > 0 &&
        `, and ${count(others.length, "more reason")}`}.{" "}
      <StudioLink href={links.review(item, "approve")}>Show details</StudioLink>
    </p>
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
  const { state, links, storybook } = useStudio();
  /**
   * The approval that the reviewer wants to withdraw. A newer one can arrive
   * while the dialog is open.
   */
  const [withdrawn, setWithdrawn] = useState<string | null>(null);
  const { run, isRunning: isSending, failure } = useAction();
  const running = state?.approving ?? null;
  const mine = approval?.item === item.id ? approval : null;
  const isApproved = review.status === "approved";
  const isRunning = running?.item === item.id || mine?.isRunning === true;
  return (
    <div className="approve">
      {review.approval && (
        <ApprovalNote review={review} approval={review.approval} />
      )}
      <PromotionNote promoted={review.promoted} />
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
          moves to its final folder. The item is then proposed, until the
          approval is on the default branch.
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
      {storybook.isStarting && (
        <p role="status">Storybook is starting again.</p>
      )}
      <FailureNote failure={mine?.failure ?? null} />
      <FailureNote failure={failure} />
      {review.approval && (
        <button
          type="button"
          disabled={running !== null || isSending}
          onClick={() => setWithdrawn(review.approval?.at ?? null)}
        >
          <Undo2 />
          Withdraw approval
        </button>
      )}
      {withdrawn !== null && (
        <WithdrawDialog
          item={item}
          standing={review.approval?.standing ?? "proposed"}
          onClose={() => setWithdrawn(null)}
          onWithdraw={(plan) =>
            void run({
              type: "withdraw",
              item: item.id,
              approvedAt: withdrawn,
              plan,
            })
          }
        />
      )}
    </div>
  );
}

/** What Withdraw does. The dialog shows it first. */
export function WithdrawalNote({
  item: { name, file },
  standing,
  plan: { files, problem },
}: {
  item: Pick<ReviewItem, "name" | "file">;
  standing: ApprovalState["standing"];
  plan: WithdrawalPlan;
}) {
  if (problem !== null) return <p role="alert">{problem}</p>;
  const changes = (path: string) => files.some((one) => one.path === path);
  return (
    <>
      <p>
        Withdraw changes these files. {name} stays in its folder, and items that
        use it wait for a new approval.
      </p>
      <FileChanges files={files} />
      {changes(file) && <p>The story gets the tag proposed again.</p>}
      {changes("design-kit.json") && (
        <p>design-kit.json lists it as not approved yet.</p>
      )}
      {standing === "approved" && (
        <p>
          The default branch keeps the approval until this change is merged.
        </p>
      )}
    </>
  );
}

function WithdrawDialog({
  item,
  standing,
  onClose,
  onWithdraw,
}: {
  item: ReviewItem;
  standing: ApprovalState["standing"];
  onClose: () => void;
  onWithdraw: (plan: string) => void;
}) {
  const plan = useWithdrawalPlan(item.id);
  return (
    <Dialog title={`Withdraw the approval of ${item.name}?`} onClose={onClose}>
      {(close) => (
        <>
          {plan.status === "loading" && <p>Loading the file changes.</p>}
          {plan.status === "failed" && <p role="alert">{plan.error}</p>}
          {plan.status === "ready" && (
            <WithdrawalNote {...{ item, standing }} plan={plan.value} />
          )}
          <footer>
            <button type="button" onClick={close}>
              Cancel
            </button>
            <button
              type="button"
              className="danger"
              disabled={plan.status !== "ready" || plan.value.problem !== null}
              onClick={() => {
                if (plan.status !== "ready") return;
                // An error shows next to the approval that is there now.
                close();
                onWithdraw(plan.value.version);
              }}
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
  onApprove: (seen: SeenApproval) => void;
}) {
  const [opened, setOpened] = useState<{
    /** From that moment. The reviewer decided about this one. */
    source: string;
    run: number;
    /** Why the dialog is open again. */
    failure: Failure | null;
  } | null>(null);
  const { state, storybook } = useStudio();
  const isRunning = approval?.isRunning === true || state?.approving != null;
  /** The run at the click on Approve in this dialog. Null after its answer. */
  const askedAt = useRef<number | null>(null);
  useEffect(() => {
    if (approval?.isRunning) return;
    // The dialog opens again, and loads the new list.
    if (askedAt.current === storybook.run && approval?.hasOtherPlan)
      setOpened({
        source: review.source,
        run: storybook.run,
        failure: approval.failure,
      });
    askedAt.current = null;
    // Only the answer opens it.
  }, [approval]);
  return (
    <>
      <button
        type="button"
        className="primary"
        disabled={
          review.missing.length > 0 || isRunning || storybook.isStarting
        }
        title={
          storybook.isStarting ? "Storybook is starting again." : undefined
        }
        onClick={() =>
          setOpened({
            source: review.source,
            run: storybook.run,
            failure: null,
          })
        }
      >
        <Check />
        Approve
      </button>
      {opened !== null && opened.run === storybook.run && (
        <ApproveDialog
          item={item}
          failure={opened.failure}
          onClose={() => setOpened(null)}
          onApprove={(plan) => {
            askedAt.current = opened.run;
            onApprove({ source: opened.source, plan });
          }}
        />
      )}
    </>
  );
}

function ApproveDialog({
  item,
  failure,
  onClose,
  onApprove,
}: {
  item: ReviewItem;
  /** Why the dialog is open again. */
  failure: Failure | null;
  onClose: () => void;
  onApprove: (plan: string) => void;
}) {
  const plan = useApprovalPlan(item.id);
  const { state, storybook } = useStudio();
  const listed =
    plan.status === "ready" && plan.value.problem === null
      ? plan.value.version
      : null;
  return (
    <Dialog title={`Approve ${item.name}`} onClose={onClose}>
      {(close) => (
        <>
          <FailureNote failure={failure} />
          {storybook.isStarting && (
            <p role="status">Storybook is starting again.</p>
          )}
          {plan.status === "loading" && <p>Loading the file changes.</p>}
          {plan.status === "failed" && <p role="alert">{plan.error}</p>}
          {plan.status === "ready" && <Plan plan={plan.value} />}
          {listed !== null && state?.reviewer && (
            <p>The approval file names {state.reviewer} as the reviewer.</p>
          )}
          <footer>
            <button type="button" onClick={close}>
              Cancel
            </button>
            <button
              type="button"
              className="primary"
              disabled={listed === null || storybook.isStarting}
              onClick={() => {
                if (listed === null) return;
                close();
                onApprove(listed);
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

function Plan({ plan: { files, problem } }: { plan: ApprovalPlan }) {
  const code = files.filter(({ path }) => !isReviewFile(path));
  const records = files.filter(({ path }) => isReviewFile(path));
  const approvals = records.filter(({ path }) => path !== DESIGN_FILE_NAME);
  return (
    <>
      {problem !== null && <p role="alert">{problem}</p>}
      {code.length > 0 && (
        <>
          <p>Approve changes these files, then runs the checks of the app.</p>
          <FileChanges files={code} />
        </>
      )}
      {records.length > 0 && (
        <>
          <p>
            {code.length > 0 ? "It also saves" : "Approve saves"} the review in{" "}
            {records.length > 1 ? "these files" : "this file"}.
            {approvals.length > 1 &&
              " The approvals of other items stay valid."}
          </p>
          <FileChanges files={records} />
        </>
      )}
    </>
  );
}

function FileChanges({ files }: Pick<ApprovalPlan, "files">) {
  return (
    <ul className="fileChanges">
      {files.map(({ path, change, to }) => (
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
  );
}
