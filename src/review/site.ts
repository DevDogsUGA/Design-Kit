/**
 * Site preview: the app's own pages in frames. The review command starts the
 * app's Vite server the first time that a reviewer opens the view.
 *
 *   GET  /_design-kit/site   SiteState
 *   POST /_design-kit/site   { type: "start" | "stop" } in, SiteState out
 *
 * This file is safe to load in a browser.
 */

import type { ColorScheme } from "../theme/types";

export interface SitePage {
  /** As the router writes it, such as "/events/$id" or "/events/[id]". */
  route: string;
  /** True for a router that opens "/About" for the route "/about". */
  ignoresCase?: boolean;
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
  /** Ids of the items that it imports, also through its layouts. */
  uses: string[];
}

/** What the router's files say about a page. */
export type SiteRoute = Omit<SitePage, "item" | "uses">;

export interface SiteState {
  /**
   * "unavailable" when the kit has no plugin that lists the pages of the
   * framework. Then nothing starts.
   */
  status: "unavailable" | "off" | "starting" | "ready" | "failed";
  /** Null until it is ready. */
  origin: string | null;
  /** The last output of a server that failed. */
  error: string | null;
  pages: SitePage[];
}

/**
 * How the app's Storybook config sets a theme, read from its preview file. The
 * pages get the same class or attribute.
 */
export interface ThemeSwitch {
  /** Selector of the element that gets it. */
  parent: string;
  /** "class", or the name of an attribute. */
  attribute: string;
  /** Classes separated by spaces, or the value of the attribute. */
  values: Partial<Record<ColorScheme, string>>;
}

/** A path of the app's site. Two slashes would lead to another host. */
export const SITE_PAGE = /^\/(?!\/)[^\\\s]*$/;

/** Longer than any address that a browser and a server both accept. */
export const LONGEST_PATH = 4000;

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

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** As the two routers write a part of a route. */
function patternOf(segment: string): string {
  if (/^\[\[\.{3}.*\]\]$|^\{?\$\}?$/.test(segment)) return "(?:/.*)?";
  if (/^\[\.{3}.*\]$/.test(segment)) return "/.+";
  if (/^\{-\$.*\}$/.test(segment)) return "(?:/[^/]+)?";
  if (/^\$|^\[.*\]$/.test(segment)) return "/[^/]+";
  // A parameter with fixed text around it, such as "{$name}.xml".
  const [start = "", ...rest] = segment.split(/\{\$[^}]*\}/);
  return `/${[start, ...rest].map(escape).join("[^/]+")}`;
}

/** The page that a path of the site opens. The first one that fits counts. */
export function pageAt<Page extends Pick<SitePage, "route" | "ignoresCase">>(
  pages: readonly Page[],
  path: string,
): Page | null {
  const [plain = "/"] = path.split(/[?#]/, 1);
  const wanted = plain.split("/").map(decodeSegment).join("/");
  return (
    pages.find(({ route, ignoresCase }) => {
      const parts = route.split("/").filter(Boolean).map(patternOf);
      const flags = ignoresCase ? "is" : "s";
      return new RegExp(`^${parts.join("")}/?$`, flags).test(wanted);
    }) ?? null
  );
}

/**
 * Equal for two paths of one page. Its parameters, search and hash do not count.
 * A path that no page has stands for itself.
 */
export const pageKeyOf = (
  pages: readonly Pick<SitePage, "route" | "ignoresCase">[],
  path: string,
): string => pageAt(pages, path)?.route ?? path.replace(/[?#].*$/s, "");

/**
 * An encoded slash is a part of a parameter, and both routers split the path
 * before they decode it. No name of a route has the sign that takes its place.
 */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment).replaceAll("/", "\0");
  } catch {
    // It stays as it is, and only a parameter can fit it.
    return segment;
  }
}

/** A page that went on to another address soon after the studio opened it. */
export interface PageAnswer {
  at: number;
  /** The frame. */
  by: string;
}

/** More than this in a short time is a circle, and no redirect. */
const MOST_ANSWERS = 3;
/** A page of a development server can need seconds before it leads on. */
const CIRCLE_MS = 15_000;

/**
 * The answers with one more. In a circle, one frame leads another on and the
 * other leads it back. So several answers of one frame in a row count once, such
 * as a search field that puts each letter into the address.
 */
export function addAnswer(
  answers: readonly PageAnswer[],
  answer: PageAnswer,
): { answers: PageAnswer[]; isCircle: boolean } {
  const recent = answers.filter(({ at }) => answer.at - at < CIRCLE_MS);
  if (recent.at(-1)?.by === answer.by) recent.pop();
  return {
    answers: [...recent, answer],
    isCircle: recent.length >= MOST_ANSWERS,
  };
}

/** The pages whose component the item is, or that import it. */
export const pagesOf = (item: string, pages: readonly SitePage[]): SitePage[] =>
  pages.filter((page) => page.item === item || page.uses.includes(item));
