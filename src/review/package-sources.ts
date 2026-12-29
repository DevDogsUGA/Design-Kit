/** Finds the source of a file that a build writes, from `review.packageSources`. */
import type { DesignKitConfig } from "../core/config";

/** By the name of a package. */
export type PackageSources = NonNullable<
  NonNullable<DesignKitConfig["review"]>["packageSources"]
>;

/**
 * The paths behind `path`. All of them start at the folder of the package. Null
 * when no entry covers it. As in `exports` of a package.json, an entry without a
 * star wins, then the one with the longest text before the star, and then the
 * longest one.
 */
export function findPackageSources(
  sources: PackageSources,
  name: string,
  path: string,
): string[] | null {
  if (!Object.hasOwn(sources, name)) return null;
  const entries = Object.entries(sources[name]!);
  const exact = entries.find(([key]) => !key.includes("*") && key === path);
  if (exact) return listOf(exact[1]);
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
      return [{ key, start, value, middle }];
    })
    .sort(
      (a, b) => b.start.length - a.start.length || b.key.length - a.key.length,
    );
  return best
    ? listOf(best.value).map((text) => text.replace("*", () => best.middle))
    : null;
}

const listOf = (value: string | readonly string[]): string[] =>
  typeof value === "string" ? [value] : [...value];
