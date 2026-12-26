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
