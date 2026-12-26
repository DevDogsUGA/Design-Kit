/** Shared by the studio and the script inside a preview frame. */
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
