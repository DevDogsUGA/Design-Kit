/** Import paths in every kind of file that an app's source can import. */
import { basename, dirname, join } from "node:path";
import { type FileHost, findImportedFile } from "./paths";
import { sheetImports, type SheetSyntax } from "./sheet-imports";
import {
  hasSyntaxErrors,
  type ModuleSpecifier,
  moduleSpecifiers,
} from "./stories";

export const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
export const MDX_FILE = /\.mdx$/;
/** The only style sheets that the theme and a browser can read as they are. */
export const STYLE_FILE = /\.css$/;
/** Sass or Less, which a build turns into CSS. */
export const SHEET_FILE = /\.(scss|sass|less)$/;

/**
 * Who follows the imports of a file. Each one looks for other files. "sass" is
 * Vite for a Sass file. "sass-use" and "sass-import" are Sass itself, whose
 * `@import` looks for import-only files such as `_colors.import.scss` first.
 */
export type Loader =
  "script" | "css" | "less" | "sass" | "sass-use" | "sass-import";

export function loaderOf(file: string): Loader {
  if (STYLE_FILE.test(file)) return "css";
  const syntax = syntaxOf(file);
  if (syntax === null) return "script";
  return syntax === "less" ? "less" : "sass";
}

/**
 * Everyone who can load the import of a sheet, with Vite first. Vite's own
 * versions differ in their order for Sass, and tools without Vite leave the
 * choice to Sass. So the file of each one counts.
 */
export function loadersOf(
  file: string,
  { rule }: Pick<ModuleSpecifier, "rule"> = {},
): Loader[] {
  const loader = loaderOf(file);
  if (loader !== "sass" || rule === "asset") return [loader];
  return [loader, rule === "import" ? "sass-import" : "sass-use"];
}

function syntaxOf(file: string): SheetSyntax | null {
  if (file.endsWith(".scss")) return "scss";
  if (file.endsWith(".sass")) return "sass";
  return file.endsWith(".less") ? "less" : null;
}

/** Finds import paths in a script, MDX, CSS, Sass, or Less file. */
export function fileSpecifiers(
  content: string,
  file: string,
): ModuleSpecifier[] {
  if (SCRIPT_FILE.test(file)) return moduleSpecifiers(content, file);
  const syntax = syntaxOf(file);
  if (syntax !== null) return sheetImports(content, syntax);
  if (MDX_FILE.test(file)) {
    return mdxModuleBlocks(content).flatMap(({ text, start: offset }) =>
      moduleSpecifiers(text, "block.tsx").map((specifier) => ({
        ...specifier,
        start: offset + specifier.start,
        end: offset + specifier.end,
      })),
    );
  }
  return [...content.matchAll(CSS_PATH)].flatMap((match) => {
    const [, before = "", quote = "", quoted, plain] = match;
    const text = quoted ?? plain ?? "";
    // An address or a data URL is no file. `#x` can be an element of the page,
    // or an import through package.json.
    if (/^(\/\/|[a-z][a-z\d+.-]*:)/i.test(text)) return [];
    const start = match.index + before.length + quote.length;
    const end = start + text.length;
    return before.startsWith("@source")
      ? [{ text, start, end, isSearched: true as const }]
      : [{ text, start, end }];
  });
}

/** `@import "x"`, `url("x")`, and `url(x)`. A path with an escape is left out. */
const CSS_PATH =
  /(@(?:import|reference|config|plugin|source)\s+(?:url\(\s*)?|\burl\(\s*)(?:(["'])([^"'\n]+)\2|([^\s"'()\\;]+)(?=\s*\)))/g;

/** Opens fenced code. The fence may be inside a quote or a list item. */
const MDX_FENCE = /^((?:\s|>|[-*+]\s|\d+[.)]\s)*)(`{3,}(?=[^`]*$)|~{3,})/;

function blockquoteDepth(prefix: string): number {
  let count = 0;
  for (const ch of prefix) if (ch === ">") count += 1;
  return count;
}

function leadingQuoteDepth(line: string): number {
  const match = /^[\s>]*/.exec(line)?.[0] ?? "";
  return blockquoteDepth(match);
}

/**
 * Finds the import and export blocks of an MDX file. As in MDX, a block starts
 * at the beginning of a line and ends at the first blank line before which it
 * is valid code. Fenced code and MDX `{/* ... *\/}` comments are left out.
 */
