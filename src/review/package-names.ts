/**
 * Finds what packages in node_modules take from the app's theme: custom
 * properties such as `--rdp-accent-color`, and classes that the theme can style.
 *
 * It follows the imports inside the packages, because reading whole folders
 * takes seconds. An icon package has an index file with thousands of icons, so
 * an index file leads only to the names that are imported. A name that a package
 * puts together from pieces stays unknown.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  fileSpecifiers,
  findLoadedFile,
  type Loader,
  loaderOf,
  SHEET_FILE,
  withoutTilde,
} from "../core/imports";
import { findImportedFile } from "../core/paths";
import type { PackageFinder } from "./packages";
import { namesIn, wordsOf } from "./theme-names";
import type { PackageNames } from "./theme-trace";

export interface PackageImport {
  path: string;
  from: string;
  loader: Loader;
  /** As in `ModuleSpecifier`. */
  names?: readonly string[];
}

export interface FoundNames extends PackageNames {
  /** Words of the theme values that a Tailwind plugin asks for. */
  calls: ReadonlySet<string>[];
  /** Every name in the style sheets. */
  names: ReadonlySet<string>;
}

/**
 * These read nothing from an app's theme and set no class, and they are large.
 * Storybook and Design-Kit draw their own pages with their own tokens.
 */
const PLAIN_PACKAGE =
  /^(react|react-dom|scheduler|next|vite|vitest|axe-core|storybook|@storybook\/.+|@devdogsuga\/design-kit|motion|framer-motion|tailwind-merge|tslib|postcss-selector-parser|@phosphor-icons\/.+|@floating-ui\/.+|@tanstack\/.+)$/;
const SCANNED_FILE = /\.([cm]?[jt]sx?|css|scss|sass|less)$/;
const SUFFIXES = {
  script: ["", ".js", ".mjs", ".cjs", ".ts", ".tsx", "/index.js", "/index.ts"],
  css: ["", ".css"],
};
const SASS_LOADERS: readonly Loader[] = ["sass", "sass-use", "sass-import"];

interface ScannedFile {
  tokens: string[];
  classes: string[];
  calls: ReadonlySet<string>[];
  names: ReadonlySet<string>;
  imports: ScannedImport[];
  /** Set for a file that only passes on what it imports. */
  exports: Map<string, ScannedImport[]> | null;
}

/** `names` is null for every name of the file. */
interface ScannedImport {
  path: string;
  names: string[] | null;
}

export interface PackageScanner {
  read: (entry: PackageImport) => FoundNames;
  clear: () => void;
}

/**
 * True for a package that is not scanned. The compiler of Tailwind names the
 * first words of every token, so only its style sheets count.
 */
export const isPlainPackage = (name: string, loader: Loader): boolean =>
  PLAIN_PACKAGE.test(name) || (name === "tailwindcss" && loader === "script");

/**
 * `locate` gives the place of a file in the trusted checkout of a commit. With
 * it, the scanner also reads what a build loads from a package.
 */
