/**
 * What a tool tells an agent about the review. Everything comes from the state
 * that agents may see. The texts are short, because an agent pays for each one.
 */
import { BUILT, formatAddress, formatSiteAddress } from "./address";
import type { Comment, ReviewEvent } from "./comments";
import {
  ITEM_STATUSES,
  type RequestedChange,
  type ReviewState,
  type Variation,
} from "./contract";
import type { ReviewItem } from "./items";
import { pageAt, type SiteRoute } from "./site";
import { askedIn } from "./threads";

/** `origin` is the address of the studio. */
export interface Work {
  state: ReviewState;
  origin: string;
  /** Of the site. Empty when no comment needs them. */
  pages: readonly SiteRoute[];
}

const timeText = (at: number) => new Date(at).toISOString();
const itemOf = ({ project }: ReviewState, id: string | null) =>
  project.items.find((item) => item.id === id);
const statusOf = (state: ReviewState, id: string) => {
  const review = state.items[id];
  return review && ITEM_STATUSES[review.status];
};

export function describeComment(work: Work, comment: Comment) {
  const { place, element, addressed } = comment;
  const [source] = element?.sources ?? [];
  return {
    id: comment.id,
    version: askedIn(comment),
    number: comment.number,
    item: comment.item,
    status: comment.isResolved ? "resolved" : addressed ? "addressed" : "open",
    severity: comment.severity,
    text: comment.text,
    by: comment.by,
    at: timeText(comment.at),
    ...(comment.isAboutOldCode && {
      note: "The code changed between the click and this comment.",
    }),
    ...(element && {
      element: {
        name: element.name,
        ...(source?.component !== undefined && { component: source.component }),
        ...(source && { source: sourceText(source) }),
        // The components around it, from the inside out.
        usedIn: element.sources
          .slice(1, 6)
          .map((other) =>
            other.component === undefined
              ? sourceText(other)
              : `${other.component} (${sourceText(other)})`,
          ),
        selector: element.path,
        text: element.text,
        html: element.html,
      },
    }),
    ...(place && { place: describePlace(work, place) }),
    replies: comment.replies.map(({ by, text, at }) => ({
      ...{ by, text },
      at: timeText(at),
    })),
    ...(addressed && {
      addressed: { ...addressed, at: timeText(addressed.at) },
    }),
  };
}

