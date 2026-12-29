/**
 * Reads the config of Storybook in a commit as text, because running it would
 * run code of the pull request. What this cannot read becomes a note for a
 * person, and no error.
 */
import { dirname, join, posix, resolve } from "node:path";
import picomatch from "picomatch";
import type * as TsMorph from "ts-morph";
import {
  COMPONENT_FILE,
  fileSpecifiers,
  MDX_FILE,
  SCRIPT_FILE,
  STYLE_FILE,
} from "../core/imports";
import {
  loadTs,
  moduleSpecifiers,
  parseSource,
  toPosixPath,
} from "../core/stories";
import { type CommitFiles, isInside } from "../review/commit-files";
import { findFinalList } from "./stories-list";

type Node = TsMorph.ts.Node;

export type OnNote = (note: string) => void;

/** Storybook puts these into the page of every story. */
const PREVIEW_HTML = ["preview-head.html", "preview-body.html"];
const ATTRIBUTE =
  /(?<![\w-])(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
const INLINE_SCRIPT = /<script\b[^>]*>([^]*?)<\/script/gi;

/**
 * The files of the app that the HTML of the preview names, and what those name.
 * Only running Storybook would say which folder it serves. So every tracked file
 * counts whose path ends with the path in the HTML.
 */
export function findPreviewFiles(
  commit: CommitFiles,
  appDir: string,
  onNote: OnNote,
): string[] {
  const all = commit.list(appDir).filter(commit.isSource);
  const found = new Set<string>();

  function add(from: string, path: string) {
    // From the folder of the app, so that no folder above it can match.
    const files = all.filter((file) =>
      toPosixPath(file.slice(appDir.length)).endsWith(`/${path}`),
    );
    if (files.length === 0)
      onNote(
        `${commit.nameOf(from)} names ${path}, and no file of the app has that path. A change of it is not noticed.`,
      );
    for (const file of files) found.add(file);
  }

  for (const name of PREVIEW_HTML) {
    const file = join(appDir, ".storybook", name);
    const text = commit.readText(file) ?? "";
    const paths = [
      ...[...text.matchAll(ATTRIBUTE)].map(([, double, single, plain]) =>
        decodeReferences(double ?? single ?? plain ?? ""),
      ),
      ...fileSpecifiers(text, "page.css").map((specifier) => specifier.text),
      ...[...text.matchAll(INLINE_SCRIPT)].flatMap(([, script = ""]) =>
        scriptPaths(script),
      ),
    ];
    for (const path of new Set(paths.flatMap(readLocalPath))) add(file, path);
  }
  // Nothing bundles these files, so a name of a package in them leads nowhere. A
  // set also visits what the loop adds.
  for (const file of found) {
    const isStyle = STYLE_FILE.test(file);
    if (!isStyle && !SCRIPT_FILE.test(file)) continue;
    const text = commit.readText(file) ?? "";
    const paths = isStyle
      ? fileSpecifiers(text, file).map((specifier) => specifier.text)
      : scriptPaths(text);
    for (const path of paths) {
      const [local] = readLocalPath(path);
      if (local === undefined) continue;
      const beside = resolve(dirname(file), path.replace(/[?#].*$/, ""));
      if (path.startsWith("/")) add(file, local);
      else if (isInside(appDir, beside) && commit.isFile(beside))
        found.add(beside);
      else add(file, local);
    }
  }
  return [...found].sort();
}

const scriptPaths = (text: string): string[] =>
  moduleSpecifiers(text, "page.js")
    .map((specifier) => specifier.text)
    .filter((path) => /^\.{0,2}\//.test(path));

/** The names that HTML has for characters of a path or an address. */
const REFERENCES = new Map([
  ["amp", "&"],
  ["apos", "'"],
  ["colon", ":"],
  ["commat", "@"],
  ["equals", "="],
  ["lowbar", "_"],
  ["num", "#"],
  ["percnt", "%"],
  ["period", "."],
  ["plus", "+"],
  ["quest", "?"],
  ["quot", '"'],
  ["sol", "/"],
]);

/**
 * A browser reads `&#46;` in an attribute as a dot. An unknown name stays, and
 * then the path has no file and becomes a note.
 */
function decodeReferences(text: string): string {
  return text.replace(
    /&(?:#x([\da-f]+);?|#(\d+);?|([a-z]+);)/gi,
    (all: string, hex?: string, decimal?: string, name?: string) => {
      if (name !== undefined) return REFERENCES.get(name) ?? all;
      const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    },
  );
}

/**
 * A path without its query and without the dots at its start. Empty for an
 * address, for a data URL, and for a link to a folder or a part of the page.
 */
function readLocalPath(text: string): string[] {
  const value = text.trim();
  if (/^(\/\/|[a-z][a-z\d+.-]*:)/i.test(value)) return [];
  const path = posix.normalize(`/${decode(value.replace(/[?#].*$/, ""))}`);
  return path.endsWith("/") ? [] : [path.slice(1)];
}

function decode(path: string): string {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

interface StoriesEntry {
  /** From the folder `.storybook`. */
  directory: string;
  files: string;
}

/** As in Storybook, for an entry that names only a folder. */
const DEFAULT_FILES = "**/*.@(mdx|stories.@(js|jsx|mjs|ts|tsx))";

/** An addon can bring stories of another type, such as ".marko". */
export const isReadableStory = (file: string): boolean =>
  SCRIPT_FILE.test(file) || MDX_FILE.test(file) || COMPONENT_FILE.test(file);

/**
 * Says which files of the app `stories` in `.storybook/main.*` names, of any
 * type. It answers false for every file when only running the config would show
 * them.
 */
export function readStoriesConfig(
  commit: CommitFiles,
  appDir: string,
  onNote: OnNote,
): (file: string) => boolean {
  const folder = join(appDir, ".storybook");
  const matchers = listMainFiles(commit, appDir).flatMap((config) => {
    const name = commit.nameOf(config);
    const reading = readEntries(commit, config);
    if (reading === null) {
      onNote(
        `Nobody can read the stories in ${name} without running it, so a story or a document outside the usual folders may be missing here.`,
      );
      return [];
    }
    const { entries } = reading;
    if (!reading.isFinal)
      onNote(
        `Code in ${name} can change its list of stories, so a story that only the code names may be missing here.`,
      );
    const known = entries.map((entry) => {
      const { directory, files } =
        typeof entry === "string"
          ? splitPattern(entry, (path) =>
              commit.isFolder(resolve(folder, path)),
            )
          : entry;
      return { entry, files, start: resolve(folder, directory) };
    });
    const outside = known.filter(({ start }) => !isInside(appDir, start));
    if (outside.length > 0)
      onNote(
        `${name} names stories outside the app, and they are not listed: ${outside
          .map(({ entry }) =>
            typeof entry === "string"
              ? entry
              : `${entry.directory}/${entry.files}`,
          )
          .join(", ")}`,
      );
    return known.map(({ start, files }) => {
      const isMatch = picomatch(files, { dot: true });
      return (file: string) =>
        isInside(start, file) &&
        isMatch(toPosixPath(file.slice(start.length + 1)));
    });
  });
  // Storybook leaves out this one type.
  return (file) =>
    !file.endsWith(".storyshot") && matchers.some((isMatch) => isMatch(file));
}

/**
 * The config whose stories only code can name, from the root. That includes one
 * that code can replace. Null for none.
 */
export function findUnreadConfig(
  commit: CommitFiles,
  appDir: string,
): string | null {
  const config = listMainFiles(commit, appDir).find(
    (file) => readEntries(commit, file)?.isFinal !== true,
  );
  return config === undefined ? null : commit.nameOf(config);
}

function listMainFiles(commit: CommitFiles, appDir: string): string[] {
  const folder = join(appDir, ".storybook");
  return commit
    .list(folder)
    .filter(
      (file) =>
        dirname(file) === folder &&
        /^main\.[cm]?[jt]sx?$/.test(posix.basename(toPosixPath(file))),
    );
}

function readEntries(commit: CommitFiles, config: string) {
  const text = commit.readText(config);
  return text === undefined ? null : readStories(text, config);
}

/** Splits a pattern as Storybook does. */
function splitPattern(
  pattern: string,
  isFolder: (path: string) => boolean,
): StoriesEntry {
  const { isGlob, prefix, base, glob } = picomatch.scan(pattern);
  if (isGlob) return { directory: prefix + base, files: glob };
  return isFolder(pattern)
    ? { directory: pattern, files: DEFAULT_FILES }
    : { directory: posix.dirname(pattern), files: posix.basename(pattern) };
}

/**
 * True when text alone names every story of the app, also when it names none. A
 * config with the usual stories does not name them.
 */
export function namesAllStories(commit: CommitFiles, appDir: string): boolean {
  const configs = listMainFiles(commit, appDir).map((file) =>
    readEntries(commit, file),
  );
  return (
    configs.length > 0 &&
    configs.every((config) => config?.isFinal === true && !config.isUsual)
  );
}

interface StoriesReading {
  entries: (string | StoriesEntry)[];
  /** False when code can still bring another list. */
  isFinal: boolean;
  /** Design-Kit makes the config, and it names no stories. */
  isUsual: boolean;
}

/**
 * The entries of the list that Storybook shows. When code can bring another list,
 * these are the entries of every `stories` in the config, or null when one of
 * them is no text.
 */
function readStories(text: string, fileName: string): StoriesReading | null {
  const ts = loadTs();
  const entries: (string | StoriesEntry | null)[] = [];
  let isFromKit = false;
  let hasList = false;

  const plain = (node: Node): Node =>
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isParenthesizedExpression(node)
      ? plain(node.expression)
      : node;

  function readText(node: Node): string | null {
    const value = plain(node);
    return ts.isStringLiteralLike(value) ? value.text : null;
  }

  function readEntry(node: Node): string | StoriesEntry | null {
    const value = plain(node);
    if (!ts.isObjectLiteralExpression(value)) return readText(value);
    const found = new Map<string, string>();
    for (const property of value.properties) {
      const name = property.name && nameOf(property.name);
      if (!name) return null;
      // This one changes only the title in Storybook.
      if (name === "titlePrefix") continue;
      const content = ts.isPropertyAssignment(property)
        ? readText(property.initializer)
        : null;
      if (content === null) return null;
      found.set(name, content);
    }
    const directory = found.get("directory");
    return directory === undefined
      ? null
      : { directory, files: found.get("files") ?? DEFAULT_FILES };
  }

  const nameOf = (node: Node): string | null =>
    ts.isIdentifier(node) || ts.isStringLiteralLike(node) ? node.text : null;

  function visit(node: Node): void {
    if (ts.isPropertyAssignment(node) && nameOf(node.name) === "stories") {
      const value = plain(node.initializer);
      if (ts.isArrayLiteralExpression(value)) {
        hasList = true;
        entries.push(...value.elements.map(readEntry));
      } else entries.push(null);
      return;
    }
    // `{ stories }`, `stories() {}`, and `config.stories = []`.
    const isInCode =
      (ts.isShorthandPropertyAssignment(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isGetAccessor(node) ||
        ts.isPropertyAccessExpression(node)) &&
      nameOf(node.name) === "stories";
    if (isInCode) entries.push(null);
    if (
      ts.isCallExpression(node) &&
      nameOf(node.expression) === "createStorybookMain"
    ) {
      const [options] = node.arguments;
      const value = options && plain(options);
      // The options can come from elsewhere, and `stories` with them.
      if (
        value === undefined ||
        (ts.isObjectLiteralExpression(value) &&
          !value.properties.some(ts.isSpreadAssignment))
      )
        isFromKit = true;
      else entries.push(null);
    }
    ts.forEachChild(node, visit);
  }

  const file = parseSource(ts, text, fileName);
  const final = findFinalList(ts, file);
  // Storybook never sees a list that another one replaces.
  if (final === null) visit(file);
  else if (final !== "usual") entries.push(...final.elements.map(readEntry));
  if (final === null && entries.length === 0 && !hasList && !isFromKit)
    return null;
  const known = entries.filter((entry) => entry !== null);
  if (known.length < entries.length) return null;
  // A pattern that leaves stories out makes the list no longer.
  const named = known.filter(
    (entry) => typeof entry !== "string" || !entry.startsWith("!"),
  );
  return {
    entries: named,
    isFinal: final !== null,
    isUsual:
      final === null ? entries.length === 0 && !hasList : final === "usual",
  };
}
