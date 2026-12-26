/**
 * Site preview: the app's own pages in frames. The review command starts the
 * app's Vite server the first time that a reviewer opens the view.
 *
 *   GET  /_design-kit/site   SiteState
 *   POST /_design-kit/site   { type: "start" | "stop" } in, SiteState out
 *
 * This file is safe to load in a browser.
 */

export interface SitePage {
  /** As the router writes it, such as "/events/$id" or "/events/[id]". */
  route: string;
  name: string;
  /** Path of the page's file, relative to design-kit.json. */
  file: string;
  /**
   * A path that opens it. A route with parameters takes it from `review.pages`
   * in design-kit.json, and is null without an entry there.
   */
  path: string | null;
  /** The item whose component this page is. */
  item: string | null;
}

export interface SiteState {
  status: "off" | "starting" | "ready" | "failed";
  /** Null until it is ready. */
  origin: string | null;
  /** The last output of a server that failed. */
  error: string | null;
  pages: SitePage[];
}

/** A path of the app's site. Two slashes would lead to another host. */
export const SITE_PAGE = /^\/(?!\/)[^\\\s]*$/;

/**
 * The pages on screen after a link in `from` led to `to`. Null when nothing
 * changes, as for a page that the reviewer closed meanwhile.
 */
export function followPages(
  pages: readonly string[],
  from: string,
  to: string,
): string[] | null {
  if (from === to || !pages.includes(from)) return null;
  return [...new Set(pages.map((page) => (page === from ? to : page)))];
}
