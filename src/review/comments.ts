/**
 * Comments, and what agents can see and do. The rules of `contract.ts` apply:
 * the server is the only writer, and this file is safe to load in a browser.
 *
 * Comments stay on this computer, in `.design-kit/review.json`.
 */
import type { ReviewElement } from "../storybook/review-frame";
import type { ColorScheme } from "../theme/types";
import type { Device } from "./project";
import type { PropValue } from "./props";

/**
 * Approval waits for a blocking comment. It does not wait for a suggestion. A
 * page has no approval, so there it only says whether the reviewer wants the
 * change or has an idea.
 */
export type Severity = "blocking" | "suggestion";

/** Agents choose their own name. */
export interface Author {
  role: "human" | "agent";
  name: string;
}

/** Where the comment was written, so a click on it can restore the view. */
export type CommentPlace =
  | {
      view: "library";
      /** The item in the preview. `Comment.item` can be one inside it. */
      item: string;
      story: string;
      /** Null for the built version. */
      design: string | null;
      device: Device;
      theme: ColorScheme;
      /** Props that the reviewer had changed. */
      props: Record<string, PropValue>;
    }
  | {
      view: "site";
      /**
       * The item that the page is. Missing when it is none, and in a review
       * that an older build saved.
       */
      item?: string;
      path: string;
      device: Device;
      theme: ColorScheme;
    };

export interface Reply {
  id: string;
  by: Author;
  text: string;
  at: number;
}

export interface Comment {
  id: string;
  /** Counts up from 1 in the whole review. Pins show it. */
  number: number;
  /** The item that it is about and holds up. Null for a page without an item. */
  item: string | null;
  /** Null for a comment on the whole item, such as one from an agent. */
  place: CommentPlace | null;
  element: Omit<ReviewElement, "rect"> | null;
  text: string;
  severity: Severity;
  by: Author;
  at: number;
  /** Agents see it only after the reviewer sends it. Their own are sent. */
  isSent: boolean;
  replies: Reply[];
  /** An agent says that it is fixed. The reviewer still has to agree. */
  addressed: { by: string; text: string; at: number } | null;
  isResolved: boolean;
  /**
   * Changes with everything that a reader sees of the thread: the text, the
   * severity, the replies, `isSent`, `addressed` and `isResolved`. So nobody
   * writes a private text into a comment that agents already see.
   */
  version: string;
  /** The item changed between the click on the element and the save. */
  isAboutOldCode: boolean;
  /**
   * Which draft it is about, when several had the same id. These approvals moved
   * an earlier one, so the comment does not follow them. As in
   * `ItemReview.earlierMoves`.
   */
  earlierMoves: string[];
}

/**
 * `version` is `Comment.version` from the state that was on screen. The server
 * refuses an old one, so nobody resolves a reply that they did not see.
 */
export type CommentAction =
  | {
      type: "add-comment";
      item: string | null;
      place: CommentPlace;
      element: Comment["element"];
      text: string;
      severity: Severity;
      /**
       * `ItemReview.source` of `item` from when the reviewer picked the element.
       * Null without an item. An old one is not refused, because that would lose
       * the text. It sets `isAboutOldCode`.
       */
      source: string | null;
      /**
       * `ItemReview.earlierMoves` of `item` and of the item in the preview, from
       * the same moment.
       */
      earlierMoves: string[];
    }
  | {
      type: "edit-comment";
      comment: string;
      version: string;
      text: string;
      severity: Severity;
    }
  | { type: "delete-comment"; comment: string; version: string }
  /**
   * `isSent` is what the reviewer saw. The server refuses a reply to a comment
   * that went to agents meanwhile, because the text could be private. An agent
   * sees only sent ones and leaves it out.
   */
  | { type: "reply"; comment: string; text: string; isSent?: boolean }
  | {
      type: "resolve-comment";
      comment: string;
      version: string;
      isResolved: boolean;
    }
  /**
   * Sends the unsent comments and draft changes that the reviewer saw. All of
   * them, or none. The version of a change is `DecisionState.version`.
   */
  | {
      type: "send-feedback";
      comments: { comment: string; version: string }[];
      changes: { decision: string; version: string }[];
    };

// ---- Events, for agents that wait and for the webhook

export const REVIEW_EVENTS = [
  "feedback.sent",
  "comment.added",
  "comment.replied",
  "comment.addressed",
  "comment.resolved",
  "comment.reopened",
  "change.addressed",
  "change.confirmed",
  "change.reopened",
  "change.withdrawn",
  "item.approved",
  "item.withdrawn",
  "item.outdated",
] as const;

export interface ReviewEvent {
  /** Counts up. An agent passes the last one it saw. */
  id: number;
  type: (typeof REVIEW_EVENTS)[number];
  at: number;
  by: Author;
  item?: string;
  comment?: string;
  /** The decision's id. */
  change?: string;
}
