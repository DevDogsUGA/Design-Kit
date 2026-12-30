/** The pages of the app, from the files of its router. */
import type { DesignKitConfig } from "../core/config";
import { findPlugin } from "../plugins";
import type { SitePage } from "./site";

export interface PageFiles extends Pick<
  SitePage,
  "route" | "ignoresCase" | "name" | "file" | "path"
> {
  /** The page's file, then the layouts around it, from the inner one outward. */
  files: string[];
}

type Config = Pick<DesignKitConfig, "framework" | "paths" | "review">;

/**
 * Sorted by route. Beside each other, the one that the router prefers is first.
 * Null when the kit cannot list the pages of the framework.
 */
export function readPages(appDir: string, config: Config): PageFiles[] | null {
  const pages = findPlugin(config.framework)?.pages;
  if (!pages) return null;
  const folder = config.paths.routes.replace(/^\.\//, "").replace(/\/+$/, "");
  return pages
    .read(appDir, folder)
    .map(({ route, files }) => ({
      route,
      ...(pages.ignoresCase && { ignoresCase: true }),
      name: nameOf(route),
      file: files[0],
      path: config.review?.pages?.[route] ?? pathWithoutParameters(route),
      files,
    }))
    .sort((a, b) => compareRoutes(a.route, b.route));
}

const segmentsOf = (route: string) => route.split("/").filter(Boolean);

/** TanStack Router writes `$id`, `{$id}.txt` and `$`. vinext writes `[id]`. */
const isParameter = (segment: string) => /\$|^\[.*\]$/.test(segment);
/** `{-$lang}` in TanStack Router, and `[[...path]]` in vinext. */
const isOptional = (segment: string) =>
  /^\{-\$.*\}$|^\[\[.*\]\]$/.test(segment);

/** Both routers prefer a fixed name, and take a catch-all route last. */
function rankOf(segment: string): number {
  if (!isParameter(segment)) return 0;
  if (/^\[\[\.{3}/.test(segment)) return 5;
  if (/^\{?\$\}?$|^\[\.{3}/.test(segment)) return 4;
  if (isOptional(segment)) return 3;
  // Fixed text around the parameter, such as `{$id}.txt`.
  return /^\$|^\[|^\{\$[^}]*\}$/.test(segment) ? 2 : 1;
}

function pathWithoutParameters(route: string): string | null {
  const segments = segmentsOf(route).filter((segment) => !isOptional(segment));
  if (segments.some(isParameter)) return null;
  return `/${segments.map(encodeURIComponent).join("/")}`;
}

function nameOf(route: string): string {
  const last = segmentsOf(route).at(-1);
  if (last === undefined) return "Home";
  if (isParameter(last)) return last;
  const words = last.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function compareRoutes(a: string, b: string): number {
  const [first, second] = [segmentsOf(a), segmentsOf(b)];
  for (const [index, segment] of first.entries()) {
    const other = second[index];
    if (other === undefined) return 1;
    if (segment === other) continue;
    const order = rankOf(segment) - rankOf(other);
    return order || segment.localeCompare(other, "en");
  }
  return first.length - second.length;
}
