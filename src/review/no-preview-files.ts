/**
 * The files that tools and the studio write while a preview shows, and that change
 * no preview. Every list, walk, snapshot and event of the review asks this.
 */
import { relative } from "node:path";
import { toPosixPath } from "../core/stories";
import { APPROVALS_FOLDER, DESIGN_FILE_NAME } from "./contract";

const PACKAGES = "node_modules";
const STORYBOOK = ".storybook";
/** The caches of tools, in `node_modules` and in `.storybook`. */
const CACHES = new Set(
  [".cache", ".tmp", ".vite", ".vite-temp"].concat(".vitest", ".vitest-cache"),
);
/** The notes of a package manager about its last run, in `node_modules`. */
const NOTES =
  /^\.(modules\.yaml|package-lock\.json|yarn-state\.yml|yarn-integrity|pnpm-workspace-state.*)$/;
/**
 * Files of `.storybook` that no preview loads, unless another one imports them:
 * Storybook's record of its own commands, and the page around the previews. A
 * toolbar there can change a story, and only in that page. No review shows it.
 */
export const MANAGER_FILE = /\.lock$|^manager(-head|-body)?\.\w+$/;

/**
 * `path` is an absolute path of a file or a folder. Only its part below `root`
 * counts, because the whole checkout can be in a cache.
 */
export function changesNoPreview(root: string, path: string): boolean {
  const parts = toPosixPath(relative(root, path)).split("/");
  const name = parts.at(-1) ?? "";
  return (
    // A type check writes it.
    name.endsWith(".tsbuildinfo") ||
    // The studio writes these at every action.
    name === DESIGN_FILE_NAME ||
    parts.includes(".design-kit") ||
    parts.includes(APPROVALS_FOLDER) ||
    parts.some((part, at) => {
      const next = parts[at + 1] ?? "";
      if (part === PACKAGES) return CACHES.has(next) || NOTES.test(next);
      if (part !== STORYBOOK) return false;
      const isLast = at + 2 === parts.length;
      return CACHES.has(next) || (isLast && MANAGER_FILE.test(next));
    })
  );
}
