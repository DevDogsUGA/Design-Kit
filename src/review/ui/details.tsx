import { ChevronRight, ExternalLink, RotateCcw, Shapes } from "lucide-react";
import type { MouseEvent } from "react";
import type { SiteView } from "../address";
import type { ItemReview, ReviewState } from "../contract";
import type { ReviewItem, ReviewStory } from "../items";
import { unsentFeedback } from "../feedback";
import { countOpenThreads, threadsOf } from "../places";
import { pagesOf } from "../site";
import { useLostDrafts } from "./strays";
import { listFields, type PropField, type PropValue } from "../props";
import type { Annotations } from "./annotations";
import type { Prepared } from "./app";
import { ApprovalNote, PromotionNote } from "./approve";
import { Checks, CheckSummary } from "./checks";
import type { CheckRun, Reports } from "./check-run";
import { Comments } from "./comments";
import { useStudio } from "./context";
import { type Loaded, useProps } from "./data";
import { DecisionSummary } from "./decisions";
import { type OnSent, SendFeedback } from "./feedback";
import { Hierarchy } from "./hierarchy";
import { PageComments } from "./page-comments";
import { PagesOfItem } from "./site";
import { isCovered, SHOWN_STATUSES, shownStatus, storyTagText } from "./status";
import { Section, StudioLink } from "./ui";

type Args = Record<string, PropValue>;

export function Details({
  item,
  stories,
  selected,
  story,
  prepared,
  args,
  checks,
  reports,
  tool,
  shown,
  onSent,
  onStory,
  onArgs,
}: {
  item: ReviewItem;
  /** The stories of the designs on screen. */
  stories: readonly ReviewStory[];
  /** Slugs of the stories on screen. */
  selected: readonly string[];
  /** The story whose props the fields edit. */
  story: ReviewStory;
  prepared: Prepared | undefined;
  args: Args;
  checks: CheckRun;
  reports: Reports;
  tool: Annotations;
  /** Set while pages are on screen, so no story shows and no props change. */
  shown: SiteView | null;
  onSent: OnSent;
  onStory: (slug: string, event: MouseEvent) => void;
  onArgs: (args: Args) => void;
}) {
  const { project, state, site, storybook } = useStudio();
  const isOnSite = shown !== null;
  const pages = pagesOf(item.id, site.pages);
  // A design of the item is another component of the app's Storybook.
  const component = story.id.slice(0, story.id.lastIndexOf("--"));
  const review = state?.items[item.id];
  // Storybook cannot read the props of a draft while an approval moves it.
  const isMoving =
    state !== null && (state.approving?.item === item.id || !review);
  const docgen = useProps(
    item.kind === "component" && !isMoving && !isOnSite ? component : null,
    storybook.run,
  );
  const page = item.kind === "docs" ? "docs" : "story";
  return (
    <div className="scroll">
      <section className="about">
        {/* The tag is no status of the review, and "proposed" is in both. */}
        {item.status && (
          <strong>{storyTagText(item.status, review?.promoted ?? null)}</strong>
        )}
        <code>{item.file}</code>
        <a
          href={`${project.storybook}/?path=/${page}/${story.id}`}
          target="_blank"
          rel="noreferrer"
        >
          Open in Storybook
          <ExternalLink />
        </a>
        {review && <ReviewStatus item={item} review={review} />}
        {review && <PromotionNote promoted={review.promoted} />}
      </section>
      {item.kind === "component" && (
        <>
          <Section
            id="details.stories"
            title="Stories"
            meta={<small>{stories.length}</small>}
          >
            <ul className="storyList">
              {stories.map(({ slug, name }) => (
                <li key={slug}>
                  <button
                    type="button"
                    aria-pressed={!isOnSite && selected.includes(slug)}
                    onClick={(event) => onStory(slug, event)}
                  >
                    <Shapes />
                    <span>{name}</span>
                  </button>
                </li>
              ))}
            </ul>
          </Section>
          {!isOnSite && (
            <Props
              key={story.id}
              story={story}
              docgen={docgen}
              prepared={prepared}
              args={args}
              onArgs={onArgs}
            />
          )}
        </>
      )}
      {site.pages.length > 0 && item.kind === "component" && (
        <Section
          id="details.site"
          title="See it on the site"
          meta={<small>{pages.length}</small>}
        >
          <PagesOfItem item={item} pages={pages} />
        </Section>
      )}
      {shown && <PageComments {...{ tool, onSent }} site={shown} hasItem />}
      {state && review && (
        <ReviewDetails
          {...{ item, state, review, checks, reports, tool, onSent }}
        />
      )}
    </div>
  );
}

function ReviewStatus({
  item,
  review,
}: {
  item: ReviewItem;
  review: ItemReview;
}) {
  const { links } = useStudio();
  const isApproved = review.status === "approved";
  return (
    <div className="itemStatus">
      {isApproved && review.approval ? (
        <ApprovalNote review={review} approval={review.approval} />
      ) : (
        <strong>{SHOWN_STATUSES[shownStatus(review)]}</strong>
      )}
      <StudioLink
        className={isApproved ? "button" : "button primary"}
        href={links.review(item)}
      >
        Open review
        <ChevronRight />
      </StudioLink>
    </div>
  );
}

