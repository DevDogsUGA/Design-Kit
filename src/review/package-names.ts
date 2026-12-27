/**
 * Finds what packages in node_modules take from the app's theme: custom
 * properties such as `--rdp-accent-color`, and classes that the theme can style.
 *
 * It follows the imports inside the packages, because reading whole folders
 * takes seconds. An icon package has an index file with thousands of icons, so
 * an index file leads only to the names that are imported. A name that a package
 * puts together from pieces is not among its classes, and `words` has the pieces.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { findImportedFile } from "../core/paths";
import { splitPackageSpecifier } from "../core/theme-files";
import type { PackageFinder } from "./packages";
import { namesIn, type TagNames, tagsIn, wordsOf } from "./theme-names";
import type { PackageNames } from "./theme-trace";

export interface PackageImport {
  path: string;
  from: string;
  isStyle: boolean;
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
/** True for an import of one of them, also when it is not installed. */
export const isPlainPackage = (path: string): boolean =>
  PLAIN_PACKAGE.test(splitPackageSpecifier(path)?.name ?? "");

/**
 * Those of them that set `data-*` attributes, such as `data-status` on a link
 * of TanStack Router and `data-nimg` on an image of Next.js.
 */
const SETS_ATTRIBUTES =
  /^(next|motion|framer-motion|@floating-ui\/react|@tanstack\/.*(router|start).*)$/;
const SCANNED_FILE = /\.([cm]?[jt]sx?|css)$/;
const SUFFIXES = [
  "",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  "/index.js",
  "/index.ts",
];

interface ScannedFile {
  tokens: string[];
  classes: string[];
  calls: ReadonlySet<string>[];
  names: ReadonlySet<string>;
  /** Of a script. */
  words: ReadonlySet<string>;
  attributes: string[];
  joinsAttributes: boolean;
  tags: TagNames;
  imports: ScannedImport[];
  /** Set for a file that only passes on what it imports. */
  exports: Map<string, ScannedImport[]> | null;
}

type ScanTarget =
  | { kind: "file"; file: string }
  /** `setsAttributes` is true for a package that nobody reads. */
  | { kind: "none"; setsAttributes: boolean };

/** `names` is null for every name of the file. */
interface ScannedImport {
  path: string;
  names: string[] | null;
}

export interface PackageScanner {
  read: (entry: PackageImport) => FoundNames;
  clear: () => void;
}