export function createPackageScanner(
  finder: PackageFinder,
  locate?: (path: string) => string,
): PackageScanner {
  const modes = locate ? [false, true] : [false];
  const files = new Map<string, ScannedFile>();
  const targets = new Map<string, string | null>();
  const answers = new Map<string, FoundNames>();

  function load(file: string): ScannedFile {
    let found = files.get(file);
    if (!found) {
      found = scan(readText(file), file);
      files.set(file, found);
    }
    return found;
  }

  const findTargets = (path: string, from: string, loader: Loader) => [
    ...new Set(
      // The names of an import-only file count for an `@use` too. A name too many
      // can only ask for a review that nobody needs.
      (loader === "sass" ? SASS_LOADERS : [loader]).flatMap((each) =>
        modes.flatMap(
          (isProduction) => findTarget(path, from, each, isProduction) ?? [],
        ),
      ),
    ),
  ];

  /** Null for the name of a package. */
  function findPath(path: string, from: string): string | null {
    if (!path.startsWith(".")) return null;
    const wanted = resolve(dirname(from), path);
    return locate ? locate(wanted) : wanted;
  }

  function findTarget(
    wanted: string,
    from: string,
    loader: Loader,
    isProduction: boolean,
  ) {
    const path = withoutTilde(wanted, loader);
    const start = findPath(path, from);
    const key = `${loader} ${start ?? `${isProduction}\n${path}\n${dirname(from)}`}`;
    let target = targets.get(key);
    if (target !== undefined) return target;
    let file = start;
    if (file === null) {
      // A name such as "#theme" stands for a file or a package.
      const mapped = path.startsWith("#")
        ? finder.findImport(path, from, loader, isProduction)
        : { target: path, from };
      file = mapped && findPath(mapped.target, mapped.from);
      const found =
        mapped && file === null
          ? finder.find(mapped.target, mapped.from, loader, isProduction)
          : null;
      if (found && !isPlainPackage(found.name, loader)) file = found.target;
    }
    target =
      file &&
      (loader === "script" || loader === "css"
        ? findImportedFile(file, SUFFIXES[loader])
        : findLoadedFile(file, loader));
    if (target && !SCANNED_FILE.test(target)) target = null;
    targets.set(key, target);
    return target;
  }

  return {
    read({ path, from, loader, names }) {
      const starts = findTargets(path, from, loader);
      if (starts.length === 0) return NOTHING;
      const key = `${starts.join("\n")}\n${names?.join(" ") ?? "*"}`;
      let answer = answers.get(key);
      if (!answer) {
        answer = collect(starts, names ?? null);
        answers.set(key, answer);
      }
      return answer;
    },
    clear() {
      for (const map of [files, targets, answers]) map.clear();
    },
  };

  function collect(
    starts: readonly string[],
    names: readonly string[] | null,
  ): FoundNames {
    const tokens = new Set<string>();
    const classes = new Set<string>();
    const calls: ReadonlySet<string>[] = [];
    const all = new Set<string>();
    const seen = new Set<string>();
    const queue = starts.map((file) => ({ file, names }));
    for (let next = queue.pop(); next; next = queue.pop()) {
      const { file, names: wanted } = next;
      const found = load(file);
      const loader = loaderOf(file);
      const follow = ({ path, names: taken }: ScannedImport) => {
        for (const target of findTargets(path, file, loader))
          queue.push({ file: target, names: taken });
      };
      if (found.exports && wanted) {
        for (const name of wanted) {
          const key = `${file}\n${name}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const own = found.exports.get(name);
          const stars = found.exports.get("*");
          for (const entry of own ?? []) follow(entry);
          // `export *` passes the name on. Without one, the name is a type.
          for (const { path } of own ? [] : (stars ?? []))
            follow({ path, names: [name] });
        }
        // An import without a name can add styles to the page.
        for (const entry of found.imports)
          if (entry.names?.length === 0) follow(entry);
        continue;
      }
      if (seen.has(file)) continue;
      seen.add(file);
      for (const name of found.tokens) tokens.add(name);
      for (const name of found.classes) classes.add(name);
      for (const name of found.names) all.add(name);
      calls.push(...found.calls);
      found.imports.forEach(follow);
    }
    return { tokens, classes, calls, names: all };
  }
}

const NOTHING: FoundNames = {
  tokens: new Set(),
  classes: new Set(),
  calls: [],
  names: new Set(),
};

function readText(file: string): string {
  try {
    // The names are ASCII, and this is the fastest way to read them.
    return readFileSync(file, "latin1");
  } catch {
    return "";
  }
}

/** A style sheet declares many tokens, and reads only these. */
const STYLE_TOKEN = /\b(?:var|theme)\(\s*(--[\w-]+)/g;
const SCRIPT_TOKEN = /(?<![\w-])--[a-zA-Z][\w-]*/g;
const THEME_CALL = /\btheme\(\s*["'`]([^"'`)]+)/g;
const CLASS_LIST =
  /(?:\bclass(?:Name)?|\banimation(?:Name|-name)?)["']?\s*[:=]\s*["'`]?([^"'`;{}\n]+)|\bclassList\.\w+\(([^)]*)\)/g;
const STYLE_IMPORT = /@import\s+(?:url\(\s*)?["']?([^"'()\s;]+)/g;

/** Sass can leave out the `./` of a file beside it. */
const sheetPaths = (text: string, file: string): string[] =>
  fileSpecifiers(text, file).flatMap(({ text: path }) =>
    /^[.@~]/.test(path) ? [path] : [`./${path}`, path],
  );

function scan(text: string, file: string): ScannedFile {
  if (loaderOf(file) !== "script") {
    const paths = SHEET_FILE.test(file)
      ? sheetPaths(text, file)
      : [...text.matchAll(STYLE_IMPORT)].map(([, path = ""]) => path);
    return {
      tokens: [...text.matchAll(STYLE_TOKEN)].map(([, name = ""]) => name),
      classes: [],
      calls: [],
      names: namesIn(text),
      imports: paths.map((path) => ({ path, names: null })),
      exports: null,
    };
  }
  const has = (part: string) => text.includes(part);
  return {
    tokens: has("--")
      ? [...text.matchAll(SCRIPT_TOKEN)].map(([name]) => name)
      : [],
    classes:
      has("class") || has("animation")
        ? [...text.matchAll(CLASS_LIST)].flatMap(([, first, second]) => [
            ...namesIn(first ?? second ?? ""),
          ])
        : [],
    calls: has("theme(")
      ? [...text.matchAll(THEME_CALL)].map(
          ([, path = ""]) => new Set([...namesIn(path)].flatMap(wordsOf)),
        )
      : [],
    names: new Set(),
    ...scanImports(text),
  };
}

const STATEMENT =
  /\b(import|export)\b\s*([\w$\s{},*]*?)\s*\bfrom\s*["']([^"'\n]+)["'];?/g;
const ANY_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"'\n]+)["']/g;
const LOCAL_EXPORT = /\bexport\s*\{([^}]*)\}\s*;?/g;
const COMMENT = /\/\*[^]*?\*\/|^\s*\/\/.*$/gm;

/** Regular expressions find these ten times faster than a parser. */
function scanImports(text: string): Pick<ScannedFile, "imports" | "exports"> {
  const imports: ScannedImport[] = [];
  const exported = new Map<string, ScannedImport[]>();
  const locals = new Map<string, ScannedImport>();
  const named = new Set<string>();
  const add = (name: string, entry: ScannedImport) =>
    exported.set(name, [...(exported.get(name) ?? []), entry]);
  for (const [, kind, clause = "", path = ""] of text.matchAll(STATEMENT)) {
    named.add(path);
    const names = readClause(clause);
    imports.push({
      path,
      names: names.some(({ from }) => from === null)
        ? null
        : names.flatMap(({ from }) => from ?? []),
    });
    for (const { from, to } of names) {
      const entry = { path, names: from === null ? null : [from] };
      if (kind === "import") locals.set(to, entry);
      else add(to, entry);
    }
  }
  for (const [, path = ""] of text.matchAll(ANY_IMPORT))
    // `import "./styles.css"` takes no name, and `require()` can take any.
    if (!named.has(path))
      imports.push({
        path,
        names: new RegExp(`import\\s*["']${escape(path)}["']`).test(text)
          ? []
          : null,
      });

  if (named.size === 0 || /\bfunction[\s(*]|=>/.test(text))
    return { imports, exports: null };
  const rest = text
    .replace(COMMENT, "")
    .replace(STATEMENT, "")
    .replace(LOCAL_EXPORT, "")
    .replace(/\bimport\s*["'][^"'\n]+["'];?|["']use \w+["'];?/g, "");
  if (rest.trim() !== "") return { imports, exports: null };
  for (const [, clause = ""] of text
    .replace(STATEMENT, "")
    .matchAll(LOCAL_EXPORT))
    for (const { from, to } of readClause(`{${clause}}`)) {
      const entry = locals.get(from ?? "");
      if (!entry) return { imports, exports: null };
      add(to, entry);
    }
  return { imports, exports: exported };
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The names in `React, { a, b as c }`. `from` is the name in the other file, or
 * null for all of them. `*` is the name of `export *`.
 */
function readClause(clause: string): { from: string | null; to: string }[] {
  const inBraces = /\{([^}]*)\}/.exec(clause)?.[1] ?? "";
  const names: { from: string | null; to: string }[] = [];
  for (const entry of inBraces.split(",")) {
    const [from = "", to = from] = entry
      .trim()
      .replace(/^type\s+/, "")
      .split(/\s+as\s+/);
    if (from !== "") names.push({ from, to });
  }
  for (const entry of clause.replace(/\{[^}]*\}/, "").split(",")) {
    const name = entry.trim().replace(/^type\s+/, "");
    const all = /^\*(?:\s*as\s+([\w$]+))?$/.exec(name);
    if (all) names.push({ from: null, to: all[1] ?? "*" });
    else if (name !== "") names.push({ from: "default", to: name });
  }
  return names;
}
