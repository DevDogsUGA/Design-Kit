/**
 * Finds the options that still work and will go away. `doctor` and Storybook's
 * start use it. Like version.ts, this file must stay free of `node:` imports,
 * because the /storybook entry imports it and also runs in the browser.
 */
import { type DetectionHost, findRunner } from "./version";

/** The parts of `node:fs` and `node:path` that the search uses. */
export interface DeprecationHost extends DetectionHost {
  fs: DetectionHost["fs"] & {
    readdirSync(
      path: string,
      options: { withFileTypes: true },
    ): { name: string; isFile(): boolean; isDirectory(): boolean }[];
  };
}

export interface DeprecatedUse {
  /** The diagnostic ID in `doctor`. */
  id: string;
  message: string;
  /** Relative to the app, with forward slashes. */
  file: string;
}

const ANNOTATIONS = {
  id: "storybook.annotations-deprecated",
  message: "The option annotations of createStorybookPreview() is deprecated.",
};
const CANVAS = {
  id: "prototype.canvas-deprecated",
  message: "PrototypeCanvas is deprecated.",
};
const CANVAS_MODULE = String.raw`["'\`]@devdogsuga\/design-kit\/prototype["'\`]`;
const CANVAS_TEXT = new RegExp(`^${CANVAS_MODULE}$`);
/** `import` or `export`, then "type" or nothing, and what stands before `from`. */
const CANVAS_IMPORTS = new RegExp(
  String.raw`\b(?:import|export)\s+(type\s)?((?:(?!\b(?:import|export)\b)[^;"'\`])*?)\bfrom\s*${CANVAS_MODULE}`,
  "g",
);
const CANVAS_ON_DEMAND = new RegExp(
  String.raw`\b(?:import|require)\s*\(\s*${CANVAS_MODULE}\s*\)`,
);

const PREVIEW_FILE = /^\.storybook\/preview\.[cm]?[jt]sx?$/;
const SCRIPT_FILE = /\.(?:[cm]?[jt]sx?|mdx)$/;
const SKIPPED_FOLDERS = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  "storybook-static",
]);

/** What to use in place of each deprecated option. */
export const describeReplacement = (command: string): string =>
  `Compare and comment on stories in the review studio. Start it with "${command}".`;

/** Sorted by path. A file that cannot be read has no findings. */
export function findDeprecatedUses(
  host: DeprecationHost,
  appDir: string,
): DeprecatedUse[] {
  return listScripts(host, appDir).flatMap((file) => {
    let text: string;
    try {
      text = host.fs.readFileSync(host.path.join(appDir, file), "utf8");
    } catch {
      return [];
    }
    if (file.endsWith(".mdx")) text = withoutCodeExamples(text);
    return [
      ...(PREVIEW_FILE.test(file) && usesAnnotations(text)
        ? [{ ...ANNOTATIONS, file }]
        : []),
      ...(usesCanvas(text) ? [{ ...CANVAS, file }] : []),
    ];
  });
}

/** One entry for each deprecated option that the app uses. */
export function describeDeprecatedUses(
  host: DeprecationHost,
  appDir: string,
): { id: string; text: string }[] {
  const uses = findDeprecatedUses(host, appDir);
  if (uses.length === 0) return [];
  const replacement = describeReplacement(
    `${findRunner(host, appDir)} design-kit review`,
  );
  return [ANNOTATIONS, CANVAS].flatMap(({ id, message }) => {
    const files = uses.filter((use) => use.id === id).map(({ file }) => file);
    return files.length === 0
      ? []
      : [
          {
            id,
            text: `${message} ${replacement} Used in ${files.join(", ")}.`,
          },
        ];
  });
}

const hasPrinted = new Set<string>();

/**
 * Prints one text for each deprecated option to stderr, once. It does nothing
 * outside development, where a build or a story test loads the same config. It
 * never throws, because a warning must not stop Storybook.
 */
export function warnAboutDeprecatedUses(appDir: string): void {
  // In files for the browser, the bundler replaces the text process.env.NODE_ENV
  // with the mode of its own build. This form keeps the value of the app.
  const { NODE_ENV } = process.env;
  if (NODE_ENV !== "development") return;
  try {
    const host: DeprecationHost = {
      fs: process.getBuiltinModule("node:fs"),
      path: process.getBuiltinModule("node:path"),
    };
    for (const { id, text } of describeDeprecatedUses(host, appDir)) {
      if (hasPrinted.has(id)) continue;
      hasPrinted.add(id);
      console.error(text);
    }
  } catch {
    // The files of the app cannot be listed.
  }
}

function listScripts({ fs, path }: DeprecationHost, appDir: string): string[] {
  const files: string[] = [];
  const visit = (folder: string) => {
    let entries: ReturnType<typeof fs.readdirSync> = [];
    try {
      entries = fs.readdirSync(path.join(appDir, folder), {
        withFileTypes: true,
      });
    } catch {
      // This user may not read the folder. The others still count.
    }
    for (const entry of entries) {
      const file = folder ? `${folder}/${entry.name}` : entry.name;
      const isHidden = entry.name.startsWith(".") && file !== ".storybook";
      if (entry.isFile()) {
        if (SCRIPT_FILE.test(entry.name)) files.push(file);
      } else if (
        entry.isDirectory() &&
        !isHidden &&
        !SKIPPED_FOLDERS.has(entry.name)
      )
        visit(file);
    }
  };
  visit("");
  return files.sort();
}

/** The key of an option that is on, or a short form of it. */
const ANNOTATIONS_KEY = /^annotations\s*(?:$|:(?!\s*false\b))/;