/** What the review knows about the item. The Review changes it. */
function ReviewDetails({
  item,
  state,
  review,
  checks,
  reports,
  tool,
  onSent,
}: {
  item: ReviewItem;
  state: ReviewState;
  review: ItemReview;
  checks: CheckRun;
  reports: Reports;
  tool: Annotations;
  onSent: OnSent;
}) {
  const threads = threadsOf(item.id, state.comments);
  const open = countOpenThreads(threads);
  const lost = useLostDrafts(item.id).length;
  const isAsked = threads.some(({ id }) => id === tool.focused);
  return (
    <>
      {threads.length + lost > 0 && (
        <Section
          id="details.comments"
          title="Comments"
          opener={isAsked ? tool.opened : 0}
          meta={<small>{open > 0 ? `${open} open` : "None open"}</small>}
        >
          <Comments key={item.id} item={item} tool={tool} />
          <SendFeedback
            key={`send ${item.id}`}
            {...{ state, onSent }}
            unsent={unsentFeedback(state, item.id)}
          />
        </Section>
      )}
      {review.decisions.length > 0 && (
        <Section id="details.design" title="Design">
          <DecisionSummary item={item} state={state} />
        </Section>
      )}
      <Section id="details.hierarchy" title="Hierarchy">
        <Hierarchy key={item.id} area="library" item={item} state={state} />
      </Section>
      {review.variations.length > 0 && (
        <Section
          id="details.checks"
          title="Checks"
          meta={
            <small>
              <CheckSummary
                variations={review.variations}
                isApproved={isCovered(review)}
              />
            </small>
          }
        >
          <Checks {...{ item, review, checks, reports }} />
        </Section>
      )}
    </>
  );
}

function Props({
  story,
  docgen,
  prepared,
  args,
  onArgs,
}: {
  story: ReviewStory;
  docgen: Loaded<unknown>;
  prepared: Prepared | undefined;
  args: Args;
  onArgs: (args: Args) => void;
}) {
  const isLoading = !prepared || docgen.status === "loading";
  const fields = isLoading
    ? []
    : listFields({
        docgen: docgen.status === "ready" ? docgen.value : {},
        storyArgTypes: prepared.argTypes,
        initialArgs: prepared.initialArgs,
      });
  function change(field: PropField, value: PropValue | undefined) {
    const { [field.name]: _, ...rest } = args;
    onArgs(
      value === undefined || value === field.initial
        ? rest
        : { ...rest, [field.name]: value },
    );
  }
  return (
    <Section
      id="details.props"
      title="Props"
      className="propEditor"
      meta={<small>{story.name}</small>}
      action={
        <button
          type="button"
          className="link"
          disabled={Object.keys(args).length === 0}
          onClick={() => onArgs({})}
        >
          <RotateCcw />
          Reset
        </button>
      }
    >
      {fields.map((field) => (
        <label key={field.name} className="prop">
          <span title={field.description || undefined}>
            {field.name}
            {Object.hasOwn(args, field.name) && <i title="Edited" />}
          </span>
          <Control
            field={field}
            value={args[field.name] ?? field.initial}
            onChange={(value) => change(field, value)}
          />
        </label>
      ))}
      {docgen.status === "failed" && (
        <p role="alert">
          Storybook did not send the prop types. {docgen.error}
        </p>
      )}
      {docgen.status === "ready" && docgen.value === null && (
        <p>
          No prop types. The Storybook package of this framework does not read
          them, so this list has only the props that the story sets.
        </p>
      )}
      <p>
        {isLoading
          ? "Loading the props."
          : fields.length > 0
            ? "Edits change this preview only. They do not change the code."
            : "This story has no props to edit."}
      </p>
    </Section>
  );
}

function Control({
  field,
  value,
  onChange,
}: {
  field: PropField;
  value: PropValue | undefined;
  onChange: (value: PropValue | undefined) => void;
}) {
  switch (field.kind) {
    case "boolean":
      return (
        <input
          type="checkbox"
          checked={value === true}
          onChange={({ target }) =>
            onChange(
              target.checked || field.initial !== undefined
                ? target.checked
                : undefined,
            )
          }
        />
      );
    case "number":
      return (
        <input
          type="number"
          step="any"
          value={typeof value === "number" ? value : ""}
          onChange={({ target }) =>
            onChange(target.value === "" ? undefined : target.valueAsNumber)
          }
        />
      );
    case "select":
      return (
        <select
          value={value === undefined ? "" : field.options.indexOf(value)}
          onChange={({ target }) =>
            onChange(
              target.value === ""
                ? undefined
                : field.options[Number(target.value)],
            )
          }
        >
          {field.initial === undefined && <option value="">Unset</option>}
          {field.options.map((option, index) => (
            <option key={String(option)} value={index}>
              {String(option)}
            </option>
          ))}
        </select>
      );
    case "text": {
      const text = typeof value === "string" ? value : "";
      return (field.initial ?? "").length > 42 ? (
        <textarea
          rows={3}
          value={text}
          onChange={({ target }) => onChange(target.value)}
        />
      ) : (
        <input
          type="text"
          value={text}
          onChange={({ target }) => onChange(target.value)}
        />
      );
    }
    default: {
      const _exhaustive: never = field;
      return _exhaustive;
    }
  }
}
