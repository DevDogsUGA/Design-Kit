/** Shared by the studio and the script inside a preview frame. */
import type { ReviewElement } from "../storybook/frame-elements";

export const REVIEW_CHANNEL = "design-kit-review";

/** Vite sends this event when a file changes. Its data is an `Edit`. */
export const EDIT_EVENT = "design-kit:edit";

export interface Edit {
  /** The addresses of the file's modules. */
  urls: string[];
  /** The first page that can only have the new code. */
  page: number;
}

/** The first script of a preview page has the number of the page here. */
export const PAGE_ATTRIBUTE = "data-design-kit-page";

export interface ReviewRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A component around an element, and the element that it renders. */
export interface FramePart {
  component: string | null;
  /** Path on the dev server of the file that has the component. */
  file: string;
  path: string;
  /** Tag of the element at `path`. */
  name: string;
}

/** An element that the studio follows. `name` is its tag. */
export interface TrackedElement {
  id: string;
  path: string;
  name?: string;
}

/** Where a tracked element is now. */
export interface ElementSpot {
  id: string;
  /** Null when the page does not have the element. */
  rect: ReviewRect | null;
  /** The part that no scrolled box hides. Null when it hides everything. */
  shown: ReviewRect | null;
}

/** What the studio asks of a frame. */
export type FrameRequest =
  | { type: "inspect"; active: boolean }
  | { type: "track"; pins: readonly TrackedElement[] }
  | { type: "pause"; active: boolean }
  /** Scrolls the page to an element. */
  | { type: "reveal"; path: string; name?: string }
  | { type: "measure" }
  /** Reports the area that the content covers, now and after each change. */
  | { type: "watch-content" };

/**
 * Lowercase names of the keys that a frame sends to the studio. None of them
 * approves anything.
 */
export const STUDIO_KEYS: readonly string[] = [
  ...["control", "meta", "i", "m", "p", "f", "0", "1", "+", "=", "-"],
];

/** A key that the page did not use, or the page lost the focus. */
export type FrameKey =
  | {
      type: "key";
      event: "keydown" | "keyup";
      key: string;
      ctrlKey: boolean;
      metaKey: boolean;
      altKey: boolean;
      repeat: boolean;
    }
  | { type: "key"; event: "blur" };

/** What a frame says about its elements. */
export type FrameReport =
  | {
      type: "hover";
      element: {
        name: string;
        /** The component that wrote the element. */
        component: string | null;
        rect: ReviewRect;
      } | null;
    }
  | {
      type: "pick";
      /** The story that had the element. Null when the page cannot say it. */
      storyId: string | null;
      element: ReviewElement;
      /** From the inner component outward. */
      parts: FramePart[];
      /** Where the click was in the element, from 0 to 1. */
      point: { x: number; y: number };
      isKeyboard: boolean;
    }
  | { type: "pins"; pins: ElementSpot[] }
  /** The reviewer pressed Escape in the page, which did not use it. */
  | { type: "escape" };