function usesAnnotations(source: string): boolean {
  if (!source.includes("annotations")) return false;
  const code = withoutTexts(
    // A quoted key counts, and other texts do not.
    withoutComments(source).replaceAll(
      /(["'])annotations\1(?=\s*:)/g,
      "annotations",
    ),
  );
  const call = /\bcreateStorybookPreview\s*(?=\()/.exec(code);
  if (!call) return false;
  const [options = ""] = listEntries(code.slice(call.index + call[0].length));
  return hasAnnotations(options, code);
}

/**
 * Whether an object that the expression can give has the option. It looks at each
 * object and name in it, such as both sides of a condition.
 */
function hasAnnotations(
  expression: string,
  code: string,
  /** Names that this search has followed. */
  followed: readonly string[] = [],
): boolean {
  let depth = 0;
  let names = "";
  for (let index = 0; index < expression.length; index += 1) {
    const sign = expression.charAt(index);
    if (sign === "{") {
      if (depth === 0 && hasOption(expression.slice(index), code, followed))
        return true;
      depth += 1;
    }
    names += depth === 0 ? sign : " ";
    if (sign === "}") depth -= 1;
  }
  return [...names.matchAll(/(?<![\w$.]|\?\.)[A-Za-z_$][\w$]*/g)].some(
    ([name]) =>
      !followed.includes(name) &&
      hasAnnotations(valueOf(name, code), code, [...followed, name]),
  );
}

const hasOption = (
  object: string,
  code: string,
  followed: readonly string[],
): boolean =>
  listEntries(object).some((entry) =>
    entry.startsWith("...")
      ? hasAnnotations(entry.slice(3), code, followed)
      : ANNOTATIONS_KEY.test(entry),
  );

/** Empty for a name from another file, because nothing here says what it is. */
function valueOf(name: string, code: string): string {
  const declaration = new RegExp(
    String.raw`\b(?:const|let|var)\s+${name.replaceAll("$", String.raw`\$`)}(?![\w$])[^=;]*=`,
  ).exec(code);
  if (!declaration) return "";
  const rest = code.slice(declaration.index + declaration[0].length);
  let depth = 0;
  for (let index = 0; index < rest.length; index += 1) {
    const sign = rest.charAt(index);
    if ("{[(".includes(sign)) depth += 1;
    if ("}])".includes(sign)) depth -= 1;
    if (depth > 0) continue;
    const isEnd = sign === "\n" && STATEMENT.test(rest.slice(index));
    if (isEnd || depth < 0 || sign === ";") return rest.slice(0, index);
  }
  return rest;
}

/** The next statement, in a file without semicolons. */
const STATEMENT =
  /^\n\s*(?:export|import|const|let|var|function|async|class|type|interface)\b/;

/** What stands between the commas of the first pair of brackets. */
function listEntries(code: string): string[] {
  const entries: string[] = [];
  let depth = 0;
  let entry = "";
  for (const sign of code) {
    if ("}])".includes(sign)) depth -= 1;
    if (depth === 0 && "}])".includes(sign)) break;
    if (depth === 1 && sign === ",") {
      entries.push(entry.trim());
      entry = "";
    } else if (depth > 0) entry += sign;
    if ("{[(".includes(sign)) depth += 1;
  }
  return [...entries, entry.trim()].filter(Boolean);
}

/** MDX shows the code in fences and between backticks, and runs none of it. */
function withoutCodeExamples(text: string): string {
  let fence = "";
  return text
    .split("\n")
    .filter((line) => {
      if (fence) {
        const [end = ""] =
          /(?<=^[ \t>]*)(?:`{3,}|~{3,})(?=\s*$)/.exec(line) ?? [];
        if (end.startsWith(fence)) fence = "";
        return false;
      }
      // It can stand behind the sign of a list or a quote.
      [fence = ""] =
        /(?<=^(?:[ \t>]|[-*+][ \t]|\d+[.)][ \t])*)(?:`{3,}(?=[^`]*$)|~{3,})/.exec(
          line,
        ) ?? [];
      return !fence;
    })
    .join("\n")
    .replaceAll(/(?<!`)(`+)(?!`)[^]*?(?<!`)\1(?!`)/g, "");
}

function usesCanvas(source: string): boolean {
  if (!source.includes("PrototypeCanvas")) return false;
  const code = withoutComments(source);
  const isNamed = /\bPrototypeCanvas\b/.test(withoutTexts(code));
  if (isNamed && CANVAS_ON_DEMAND.test(code)) return true;
  // A page can show an import as a text, for example in Storybook's Source.
  const imports = code.replaceAll(TEXTS, (text) =>
    CANVAS_TEXT.test(text) ? text : '""',
  );
  return [...imports.matchAll(CANVAS_IMPORTS)].some(([, type, names = ""]) => {
    if (type) return false;
    if (names.includes("*")) return /\.\s*PrototypeCanvas\b/.test(code);
    return names
      .split(/[{},]/)
      .some((name) => /^PrototypeCanvas(\s+as\s|$)/.test(name.trim()));
  });
}

// TypeScript would read the code exactly, but the /storybook entry must not
// load it. A mistake here only adds or drops a warning.
const TEXT = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/;
const TEXTS = new RegExp(TEXT, "g");
const TEXTS_AND_COMMENTS = new RegExp(
  String.raw`(${TEXT.source})|\/\/.*|\/\*[^]*?\*\/`,
  "g",
);

const withoutComments = (source: string): string =>
  source.replaceAll(TEXTS_AND_COMMENTS, (_, text?: string) => text ?? " ");
const withoutTexts = (code: string): string => code.replaceAll(TEXTS, '""');
