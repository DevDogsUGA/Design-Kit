/**
 * Works out what happened in a review. It compares what agents saw last with
 * what they see now. So a file edit is an event as well as an action, and no
 * event can tell about something that the reviewer did not send.
 *
 * What they saw last is in the saved review. Then a restart repeats no event,
 * and two studios of one app do not both report the same one.
 */
import { sha256 } from "../core/transaction";
import type { Author, Comment, ReviewEvent } from "./comments";
import type { RequestedChange } from "./contract";
import {
  createAgentReview,
  type Facts,
  type SavedReview,
  type SeenComment,
  type SeenItem,
  type SeenReview,
} from "./rules";
import { own } from "./values";

export const MAX_EVENTS = 500;

/** Nobody knows who edited a file. */
export const FILE_EDIT: Author = { role: "agent", name: "Design-Kit" };

export interface Cause {
  by: Author;
  /** False when the files changed, and not the saved review. */
  isAction: boolean;
  /**
   * False when the approvals or the code may have changed since `facts`. Then
   * only the comments and the requested changes of this action are news, and the
   * next read tells about the rest.
   */
  isCurrent: boolean;
}

/**
 * Adds the events between two saved reviews. Returns `after` itself when there
 * is nothing to save.
 */
export function recordEvents(
  facts: Facts,
  before: SavedReview,
  after: SavedReview,
  cause: Cause,
  now: number,
): SavedReview {
  const last = before.seen ?? seenNow(facts, before);
  const current = describe(facts, after, last, before.decisions);
  const { seen: found, comments, changes, unknown } = current;
  // With the same facts, only the action makes a difference.
  const had = cause.isCurrent
    ? null
    : describe(facts, before, last, before.decisions).seen.changes;
  const isNews = (id: string) =>
    had === null ||
    JSON.stringify(own(had, id)) !== JSON.stringify(own(found.changes, id));
  const news = [
    ...commentEvents(comments, last.comments, cause.by),
    ...changeEvents(
      facts,
      changes.filter(({ decision }) => isNews(decision)),
      filterKeys(last.changes, (id) => isNews(id) && !own(unknown, id)),
      cause,
    ),
    ...(cause.isCurrent
      ? itemEvents(facts, found.items, last.items, cause)
      : []),
  ];
  const seen = cause.isCurrent
    ? found
    : // The first state has to come from files that are not about to change.
      before.seen && {
        ...last,
        comments: found.comments,
        changes: {
          ...filterKeys(last.changes, (id) => !isNews(id)),
          ...filterKeys(found.changes, isNews),
        },
      };
  const isSame =
    news.length === 0 && JSON.stringify(seen) === JSON.stringify(before.seen);
  // Reading a review that has nothing yet writes no file.
  const isFirstRead = before.seen === null && after === before;
  if (isSame || (isFirstRead && seen && isEmpty(seen))) return after;
  const events = news.map((event, index) => ({
    id: after.lastEvent + index + 1,
    at: now,
    ...event,
  }));
  return {
    ...after,
    seen,
    lastEvent: after.lastEvent + events.length,
    events: [...after.events, ...events].slice(-MAX_EVENTS),
  };
}

/** What agents see now. */
export const seenNow = (facts: Facts, saved: SavedReview): SeenReview =>
  describe(facts, saved, null, {}).seen;

type News = Omit<ReviewEvent, "id" | "at">;

const filterKeys = <T>(
  record: Record<string, T>,
  accept: (key: string) => boolean,
): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([key]) => accept(key)));

function isEmpty({ comments, changes, items }: SeenReview): boolean {
  return (
    Object.keys(comments).length + Object.keys(changes).length === 0 &&
    Object.values(items).every(({ approvedAt }) => approvedAt === null)
  );
}

function describe(
  facts: Facts,
  saved: SavedReview,
  last: SeenReview | null,
  /** The choices before the action. */
  decisions: SavedReview["decisions"],
) {
  const review = createAgentReview(facts, saved);
  const { comments } = review.saved;
  const { changes } = review;
  const items = facts.items.flatMap(({ id }): [string, SeenItem][] => {
    // Nobody knows what a damaged approval file says about its item.
    if (facts.unreadApprovals?.includes(id)) return [];
    const approval = review.review(id).approval;
    return [
      [
        id,
        {
          approvedAt: approval?.at ?? null,
          // A package that is not built says nothing new about the item.
          isOutdated:
            approval?.reasons.some((reason) => reason !== "missing") ?? false,
        },
      ],
    ];
  });
  // An approval can have the only answer of a decision, or a newer one than the
  // reviewer's own. While its file is damaged, the change stays as agents saw it
  // last, unless the reviewer decides now.
  const unknown = filterKeys(
    last?.changes ?? {},
    (id) =>
      !changes.some(({ decision }) => decision === id) &&
      JSON.stringify(own(saved.decisions, id)) ===
        JSON.stringify(own(decisions, id)) &&
      facts.decisions.some(
        (decision) =>
          decision.id === id &&
          decision.items.some((item) => facts.unreadApprovals?.includes(item)),
      ),
  );
  const seen: SeenReview = {
    comments: Object.fromEntries(
      comments.map((comment): [string, SeenComment] => [
        comment.id,
        {
          asked: sha256(JSON.stringify([comment.text, comment.severity])),
          replies: comment.replies.length,
          addressedAt: comment.addressed?.at ?? null,
          isResolved: comment.isResolved,
        },
      ]),
    ),
    changes: {
      ...unknown,
      ...Object.fromEntries(
        changes.map(({ decision, state, addressed }) => [
          decision,
          { state, addressedAt: addressed?.at ?? null },
        ]),
      ),
    },
    // Storybook can leave out an item for a moment, while someone edits it. That
    // item, and one with a damaged approval, stays as agents saw it last.
    items: { ...last?.items, ...Object.fromEntries(items) },
  };
  return { seen, comments, changes, unknown };
}

