/** Finds the source of a file that a build writes, from `review.packageSources`. */
import type { DesignKitConfig } from "../core/config";

/** By the name of a package. */
export type PackageSources = NonNullable<
  NonNullable<DesignKitConfig["review"]>["packageSources"]
>;

export interface PackageSource {
  /** From the folder of the package. */
  path: string;
  /**
   * True when the entry leaves the extension out, as in `"dist/*.js": "src/*"`.
   * The path can still have a dot, such as "src/button.parts".
   */
  lacksExtension: boolean;
}

/**
 * The sources of `path`. Null when no entry covers it. As in `exports` of a
 * package.json, an entry without a star wins, then the one with the longest text
 * before the star, and then the longest one.
 */
export function findPackageSources(
  sources: PackageSources,
  name: string,
  path: string,
): PackageSource[] | null {
  if (!Object.hasOwn(sources, name)) return null;
  const entries = Object.entries(sources[name]!);
  const exact = entries.find(([key]) => !key.includes("*") && key === path);
  if (exact)
    return listOf(exact[1]).map((text) => ({
      path: text,
      lacksExtension: !hasDot(text),
    }));
  const [best] = entries
    .flatMap(([key, value]) => {
      const [start = "", end] = key.split("*");
      const isMatch =
        end !== undefined &&
        path.length >= start.length + end.length &&
        path.startsWith(start) &&
        path.endsWith(end);
      if (!isMatch) return [];
      const middle = path.slice(start.length, path.length - end.length);
      return [{ key, start, end, value, middle }];
    })
    .sort(
      (a, b) => b.start.length - a.start.length || b.key.length - a.key.length,
    );
  if (!best) return null;
  return listOf(best.value).map((text) => {
    const source = text.replace("*", () => best.middle);
    // The left side took the extension away, and the right side adds none.
    const isCut = best.end.startsWith(".") && text.endsWith("*");
    return { path: source, lacksExtension: isCut || !hasDot(source) };
  });
}

/** An empty map for a package says nothing about it. */
export const hasEntries = (sources: PackageSources, name: string): boolean =>
  Object.hasOwn(sources, name) && Object.keys(sources[name]!).length > 0;

/** Whether the last part of a path has a dot. */
const hasDot = (path: string): boolean => /\.[^/]*$/.test(path);

/** A slash at the end of a folder says nothing more. */
const listOf = (value: string | readonly string[]): string[] =>
  [value].flat().map((path) => path.replace(/\/+$/, ""));
