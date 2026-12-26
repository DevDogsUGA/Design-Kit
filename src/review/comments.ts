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

/** Approval waits for a blocking comment. It does not wait for a suggestion. */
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
  | { view: "site"; path: string; device: Device; theme: ColorScheme };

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
}

export type CommentAction =
  | {
      type: "add-comment";
      item: string | null;
      place: CommentPlace;
      element: Comment["element"];
      text: string;
      severity: Severity;
    }
  | { type: "edit-comment"; comment: string; text: string; severity: Severity }
  | { type: "delete-comment"; comment: string }
  | { type: "reply"; comment: string; text: string }
  | { type: "resolve-comment"; comment: string; isResolved: boolean }
  /** Sends every unsent comment and draft change of the item, or of all. */
  | { type: "send-feedback"; item: string | null };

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
