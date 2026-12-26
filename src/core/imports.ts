/** Import paths in every kind of file that an app's source can import. */
import {
  hasSyntaxErrors,
  type ModuleSpecifier,
  moduleSpecifiers,
} from "./stories";

export const SCRIPT_FILE = /\.[cm]?[jt]sx?$/;
export const MDX_FILE = /\.mdx$/;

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
  const pattern =
    /(@(?:import|reference|config|plugin|source)\s+(?:url\(\s*)?|\burl\(\s*)(["'])(\.{1,2}\/[^"'\n]+)\2/g;
  return [...content.matchAll(pattern)].map((match) => {
    const start = match.index + match[1]!.length + 1;
    return { text: match[3]!, start, end: start + match[3]!.length };
  });
}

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

/** Removes a Vite query such as `?raw`. */
export function withoutQuery(specifier: string): string {
  return specifier.replace(/\?.*$/, "");
}