function commentEvents(
  comments: readonly Omit<Comment, "version">[],
  last: SeenReview["comments"],
  by: Author,
): News[] {
  const gone = Object.entries(last)
    .filter(([id]) => !comments.some((comment) => comment.id === id))
    .flatMap(([comment, { isResolved }]): News[] =>
      // Nobody has to work on it any more.
      isResolved ? [] : [{ type: "comment.resolved", by, comment }],
    );
  const found = comments.flatMap((comment): News[] => {
    const about = {
      comment: comment.id,
      ...(comment.item !== null && { item: comment.item }),
    };
    const before = own(last, comment.id);
    if (!before) {
      if (comment.isResolved) return [];
      return [
        comment.by.role === "agent"
          ? { type: "comment.added", by: comment.by, ...about }
          : { type: "feedback.sent", by, ...about },
      ];
    }
    const { replies, addressed, isResolved } = comment;
    const asked = sha256(JSON.stringify([comment.text, comment.severity]));
    return [
      ...(asked === before.asked
        ? []
        : [{ type: "feedback.sent" as const, by, ...about }]),
      ...replies.slice(before.replies).map((reply) => ({
        type: "comment.replied" as const,
        by: reply.by,
        ...about,
      })),
      ...(addressed && addressed.at !== before.addressedAt
        ? [
            {
              type: "comment.addressed" as const,
              by: { role: "agent" as const, name: addressed.by },
              ...about,
            },
          ]
        : []),
      ...(isResolved === before.isResolved
        ? []
        : [
            {
              type: isResolved
                ? ("comment.resolved" as const)
                : ("comment.reopened" as const),
              by,
              ...about,
            },
          ]),
    ];
  });
  return [...gone, ...found];
}

function changeEvents(
  { decisions }: Pick<Facts, "decisions">,
  changes: readonly RequestedChange[],
  last: SeenReview["changes"],
  { by, isAction }: Cause,
): News[] {
  const gone = Object.entries(last)
    .filter(([id]) => !changes.some(({ decision }) => decision === id))
    .flatMap(([change, { state }]): News[] => {
      const isRemoved = !decisions.some(({ id }) => id === change);
      // Someone cleaned up after the change, and nobody has to stop work.
      if (isRemoved && state === "done") return [];
      // Only an edit of design-review.json removes a decision.
      return [
        { type: "change.withdrawn", by: isRemoved ? FILE_EDIT : by, change },
      ];
    });
  const found = changes.flatMap(
    ({ decision: change, state, addressed }): News[] => {
      const before = own(last, change);
      // An approval file of someone else also has answers, all of them done.
      if (!before && state === "done")
        return isAction ? [{ type: "change.confirmed", by, change }] : [];
      const news: News[] = before
        ? []
        : [{ type: "feedback.sent", by, change }];
      if (addressed && addressed.at !== (before?.addressedAt ?? null))
        news.push({
          type: "change.addressed",
          by: { role: "agent", name: addressed.by },
          change,
        });
      if (before && before.state !== state) {
        if (state === "done")
          news.push({ type: "change.confirmed", by, change });
        if (state === "sent")
          news.push({ type: "change.reopened", by, change });
      }
      return news;
    },
  );
  return [...gone, ...found];
}

function itemEvents(
  { items, approvals }: Facts,
  seen: SeenReview["items"],
  last: SeenReview["items"],
  { by, isAction }: Cause,
): News[] {
  return items.flatMap(({ id: item }): News[] => {
    const now = own(seen, item);
    if (!now) return [];
    const before = own(last, item) ?? { approvedAt: null, isOutdated: false };
    const isNew = now.approvedAt !== before.approvedAt;
    const approver = own(approvals, item)?.proposedBy;
    return [
      ...(isNew && now.approvedAt === null
        ? [{ type: "item.withdrawn" as const, by, item }]
        : []),
      ...(isNew && now.approvedAt !== null
        ? [
            {
              type: "item.approved" as const,
              by: { role: "human" as const, name: approver ?? by.name },
              item,
            },
          ]
        : []),
      ...(now.isOutdated && (isNew || !before.isOutdated)
        ? [
            {
              type: "item.outdated" as const,
              by: isAction ? by : FILE_EDIT,
              item,
            },
          ]
        : []),
    ];
  });
}

/**
 * An approval can give a draft another id. The events of the comments in
 * `waiting` keep the old one, as those comments do.
 */
export function renameInEvents(
  { events, seen }: Pick<SavedReview, "events" | "seen">,
  from: string,
  to: string,
  waiting: ReadonlySet<string>,
): Pick<SavedReview, "events" | "seen"> {
  const rename = (id: string) => (id === from ? to : id);
  return {
    events: events.map((event) =>
      event.item === undefined || waiting.has(event.comment ?? "")
        ? event
        : { ...event, item: rename(event.item) },
    ),
    seen: seen && {
      ...seen,
      items: Object.fromEntries(
        Object.entries(seen.items).map(([id, item]) => [rename(id), item]),
      ),
    },
  };
}