export function createPackageScanner(finder: PackageFinder): PackageScanner {
  const files = new Map<string, ScannedFile>();
  const targets = new Map<string, ScanTarget>();
  const answers = new Map<string, FoundNames>();

  function load(file: string): ScannedFile {
    let found = files.get(file);
    if (!found) {
      found = scan(readText(file), file.endsWith(".css"));
      files.set(file, found);
    }
    return found;
  }

  function findTarget(
    path: string,
    from: string,
    isStyle: boolean,
  ): ScanTarget {
    const isRelative = path.startsWith(".");
    const start = isRelative ? resolve(dirname(from), path) : null;
    const key = start ?? `${isStyle ? "css" : "js"}\n${path}\n${dirname(from)}`;
    let target = targets.get(key);
    if (target !== undefined) return target;
    let file = start;
    let setsAttributes = false;
    if (file === null) {
      const found = finder.find(path, from, isStyle);
      const isPlain =
        PLAIN_PACKAGE.test(found?.name ?? "") ||
        // The compiler names the first words of every token.
        (found?.name === "tailwindcss" && !isStyle);
      file = isPlain ? null : (found?.target ?? null);
      setsAttributes = !isStyle && SETS_ATTRIBUTES.test(found?.name ?? "");
    }
    const found =
      file && findImportedFile(file, isStyle ? ["", ".css"] : SUFFIXES);
    target =
      found && SCANNED_FILE.test(found)
        ? { kind: "file", file: found }
        : { kind: "none", setsAttributes };
    targets.set(key, target);
    return target;
  }

  return {
    read({ path, from, isStyle, names }) {
      const start = findTarget(path, from, isStyle);
      if (start.kind === "none")
        return start.setsAttributes ? NOT_READ : NOTHING;
      const key = `${start.file}\n${names?.join(" ") ?? "*"}`;
      let answer = answers.get(key);
      if (!answer) {
        answer = collect(start.file, names ?? null);
        answers.set(key, answer);
      }
      return answer;
    },
    clear() {
      for (const map of [files, targets, answers]) map.clear();
    },
  };

  function collect(start: string, names: readonly string[] | null): FoundNames {
    const tokens = new Set<string>();
    const classes = new Set<string>();
    const calls: ReadonlySet<string>[] = [];
    const all = new Set<string>();
    const words: ReadonlySet<string>[] = [];
    const attributes = new Set<string>();
    let otherAttributes: FoundNames["otherAttributes"] = "none";
    const tags = new Set<string>();
    let setsHtml = false;
    const seen = new Set<string>();
    const queue: { file: string; names: readonly string[] | null }[] = [
      { file: start, names },
    ];
    for (let next = queue.pop(); next; next = queue.pop()) {
      const { file, names: wanted } = next;
      const found = load(file);
      const isStyle = file.endsWith(".css");
      const follow = ({ path, names: taken }: ScannedImport) => {
        const target = findTarget(path, file, isStyle);
        if (target.kind === "file")
          queue.push({ file: target.file, names: taken });
        else if (target.setsAttributes) otherAttributes = "any";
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
      words.push(found.words);
      for (const name of found.attributes) attributes.add(name);
      if (found.joinsAttributes && otherAttributes === "none")
        otherAttributes = "joined";
      if (found.tags === "any") setsHtml = true;
      else for (const tag of found.tags) tags.add(tag);
      found.imports.forEach(follow);
    }
    return {
      ...{ tokens, classes, calls, names: all, words },
      ...{ attributes, otherAttributes, tags: setsHtml ? "any" : tags },
    };
  }
}

const NOTHING: FoundNames = {
  tokens: new Set(),
  classes: new Set(),
  calls: [],
  names: new Set(),
};
const NOT_READ: FoundNames = { ...NOTHING, otherAttributes: "any" };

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
const ATTRIBUTE = /(?<![\w-])data-[a-zA-Z][\w-]*/g;
/** `data-${key}`, `"data-" + key` and `dataset`. */
const JOINED_ATTRIBUTE =
  /(?<![\w-])data-(?![\w-])|(?<![\w-])data-[\w-]*(?:\$\{|-["'`])|\bdataset\b/;
const THEME_CALL = /\btheme\(\s*["'`]([^"'`)]+)/g;
const CLASS_LIST =
  /(?:\bclass(?:Name)?|\banimation(?:Name|-name)?)["']?\s*[:=]\s*["'`]?([^"'`;{}\n]+)|\bclassList\.\w+\(([^)]*)\)/g;
const STYLE_IMPORT = /@import\s+(?:url\(\s*)?["']?([^"'()\s;]+)/g;

function scan(text: string, isStyle: boolean): ScannedFile {
  if (isStyle)
    return {
      tokens: [...text.matchAll(STYLE_TOKEN)].map(([, name = ""]) => name),
      classes: [],
      calls: [],
      names: namesIn(text),
      words: new Set(),
      attributes: [],
      joinsAttributes: false,
      tags: new Set(),
      imports: [...text.matchAll(STYLE_IMPORT)].map(([, path = ""]) => ({
        path,
        names: null,
      })),
      exports: null,
    };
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
    words: new Set([...namesIn(text)].flatMap(wordsOf)),
    attributes: has("data-")
      ? [...text.matchAll(ATTRIBUTE)].map(([name]) => name.toLowerCase())
      : [],
    joinsAttributes: JOINED_ATTRIBUTE.test(text),
    tags: tagsIn(text),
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
