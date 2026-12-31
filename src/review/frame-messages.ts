/** Shared by the studio and the script inside a preview frame. */
import type { ReviewElement } from "../storybook/frame-elements";
import type { ColorScheme } from "../theme/types";

export const REVIEW_CHANNEL = "design-kit-review";

/**
 * Storybook sends this event when the builder has seen a changed file. Its data
 * is an `Edit`.
 */
export const EDIT_EVENT = "design-kit/edit";
/** `GET <path>?since=<number of the page>` returns the edits after that page. */
export const EDITS_PATH = "/__design-kit/edits";

/**
 * `GET` returns the `PreviewReport` of `preview-report.ts`. A preview page sends
 * `PageLoads` to the same address.
 */
export const PREVIEW_FILES_PATH = "/__design-kit/files";

/** The addresses that the page of a story has loaded. */
export interface PageLoads {
  /** A name that only this page has. The studio shows several stories in one. */
  page: string;
  /** The story that the page showed when the files came. */
  story: string;
  addresses: string[];
  /** The page closes, and nobody will see it again. */
  isGone: boolean;
}

export interface Edit {
  /**
   * The addresses with the code of the file. Null when nobody knows them, and
   * then every page counts as old.
   */
  urls: string[] | null;
  /** The first page that can only have the new code. */
  page: number;
}

/** The review script of a preview page has the number of the page here. */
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
  | { type: "watch-content" }
  // Only a page of the site takes these.
  /**
   * Opens another page in place of this one, without a history entry. It is also
   * the answer to "navigated" of a page that waits for it.
   */
  | { type: "visit"; path: string }
  | { type: "theme"; theme: ColorScheme }
  /**
   * Reports the elements of the component whose story file this is, now and
   * after each change. Null ends that.
   */
  | { type: "find"; file: string | null };

export type PageChange = "push" | "replace" | "restore";

/** What a page of the site says about where it is. */
export type SiteReport =
  /**
   * A page has loaded. Back and Forward also restore each frame, to the address
   * that it had in that history entry. Only the studio knows the right one.
   */
  | { type: "arrived"; path: string; isRestored: boolean }
  /**
   * "push" when a click or a key of the reviewer led there. "restore" when Back
   * or Forward did, inside one loaded page.
   */
  | {
      type: "navigated";
      path: string;
      how: PageChange;
      /** The page loads after the studio's "visit". It is still the old one. */
      isWaiting: boolean;
    }
  /** The page wanted to open another site. It did not. */
  | { type: "outside"; url: string }
  | { type: "found"; elements: Required<Omit<TrackedElement, "id">>[] };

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
  /**
   * Comes at once. The "pick" with the same id has the element of the click, and
   * "lost" says that the page no longer has it.
   */
  | {
      type: "click";
      /** No other page of a preview uses this id. */
      pick: string;
      storyId: string | null;
      /** When the reviewer clicked, as in `Date.now()`. */
      at: number;
    }
  | { type: "lost"; pick: string }
  | {
      type: "pick";
      pick: string;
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
