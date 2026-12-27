/** Lists the app's other source files, and finds the names that they can set. */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { MDX_FILE, SCRIPT_FILE } from "../core/imports";
import { toPosixPath } from "../core/stories";
import { type SetNames, settableNames } from "./code-names";
import { stampOf } from "./stamp";
import { namesIn } from "./theme-names";

/**
 * Files that name a class without setting it on a page. A test looks for it, a
 * story outside the review shows it, and a tool or a generated file lists it.
 * With one of these in the list, an edit of the class could go unseen.
 */
const NO_PAGE_FILE =
  /\.(test|spec|stories|cy|e2e|bench|gen|generated|config|setup|d)\.[^/]*$/;
const NO_PAGE_FOLDER = /(^|\/)(__\w+__|e2e|cypress|playwright)\//;
/** Only in the folder of the app. A page can have such a name further down. */
const NO_PAGE_ROOT =
  /^(tests?|scripts|dist|build|out|coverage|storybook-static)\//;

export interface AppFiles {
  /** Every file and folder of the walk, for Git. */
  all: string[];
  /** Pages and what they are made of. */
  scripts: string[];
  /** MDX. Such a page can name each class of the theme. */
  docs: string[];
}

/** `isSkipped` is true for a folder that nothing has to look into. */
export function listAppFiles(
  appDir: string,
  isSkipped: (folder: string) => boolean,
): AppFiles {
  const found: AppFiles = { all: [], scripts: [], docs: [] };
  const visit = (folder: string) => {
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      // The folder went away.
      return;
    }
    // Another repository inside this one has its own rules for Git.
    if (folder !== appDir && entries.some(({ name }) => name === ".git"))
      return;
    for (const entry of entries) {
      const { name } = entry;
      if (name === "node_modules" || name.startsWith(".")) continue;
      const path = join(folder, name);
      if (entry.isDirectory()) {
        if (isSkipped(path)) continue;
        found.all.push(path);
        visit(path);
      } else if (entry.isFile()) {
        const list = MDX_FILE.test(name)
          ? found.docs
          : isPageFile(toPosixPath(relative(appDir, path)))
            ? found.scripts
            : null;
        if (!list) continue;
        found.all.push(path);
        list.push(path);
      }
    }
  };
  visit(appDir);
  return found;
}

const isPageFile = (path: string): boolean =>
  SCRIPT_FILE.test(path) &&
  !NO_PAGE_FILE.test(path) &&
  !NO_PAGE_FOLDER.test(path) &&
  !NO_PAGE_ROOT.test(path);

// ---- Names

interface PageFile {
  stamp: string;
  text: string;
  /** Every name in the text. */
  all: ReadonlySet<string>;
  /** Null until something asks about a name in `all`. */
  set: SetNames | null;
}

export interface PageNames {
  /** The stamp of the file, or null when there is none. */
  stampOf: (file: string) => string | null;
  /**
   * True when one of the files can set this class or attribute, or start this
   * animation. For `tab-` it is true for every name that starts so.
   */
  isNamedIn: (name: string, files: Iterable<string>) => boolean;
  /** The same for `SetNames.onPage`, or for `onPageForSure`. */
  isOnPageIn: (
    name: string,
    files: Iterable<string>,
    isSure?: boolean,
  ) => boolean;
}

/** The parser is slow, so it reads only a file that has a name of the theme. */
export function createPageNames(): PageNames {
  const cache = new Map<string, PageFile>();

  function load(file: string): PageFile | null {
    const stamp = stampOf(file);
    const known = cache.get(file);
    if (stamp !== null && known?.stamp === stamp) return known;
    cache.delete(file);
    if (stamp === null) return null;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      // The file went away after the check above.
      return null;
    }
    const read = { stamp, text, all: namesIn(text), set: null };
    cache.set(file, read);
    return read;
  }

  const has = (names: ReadonlySet<string>, name: string) =>
    name.endsWith("-")
      ? [...names].some((entry) => entry.startsWith(name))
      : names.has(name);

  function isSetIn(
    name: string,
    files: Iterable<string>,
    place: keyof SetNames,
  ): boolean {
    for (const file of files) {
      const page = cache.get(file);
      if (!page) continue;
      // `dataset.kind` sets `data-kind`.
      const isPossible =
        has(page.all, name) ||
        (name.startsWith("data-") && page.all.has("dataset"));
      if (!isPossible) continue;
      page.set ??= settableNames(page.text, file);
      if (has(page.set[place], name)) return true;
    }
    return false;
  }

  return {
    stampOf: (file) => load(file)?.stamp ?? null,
    isNamedIn: (name, files) => isSetIn(name, files, "onElement"),
    isOnPageIn: (name, files, isSure) =>
      isSetIn(name, files, isSure ? "onPageForSure" : "onPage"),
  };
}
