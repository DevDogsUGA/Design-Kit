/** Import paths in every kind of file that an app's source can import. */
import { dirname, join } from "node:path";
import { type FileHost, findImportedFile } from "./paths";
import {
  hasSyntaxErrors,
  type ModuleSpecifier,
  moduleSpecifiers,
} from "./stories";

export const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
export const MDX_FILE = /\.mdx$/;
export const STYLE_FILE = /\.css$/;

/** Finds import paths in a script, MDX, or CSS file. */
export function fileSpecifiers(
  content: string,
  file: string,
): ModuleSpecifier[] {
  if (SCRIPT_FILE.test(file)) return moduleSpecifiers(content, file);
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

/** A style sheet may leave out the `./` of a file beside it. */
export function besideStyle(
  specifier: string,
  file: string,
  isFile?: FileHost["isFile"],
): string | null {
  if (!STYLE_FILE.test(file) || /^[./]/.test(specifier)) return null;
  const path = join(dirname(file), specifier);
  return findImportedFile(path, STYLE_SUFFIXES, isFile) && path;
}

/**
 * What a style sheet may leave out of a path. It has no index files, because
 * the path of `@source` is a folder.
 */
export const STYLE_SUFFIXES = [
  "",
  ".css",
  ".ts",
  ".js",
  ".mts",
  ".mjs",
  ".cjs",
];