function mdxModuleBlocks(content: string): { text: string; start: number }[] {
  const lines = content.match(/[^\n]*(?:\n|$)/g) ?? [];
  const blocks: { text: string; start: number }[] = [];
  let fence: { marker: string; quoteDepth: number } | null = null;
  let commentState: "none" | "comment" | "closing" = "none";
  let start = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineStart = start;
    start += line.length;

    if (commentState === "comment") {
      const endIdx = line.indexOf("*/");
      if (endIdx !== -1) {
        commentState = line.slice(endIdx + 2).includes("}")
          ? "none"
          : "closing";
      }
      continue;
    }
    if (commentState === "closing") {
      if (line.includes("}")) commentState = "none";
      continue;
    }

    if (fence) {
      if (fence.quoteDepth > 0 && leadingQuoteDepth(line) < fence.quoteDepth) {
        fence = null;
      } else {
        const closing = /^[\s>]*(`{3,}|~{3,})\s*$/.exec(line)?.[1];
        if (closing?.startsWith(fence.marker)) fence = null;
        continue;
      }
    }

    const fenceMatch = MDX_FENCE.exec(line);
    if (fenceMatch) {
      fence = {
        marker: fenceMatch[2]!,
        quoteDepth: blockquoteDepth(fenceMatch[1]!),
      };
      continue;
    }

    const commentOpen = /^\s*\{\s*\/\*/.exec(line);
    if (commentOpen) {
      const afterOpen = line.slice(commentOpen[0].length);
      const endIdx = afterOpen.indexOf("*/");
      if (endIdx === -1) {
        commentState = "comment";
      } else if (!afterOpen.slice(endIdx + 2).includes("}")) {
        commentState = "closing";
      }
      continue;
    }

    if (!/^(?:import|export)\b/.test(line)) continue;

    let text = line;
    let first: { text: string; index: number } | undefined;
    let end = index + 1;
    for (; end < lines.length; end += 1) {
      if (lines[end]!.trim() === "" || MDX_FENCE.test(lines[end]!)) {
        first ??= { text, index: end };
        if (!hasSyntaxErrors(text, "block.tsx")) break;
      }
      text += lines[end]!;
    }
    if (end === lines.length && first && hasSyntaxErrors(text, "block.tsx")) {
      // It is not code, so the rest of the file is not part of it.
      text = first.text;
      end = first.index;
    }
    blocks.push({ text, start: lineStart });
    start = lineStart + text.length;
    index = end - 1;
  }
  return blocks;
}

/**
 * Removes a Vite query such as `?raw`, and the element of an SVG file as in
 * `icons.svg#close`. The first character stays, because "#lib/date" is an import
 * of the package itself.
 */
export function withoutQuery(specifier: string): string {
  return specifier.replace(/(?!^)[?#].*$/, "");
}

/**
 * In Sass and Less, `~bootstrap/a` is a package in projects that come from
 * webpack. In Vite, such a project has an alias for it.
 */
export const withoutTilde = (specifier: string, loader: Loader): string =>
  loader === "script" || loader === "css"
    ? specifier
    : specifier.replace(/^~(?=[^/])/, "");

/** A style sheet may leave out the `./` of a file beside it. */
export function besideStyle(
  specifier: string,
  file: string,
  isFile?: FileHost["isFile"],
  loader = loaderOf(file),
): string | null {
  if (loader === "script" || /^[./]/.test(specifier)) return null;
  const path = join(dirname(file), specifier);
  return findLoadedFile(path, loader, isFile) && path;
}

/** Finds the file that `loader` loads for a resolved import path. */
export function findLoadedFile(
  path: string,
  loader: Loader,
  isFile?: FileHost["isFile"],
): string | null {
  switch (loader) {
    case "script":
      return findImportedFile(path, undefined, isFile);
    case "css":
      return findImportedFile(path, STYLE_SUFFIXES, isFile);
    case "less":
      return findFirst([path, `${path}.less`, `${path}.css`], isFile);
    case "sass":
      return findFirst(
        [
          path,
          ...withSassEnding(path),
          ...withSassEnding(join(path, "index")),
          ...withSassEnding(join(path, "_index")),
          partialOf(path),
          ...withSassEnding(partialOf(path)),
        ],
        isFile,
      );
    case "sass-use":
    case "sass-import":
      return findFirst(sassPaths(path, loader === "sass-import"), isFile);
    default: {
      const _exhaustive: never = loader;
      return _exhaustive;
    }
  }
}

/** With one suffix, this only asks whether the file is there. */
const findFirst = (
  paths: readonly string[],
  isFile?: FileHost["isFile"],
): string | null =>
  paths.find((path) => findImportedFile(path, [""], isFile) !== null) ?? null;

const withSassEnding = (path: string): string[] =>
  [".scss", ".sass", ".css"].map((extension) => path + extension);

/** `_colors.scss` for `colors.scss`. */
const partialOf = (path: string): string =>
  join(dirname(path), `_${basename(path)}`);

/**
 * Where Sass itself looks, in its order. It stops with an error when two of the
 * files are equally good, such as `a.scss` and `_a.scss`. Then Vite's choice is
 * the first one here.
 */
function sassPaths(path: string, isImport: boolean): string[] {
  const extension = /\.(scss|sass|css)$/.exec(path)?.[0] ?? "";
  const start = path.slice(0, path.length - extension.length);
  const starts = extension === "" ? [start, join(start, "index")] : [start];
  // The browser loads `@import "a.css"`, so Sass looks for no other file.
  const hasMark = isImport && extension !== ".css";
  return starts
    .flatMap((name) => (hasMark ? [`${name}.import`, name] : [name]))
    .map((name) => [name, partialOf(name)])
    .flatMap((names) =>
      extension === ""
        ? [
            ...names.flatMap((name) => [`${name}.scss`, `${name}.sass`]),
            ...names.map((name) => `${name}.css`),
          ]
        : names.map((name) => name + extension),
    );
}

/**
 * What a style sheet may leave out of a path. It has no index files, because
 * the path of `@source` is a folder.
 */
const STYLE_SUFFIXES = ["", ".css", ".ts", ".js", ".mts", ".mjs", ".cjs"];