/** Vite writes an absolute path as /@fs/<path>, and others from the app. */
function sourceText({ file, line }: { file: string; line: number }): string {
  const path = file.replace(/\?.*$/, "");
  const name = path.startsWith("/@fs/")
    ? path.slice("/@fs".length).replace(/^\/(?=[A-Za-z]:)/, "")
    : path.replace(/^\//, "");
  return `${name}:${line}`;
}

function describePlace(
  { state, origin, pages }: Work,
  place: NonNullable<Comment["place"]>,
) {
  if (place.view === "site") {
    const { path, device, theme } = place;
    const shown = { pages: [path], devices: [device], themes: [theme] };
    const page = pageAt(pages, path);
    return {
      page: path,
      // Null for a page that is gone, or that has no route file.
      ...{ route: page?.route ?? null, file: page?.file ?? null },
      ...{ device, theme },
      open: origin + formatSiteAddress(shown, state.project),
    };
  }
  const { story, design, device, theme, props } = place;
  const item = itemOf(state, place.item);
  const version = item?.versions.find((other) => other.design === design);
  const shown = (version ?? item)?.stories.find(({ slug }) => slug === story);
  return {
    // A comment on a component inside another one was written there.
    item: place.item,
    storyId: shown?.id ?? `${place.item}--${story}`,
    ...{ design: design ?? "built", device, theme },
    ...(Object.keys(props).length > 0 && { changedProps: props }),
    ...(item && {
      open:
        origin +
        formatAddress(
          {
            ...{ area: "library", item, designs: [design ?? BUILT] },
            ...{ stories: [story], devices: [device], themes: [theme] },
          },
          state.project,
        ),
    }),
  };
}

export function describeChange(
  { state }: Pick<Work, "state">,
  change: RequestedChange,
) {
  const { decision, name, steps, addressed } = change;
  return {
    id: decision,
    version: change.version,
    name,
    status: change.state,
    steps,
    items: change.items.map((id) => ({
      id,
      storyFile: itemOf(state, id)?.file ?? null,
    })),
    ...(addressed && {
      addressed: { ...addressed, at: timeText(addressed.at) },
    }),
  };
}

/** One entry for each rule and element, because every variation repeats it. */
function describeFailures(item: ReviewItem, variations: readonly Variation[]) {
  interface Failure {
    story: string;
    storyId: string;
    rule: string;
    text: string;
    selector?: string;
    variations: string[];
  }
  const found = new Map<string, Failure>();
  for (const { key, story, issues } of variations)
    for (const { rule, text, target, isWaived } of issues ?? []) {
      if (isWaived) continue;
      const id = JSON.stringify([story, rule, text, target]);
      const before = found.get(id);
      if (before) before.variations.push(key);
      else
        found.set(id, {
          story,
          storyId:
            item.stories.find(({ slug }) => slug === story)?.id ??
            `${item.id}--${story}`,
          ...{ rule, text },
          ...(target !== undefined && { selector: target }),
          variations: [key],
        });
    }
  return [...found.values()];
}

function describeDecisions({ designs, decisions }: ReviewState, ids: string[]) {
  return decisions
    .filter(({ id }) => ids.includes(id))
    .map(({ id, name, description, items, options, choice }) => ({
      id,
      name,
      ...(description !== undefined && { description }),
      // The reviewer decides. Null also for a choice that is not sent yet.
      choice: choice && {
        keep: choice.keep,
        as: choice.keep.length > 1 ? choice.as : "one design",
        ...(choice.as === "test" && { percent: choice.split }),
      },
      options: designs
        .filter((design) => Object.hasOwn(options, design.id))
        .map((design) => ({
          ...{ design: design.id, name: design.name },
          text: options[design.id],
        })),
      items,
    }));
}

/** Null for an item that does not exist. */
export function describeItem(
  work: Work,
  id: string,
  includeResolved: boolean,
): Record<string, unknown> | null {
  const { state, origin } = work;
  const item = itemOf(state, id);
  const review = state.items[id];
  if (!item || !review) return null;
  const { approval } = review;
  return {
    id,
    name: item.name,
    status: ITEM_STATUSES[review.status],
    storyFile: item.file,
    ...(item.otherFiles.length > 0 && { otherStoryFiles: item.otherFiles }),
    stories: item.isBuilt
      ? item.stories.map(({ id: story, name }) => ({ id: story, name }))
      : [],
    designs: item.versions.map(({ design, file, stories }) => ({
      ...{ design, storyFile: file },
      stories: stories.map((story) => story.id),
    })),
    open: origin + formatAddress({ area: "review", item }, state.project),
    blockedBy: review.missing.map(({ step, text }) => ({ step, text })),
    uses: review.uses.map((other) => ({
      id: other,
      status: statusOf(state, other),
    })),
    usedBy: review.usedBy,
    decisions: describeDecisions(state, review.decisions),
    requestedChanges: state.changes
      .filter(
        (change) =>
          change.items.includes(id) &&
          (includeResolved || change.state !== "done"),
      )
      .map((change) => describeChange(work, change)),
    failedChecks: describeFailures(item, review.variations),
    comments: state.comments
      .filter(
        (comment) =>
          comment.item === id && (includeResolved || !comment.isResolved),
      )
      .map((comment) => describeComment(work, comment)),
    approval: approval && {
      ...{ by: approval.by, at: approval.at },
      // "proposed" until the default branch has the approval.
      standing: approval.standing,
      noLongerCountsBecause: approval.outdated,
    },
    promotedWithoutReview: review.promoted,
  };
}

export function listWork(work: Work, all: boolean) {
  const { state } = work;
  const open = state.comments.filter(({ isResolved }) => !isResolved);
  const items = state.project.items.map((item) => {
    const { id, name, file } = item;
    const comments = open.filter((comment) => comment.item === id);
    const changes = state.changes.filter((change) => change.items.includes(id));
    return {
      ...{ id, name, storyFile: file, status: statusOf(state, id) },
      openComments: comments.filter(({ addressed }) => !addressed).length,
      requestedChanges: changes
        .filter((change) => change.state === "sent")
        .map(({ decision }) => decision),
      failedChecks: describeFailures(item, state.items[id]?.variations ?? [])
        .length,
      waitingForReviewer:
        comments.filter(({ addressed }) => addressed).length +
        changes.filter((change) => change.state === "addressed").length,
    };
  });
  return {
    reviewer: state.reviewer,
    items: all
      ? items
      : items.filter(
          (item) =>
            item.openComments > 0 ||
            item.requestedChanges.length > 0 ||
            item.failedChecks > 0,
        ),
    // About a page of the site, or about an item that is gone. Nothing else
    // names these, so an agent works from this list.
    otherComments: open
      .filter(({ item }) => !itemOf(state, item))
      .map((comment) => describeComment(work, comment)),
    problems: state.problems,
  };
}

/** An event names a comment or a change by its id. This adds the items. */
export function describeEvent(
  state: Pick<ReviewState, "decisions">,
  event: ReviewEvent,
) {
  const { change } = event;
  const items = state.decisions.find(({ id }) => id === change)?.items;
  return {
    ...event,
    at: timeText(event.at),
    ...(change !== undefined && items && { items }),
  };
}
