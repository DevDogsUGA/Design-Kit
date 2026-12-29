/**
 * Finds the scripts, styles and markup asset paths of `.vue`, `.svelte` and
 * `.astro` files without a compiler of the framework. Positions count from the
 * start of the file. When a language or block boundary is unclear, it reports a
 * problem so the item becomes unknown instead of missing a dependency.
 */
import { cssSpecifiers, sheetImports, type SheetSyntax } from "./sheet-imports";
import { type ModuleSpecifier, moduleSpecifiers } from "./stories";

/** Component files of Vue, Svelte and Astro, which hold scripts, styles and markup. */
export const COMPONENT_FILE = /\.(vue|svelte|astro)$/;

export type ComponentKind = "vue" | "svelte" | "astro";

export type StyleSyntax = "css" | SheetSyntax;

export interface ScriptPart {
  /** File name that sets the TypeScript parser mode (.ts, .tsx, .jsx or .js). */
  fileName: string;
  text: string;
  start: number;
  end: number;
}

export interface StylePart {
  syntax: StyleSyntax;
  text: string;
  start: number;
  end: number;
}

export interface ComponentProblem {
  /** Without a full stop. */
  text: string;
  isHidden: true;
}

export interface ComponentParts {
  scripts: ScriptPart[];
  styles: StylePart[];
  /** Imports from `src` attributes on top-level blocks. */
  blockRefs: ModuleSpecifier[];
  problems: ComponentProblem[];
}

export interface ComponentScan {
  imports: ModuleSpecifier[];
  problems: ComponentProblem[];
}

interface TagAttribute {
  name: string;
  value: string;
  start: number;
  end: number;
}

interface TagOpening {
  /** Start of `<tag`. */
  start: number;
  /** End of `<tag`, where attributes begin. */
  attrStart: number;
  /** Index of the closing `>`, or -1 when missing. */
  tagEnd: number;
  isSelfClosing: boolean;
  attributes: TagAttribute[];
}

const SCRIPT_OPEN = /<script(?=[\s/>]|$)/gi;
const SCRIPT_CLOSE = /<\/script(?=[\s>])/gi;
const STYLE_OPEN = /<style(?=[\s/>]|$)/gi;
const STYLE_CLOSE = /<\/style(?=[\s>])/gi;
const TEMPLATE_OPEN = /<template(?=[\s/>]|$)/gi;

const ASTRO_FRONTMATTER_OPEN = /^(?:\uFEFF)?[ \t]*---[ \t]*(?:\r?\n|$)/;
const ASTRO_FENCE_LINE = /^[ \t]*---[ \t]*(?:\r?\n|$)/gm;

/** External URLs, data URLs and scheme URLs are no local files. */
const URL_SCHEME = /^(\/\/|[a-z][a-z\d+.-]*:)/i;

/**
 * Only scripts that contain one of these words can yield a module specifier.
 * Skipping everything else keeps hostile files with many empty tags linear.
 */
const MAY_IMPORT =
  /\b(?:import|export|require|URL|(?:do|un)?[Mm]ock|importActual|importMock|requireActual|requireMock)\b/;

/** Relative or aliased asset paths in HTML markup attributes. */
const MARKUP_ATTR =
  /(?<![\w:-])(src|href|xlink:href|poster|srcset)\s*=\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"'`<>={}\r\n]+))/gi;

/** Dynamic `import(...)` calls in markup expressions. */
const DYNAMIC_IMPORT = /(?<![\w$.])import\s*\(/g;

export function componentKindOf(file: string): ComponentKind | null {
  if (file.endsWith(".vue")) return "vue";
  if (file.endsWith(".svelte")) return "svelte";
  return file.endsWith(".astro") ? "astro" : null;
}

/**
 * Extracts script and style blocks, top-level block `src` imports and parse
 * problems from a `.vue`, `.svelte` or `.astro` file. Each `<script` and
 * `<style` in the text is scanned by itself so a deceptive comment, attribute
 * or string cannot hide a real block.
 */
export function findComponentParts(
  content: string,
  kind: ComponentKind,
  displayName: string,
): ComponentParts {
  const scripts: ScriptPart[] = [];
  const styles: StylePart[] = [];
  const blockRefs: ModuleSpecifier[] = [];
  const problemTexts = new Set<string>();
  const addProblem = (text: string) => {
    problemTexts.add(text);
  };

  if (kind === "astro") {
    const frontmatter = findAstroFrontmatter(content, displayName, addProblem);
    if (frontmatter) scripts.push(frontmatter);
  }

  // Scan <script> blocks blindly across the whole text.
  const scriptOpenings = findTagOpenings(content, SCRIPT_OPEN);
  const scriptClosings = findMatches(content, SCRIPT_CLOSE);
  for (const opening of scriptOpenings) {
    const lang = resolveScriptLang(opening, kind, displayName, addProblem);
    for (const ref of readBlockSrc(opening, undefined)) blockRefs.push(ref);
    if (opening.isSelfClosing) continue;
    if (opening.tagEnd === -1) {
      addProblem(unclosedBlockReason(displayName, "<script>"));
    } else if (lang !== null) {
      // Paired below in O(N) grouping.
    }
  }
  collectBlockSpans(
    content,
    scriptOpenings,
    scriptClosings,
    displayName,
    "<script>",
    addProblem,
    (opening, start, end) => {
      const fileName = resolveScriptLang(opening, kind, displayName, () => {});
      if (fileName === null) return;
      scripts.push({
        fileName,
        text: content.slice(start, end),
        start,
        end,
      });
    },
  );

  // Scan <style> blocks blindly across the whole text.
  const styleOpenings = findTagOpenings(content, STYLE_OPEN);
  const styleClosings = findMatches(content, STYLE_CLOSE);
  for (const opening of styleOpenings) {
    const syntax = resolveStyleLang(opening, displayName, addProblem);
    for (const ref of readBlockSrc(opening, styleSpecLoader(syntax)))
      blockRefs.push(ref);
    if (opening.isSelfClosing) continue;
    if (opening.tagEnd === -1) {
      addProblem(unclosedBlockReason(displayName, "<style>"));
    }
  }
  collectBlockSpans(
    content,
    styleOpenings,
    styleClosings,
    displayName,
    "<style>",
    addProblem,
    (opening, start, end) => {
      const syntax = resolveStyleLang(opening, displayName, () => {});
      if (syntax === null) return;
      styles.push({
        syntax,
        text: content.slice(start, end),
        start,
        end,
      });
    },
  );

  // Scan <template> tags for unknown languages (such as pug) and `src`.
  const templateOpenings = findTagOpenings(content, TEMPLATE_OPEN);
  for (const opening of templateOpenings) {
    for (const attr of opening.attributes) {
      if (attr.name === "lang") {
        const lang = attr.value.trim().toLowerCase();
        if (lang !== "" && lang !== "html") {
          addProblem(
            `${displayName} has a <template> block with the language "${attr.value}", and Design-Kit cannot read it. Write the template in HTML`,
          );
        }
      }
    }
    for (const ref of readBlockSrc(opening, undefined)) blockRefs.push(ref);
  }

  // Vue top-level custom blocks, such as `<i18n src="./en.json">`.
  if (kind === "vue") {
    for (const ref of findVueCustomBlockRefs(content)) blockRefs.push(ref);
  }

  return {
    scripts,
    styles,
    blockRefs,
    problems: [...problemTexts].map((text) => ({ text, isHidden: true })),
  };
}

/** Reads every import specifier and problem from a `.vue`, `.svelte` or `.astro` file. */
export function readComponentFile(
  content: string,
  file: string,
  displayName = file,
): ComponentScan {
  const kind = componentKindOf(file);
  if (kind === null) return { imports: [], problems: [] };
  const parts = findComponentParts(content, kind, displayName);
  const found: ModuleSpecifier[] = [...parts.blockRefs];

  for (const script of parts.scripts) {
    if (!MAY_IMPORT.test(script.text)) continue;
    for (const specifier of moduleSpecifiers(script.text, script.fileName)) {
      found.push({
        ...specifier,
        start: script.start + specifier.start,
        end: script.start + specifier.end,
      });
    }
  }

  for (const style of parts.styles) {
    const loader =
      style.syntax === "css"
        ? "css"
        : style.syntax === "less"
          ? "less"
          : "sass";
    const specifiers =
      style.syntax === "css"
        ? cssSpecifiers(style.text)
        : sheetImports(style.text, style.syntax);
    for (const specifier of specifiers) {
      found.push({
        ...specifier,
        loader,
        start: style.start + specifier.start,
        end: style.start + specifier.end,
      });
    }
  }

  for (const specifier of findDynamicImports(content)) found.push(specifier);
  for (const specifier of findMarkupAssets(content)) found.push(specifier);

  return {
    imports: mergeSpecifiers(found),
    problems: parts.problems,
  };
}

function unclosedBlockReason(displayName: string, tag: string): string {
  return `${displayName} has an unclosed ${tag} block, and Design-Kit cannot tell where it ends. Close the ${tag} block`;
}

/**
 * Finds Astro frontmatter between the opening `---` and the last `---` fence
 * line. Reading up to the last fence keeps imports after a `---` inside a
 * string, while TypeScript still parses imports before broken code after the
 * real closing fence.
 */
function findAstroFrontmatter(
  content: string,
  displayName: string,
  addProblem: (text: string) => void,
): ScriptPart | null {
  const open = ASTRO_FRONTMATTER_OPEN.exec(content);
  if (!open) return null;
  const start = open[0].length;
  ASTRO_FENCE_LINE.lastIndex = start;
  let lastFence = -1;
  for (
    let match = ASTRO_FENCE_LINE.exec(content);
    match !== null;
    match = ASTRO_FENCE_LINE.exec(content)
  ) {
    lastFence = match.index;
    if (match[0].length === 0) break;
  }
  if (lastFence === -1) {
    addProblem(
      `${displayName} has Astro frontmatter without a closing "---" line. Add a closing "---" line after the frontmatter`,
    );
    return null;
  }
  return {
    fileName: "frontmatter.ts",
    text: content.slice(start, lastFence),
    start,
    end: lastFence,
  };
}

/** Matches all start indices of `pattern` in one linear pass. */
function findMatches(content: string, pattern: RegExp): number[] {
  pattern.lastIndex = 0;
  const indices: number[] = [];
  for (
    let match = pattern.exec(content);
    match !== null;
    match = pattern.exec(content)
  ) {
    indices.push(match.index);
  }
  return indices;
}

/**
 * Finds every opening tag matching `pattern`, its closing `>` in O(N) total
 * time across all openings, and its parsed attributes in O(N) total time.
 */
function findTagOpenings(content: string, pattern: RegExp): TagOpening[] {
  pattern.lastIndex = 0;
  const raw: { start: number; attrStart: number }[] = [];
  for (
    let match = pattern.exec(content);
    match !== null;
    match = pattern.exec(content)
  ) {
    raw.push({ start: match.index, attrStart: match.index + match[0].length });
  }
  if (raw.length === 0) return [];

  const attrStarts = raw.map((entry) => entry.attrStart);
  const tagEnds = findTagEnds(content, attrStarts);

  // Group openings that share the same tagEnd so attribute scanning stays O(N)
  // even when a hostile file repeats `<script ` thousands of times before one `>`.
  const byEnd = new Map<number, number[]>();
  for (let index = 0; index < raw.length; index += 1) {
    const end = tagEnds[index]!;
    if (end === -1) continue;
    const list = byEnd.get(end);
    if (list) list.push(index);
    else byEnd.set(end, [index]);
  }

  const attributesByIndex: TagAttribute[][] = raw.map(() => []);
  for (const [end, indices] of byEnd) {
    const isSelfClosing = end > 0 && content[end - 1] === "/";
    const headerEnd = isSelfClosing ? end - 1 : end;
    if (indices.length <= 2) {
      for (const idx of indices) {
        attributesByIndex[idx] = parseAttributes(
          content,
          raw[idx]!.attrStart,
          headerEnd,
        );
      }
      continue;
    }
    // For many openings sharing one `>`: scan the first and last fully, and
    // each middle opening only up to the next opening.
    const first = indices[0]!;
    const last = indices.at(-1)!;
    attributesByIndex[first] = parseAttributes(
      content,
      raw[first]!.attrStart,
      headerEnd,
    );
    attributesByIndex[last] = parseAttributes(
      content,
      raw[last]!.attrStart,
      headerEnd,
    );
    for (let pos = 1; pos < indices.length - 1; pos += 1) {
      const idx = indices[pos]!;
      const nextStart = raw[indices[pos + 1]!]!.start;
      attributesByIndex[idx] = parseAttributes(
        content,
        raw[idx]!.attrStart,
        Math.min(headerEnd, nextStart),
      );
    }
  }

  return raw.map((entry, index) => {
    const tagEnd = tagEnds[index]!;
    return {
      start: entry.start,
      attrStart: entry.attrStart,
      tagEnd,
      isSelfClosing: tagEnd > entry.attrStart && content[tagEnd - 1] === "/",
      attributes: attributesByIndex[index]!,
    };
  });
}

/**
 * Finds the unquoted closing `>` for each starting position in O(N) total time.
 * Uses 3-state memoization (outside quotes, double quote, single quote) from
 * right to left so each `(position, state)` is stepped through at most once.
 */
function findTagEnds(content: string, starts: readonly number[]): number[] {
  const count = starts.length;
  const memo: [Int32Array, Int32Array, Int32Array] = [
    new Int32Array(count).fill(-2),
    new Int32Array(count).fill(-2),
    new Int32Array(count).fill(-2),
  ];
  const results = new Array<number>(count).fill(-1);

  for (let index = count - 1; index >= 0; index -= 1) {
    let pos = starts[index]!;
    let state: 0 | 1 | 2 = 0;
    let next = index + 1;
    let found = -1;
    const trail: [number, 0 | 1 | 2][] = [];

    while (pos < content.length) {
      while (next < count && starts[next]! < pos) next += 1;
      if (next < count && pos === starts[next]!) {
        const cached = memo[state][next]!;
        if (cached !== -2) {
          found = cached;
          break;
        }
        trail.push([next, state]);
      }
      const ch = content[pos]!;
      if (state === 0) {
        if (ch === ">") {
          found = pos;
          break;
        }
        if (ch === '"') state = 1;
        else if (ch === "'") state = 2;
      } else if (state === 1) {
        if (ch === '"') state = 0;
      } else if (ch === "'") {
        state = 0;
      }
      pos += 1;
    }

    memo[0][index] = found;
    results[index] = found;
    for (const [visited, visitedState] of trail) {
      memo[visitedState][visited] = found;
    }
  }
  return results;
}

function parseAttributes(
  content: string,
  from: number,
  to: number,
): TagAttribute[] {
  const attributes: TagAttribute[] = [];
  let pos = from;
  while (pos < to) {
    while (pos < to && /\s/.test(content[pos]!)) pos += 1;
    if (pos >= to) break;
    const nameStart = pos;
    while (pos < to && !/[\s=/>"'`]/.test(content[pos]!)) pos += 1;
    if (pos === nameStart) {
      pos += 1;
      continue;
    }
    const name = content.slice(nameStart, pos).toLowerCase();
    while (pos < to && /\s/.test(content[pos]!)) pos += 1;
    if (pos < to && content[pos] === "=") {
      pos += 1;
      while (pos < to && /\s/.test(content[pos]!)) pos += 1;
      const quote = content[pos];
      if (quote === '"' || quote === "'") {
        const valueStart = pos + 1;
        const close = content.indexOf(quote, valueStart);
        const valueEnd = close === -1 || close > to ? to : close;
        attributes.push({
          name,
          value: content.slice(valueStart, valueEnd),
          start: valueStart,
          end: valueEnd,
        });
        pos = valueEnd + 1;
      } else {
        const valueStart = pos;
        while (pos < to && !/[\s"'`]/.test(content[pos]!)) pos += 1;
        attributes.push({
          name,
          value: content.slice(valueStart, pos),
          start: valueStart,
          end: pos,
        });
      }
    } else {
      attributes.push({ name, value: "", start: pos, end: pos });
    }
  }
  return attributes;
}

/**
 * Pairs openings with closing tags in O(N) total span length.
 * When at most 4 openings share one closing tag, each is read up to that close.
 * When more share one close (hostile input), reads the first, the last, and the
 * adjacent non-overlapping slices between them.
 */
function collectBlockSpans(
  content: string,
  openings: readonly TagOpening[],
  closings: readonly number[],
  displayName: string,
  tagLabel: string,
  addProblem: (text: string) => void,
  onSpan: (opening: TagOpening, start: number, end: number) => void,
): void {
  const closed = openings.filter(
    (opening) => !opening.isSelfClosing && opening.tagEnd !== -1,
  );
  if (closed.length === 0) return;

  let closeIndex = 0;
  let openingIndex = 0;
  while (openingIndex < closed.length) {
    const firstBody = closed[openingIndex]!.tagEnd + 1;
    while (closeIndex < closings.length && closings[closeIndex]! < firstBody) {
      closeIndex += 1;
    }
    if (closeIndex >= closings.length) {
      addProblem(unclosedBlockReason(displayName, tagLabel));
      break;
    }
    const closePos = closings[closeIndex]!;
    const group: TagOpening[] = [];
    while (
      openingIndex < closed.length &&
      closed[openingIndex]!.tagEnd + 1 <= closePos
    ) {
      group.push(closed[openingIndex]!);
      openingIndex += 1;
    }
    if (group.length <= 4) {
      for (const opening of group) {
        onSpan(opening, opening.tagEnd + 1, closePos);
      }
    } else {
      const first = group[0]!;
      const last = group.at(-1)!;
      onSpan(first, first.tagEnd + 1, closePos);
      onSpan(last, last.tagEnd + 1, closePos);
      for (let pos = 0; pos < group.length - 1; pos += 1) {
        const current = group[pos]!;
        const next = group[pos + 1]!;
        const start = current.tagEnd + 1;
        const end = Math.min(closePos, next.start);
        if (start < end) onSpan(current, start, end);
      }
    }
  }
}

function resolveScriptLang(
  opening: TagOpening,
  kind: ComponentKind,
  displayName: string,
  addProblem: (text: string) => void,
): string | null {
  const langs = opening.attributes.filter((attr) => attr.name === "lang");
  if (langs.length === 0) return kind === "astro" ? "block.ts" : "block.js";
  let fileName: string | null = kind === "astro" ? "block.ts" : "block.js";
  for (const attr of langs) {
    const value = attr.value.trim().toLowerCase();
    switch (value) {
      case "":
        break;
      case "ts":
      case "typescript":
      case "mts":
      case "cts":
        fileName = "block.ts";
        break;
      case "tsx":
        fileName = "block.tsx";
        break;
      case "jsx":
        fileName = "block.jsx";
        break;
      case "js":
      case "javascript":
      case "mjs":
      case "cjs":
        fileName = "block.js";
        break;
      default:
        addProblem(
          `${displayName} has a <script> block with the language "${attr.value}", and Design-Kit cannot read it. Write the script in JavaScript or TypeScript`,
        );
        return null;
    }
  }
  return fileName;
}

function resolveStyleLang(
  opening: TagOpening,
  displayName: string,
  addProblem: (text: string) => void,
): StyleSyntax | null {
  const langs = opening.attributes.filter((attr) => attr.name === "lang");
  if (langs.length === 0) return "css";
  let syntax: StyleSyntax = "css";
  for (const attr of langs) {
    const value = attr.value.trim().toLowerCase();
    switch (value) {
      case "":
      case "css":
      case "postcss":
        syntax = "css";
        break;
      case "scss":
        syntax = "scss";
        break;
      case "sass":
        syntax = "sass";
        break;
      case "less":
        syntax = "less";
        break;
      default:
        addProblem(
          `${displayName} has a <style> block with the language "${attr.value}", and Design-Kit cannot read it. Write the style in CSS, PostCSS, Sass, SCSS or Less`,
        );
        return null;
    }
  }
  return syntax;
}

function styleSpecLoader(
  syntax: StyleSyntax | null,
): Pick<ModuleSpecifier, "loader" | "rule"> | undefined {
  if (syntax === null) return undefined;
  if (syntax === "css") return { loader: "css" };
  if (syntax === "less") return { loader: "less", rule: "import" };
  return { loader: "sass", rule: "use" };
}

function readBlockSrc(
  opening: TagOpening,
  extra: Pick<ModuleSpecifier, "loader" | "rule"> | undefined,
): ModuleSpecifier[] {
  const found: ModuleSpecifier[] = [];
  for (const attr of opening.attributes) {
    if (attr.name !== "src") continue;
    const value = attr.value.trim();
    if (value === "" || URL_SCHEME.test(value)) continue;
    const lead = attr.value.length - attr.value.trimStart().length;
    found.push({
      text: value,
      start: attr.start + lead,
      end: attr.start + lead + value.length,
      ...extra,
    });
  }
  return found;
}

/**
 * Walks top-level blocks in a Vue file to find `src` attributes on custom
 * blocks such as `<i18n src="./en.json">`. Standard `<script>`, `<style>` and
 * `<template>` blocks are skipped here because the blind scans cover them.
 */
function findVueCustomBlockRefs(content: string): ModuleSpecifier[] {
  const refs: ModuleSpecifier[] = [];
  let pos = 0;
  while (pos < content.length) {
    while (pos < content.length && /\s/.test(content[pos]!)) pos += 1;
    if (pos >= content.length) break;
    if (content.startsWith("<!--", pos)) {
      const end = content.indexOf("-->", pos + 4);
      if (end === -1) break;
      pos = end + 3;
      continue;
    }
    if (content[pos] !== "<") {
      const next = content.indexOf("<", pos + 1);
      if (next === -1) break;
      pos = next;
      continue;
    }
    const nameMatch = /^<([a-zA-Z][\w:-]*)(?=[\s/>]|$)/.exec(
      content.slice(pos, pos + 64),
    );
    if (!nameMatch) {
      pos += 1;
      continue;
    }
    const tagName = nameMatch[1]!.toLowerCase();
    const attrStart = pos + nameMatch[0].length;
    const [tagEnd = -1] = findTagEnds(content, [attrStart]);
    if (tagEnd === -1) break;
    const isSelfClosing = tagEnd > attrStart && content[tagEnd - 1] === "/";
    const headerEnd = isSelfClosing ? tagEnd - 1 : tagEnd;
    if (tagName !== "script" && tagName !== "style" && tagName !== "template") {
      const attributes = parseAttributes(content, attrStart, headerEnd);
      for (const ref of readBlockSrc(
        { start: pos, attrStart, tagEnd, isSelfClosing, attributes },
        undefined,
      )) {
        refs.push(ref);
      }
    }
    pos = tagEnd + 1;
    if (isSelfClosing) continue;
    if (tagName === "template") {
      pos = skipNestedTemplate(content, pos);
    } else {
      const closePattern = new RegExp(
        `</${escapeRegExp(tagName)}(?:\\s*>|\\s[^>]*>)`,
        "gi",
      );
      closePattern.lastIndex = pos;
      const close = closePattern.exec(content);
      if (!close) break;
      pos = close.index + close[0].length;
    }
  }
  return refs;
}

function skipNestedTemplate(content: string, from: number): number {
  const pattern = /<\/?template(?=[\s/>])/gi;
  pattern.lastIndex = from;
  let depth = 1;
  for (
    let match = pattern.exec(content);
    match !== null;
    match = pattern.exec(content)
  ) {
    const isClose = match[0].startsWith("</");
    const [tagEnd = -1] = findTagEnds(content, [match.index + match[0].length]);
    if (tagEnd === -1) return content.length;
    const isSelfClosing =
      !isClose && tagEnd > match.index && content[tagEnd - 1] === "/";
    if (isClose) depth -= 1;
    else if (!isSelfClosing) depth += 1;
    if (depth === 0) return tagEnd + 1;
    pattern.lastIndex = tagEnd + 1;
  }
  return content.length;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Finds literal `import("./x")` calls in markup expressions. */
function findDynamicImports(content: string): ModuleSpecifier[] {
  if (!content.includes("import")) return [];
  DYNAMIC_IMPORT.lastIndex = 0;
  const found: ModuleSpecifier[] = [];
  for (
    let match = DYNAMIC_IMPORT.exec(content);
    match !== null;
    match = DYNAMIC_IMPORT.exec(content)
  ) {
    let pos = skipJsTrivia(content, match.index + match[0].length);
    const quote = content[pos];
    if (quote !== '"' && quote !== "'" && quote !== "`") continue;
    const start = pos + 1;
    pos = start;
    let valid = false;
    while (pos < content.length) {
      const ch = content[pos]!;
      if (ch === quote) {
        valid = true;
        break;
      }
      if (ch === "\r" || ch === "\n" || ch === "\\") break;
      if (quote === "`" && ch === "$" && content[pos + 1] === "{") break;
      pos += 1;
    }
    if (!valid || pos === start) continue;
    const end = pos;
    const after = skipJsTrivia(content, end + 1);
    const next = content[after];
    if (next !== ")" && next !== ",") continue;
    found.push({ text: content.slice(start, end), start, end });
  }
  return found;
}

function skipJsTrivia(content: string, from: number): number {
  let pos = from;
  while (pos < content.length) {
    const ch = content[pos]!;
    if (/\s/.test(ch)) {
      pos += 1;
    } else if (content.startsWith("/*", pos)) {
      const end = content.indexOf("*/", pos + 2);
      if (end === -1) return content.length;
      pos = end + 2;
    } else if (content.startsWith("//", pos)) {
      const end = content.indexOf("\n", pos + 2);
      if (end === -1) return content.length;
      pos = end + 1;
    } else {
      break;
    }
  }
  return pos;
}

/**
 * Finds relative and aliased asset paths in HTML attributes (`src`, `href`,
 * `xlink:href`, `poster`, `srcset`) as optional guesses. Root-relative public
 * paths (`/images/logo.png`) are left to `public-files.ts`.
 */
function findMarkupAssets(content: string): ModuleSpecifier[] {
  MARKUP_ATTR.lastIndex = 0;
  const found: ModuleSpecifier[] = [];
  for (
    let match = MARKUP_ATTR.exec(content);
    match !== null;
    match = MARKUP_ATTR.exec(content)
  ) {
    const [whole, rawName = "", double, single, plain] = match;
    const name = rawName.toLowerCase();
    const rawValue = double ?? single ?? plain ?? "";
    const isQuoted = double !== undefined || single !== undefined;
    const valueOffset =
      match.index + whole.length - rawValue.length - (isQuoted ? 1 : 0);
    if (name === "srcset") {
      for (const entry of splitSrcset(rawValue, valueOffset)) {
        if (isAssetGuess(entry.text)) {
          found.push({ ...entry, rule: "guess", isOptional: true });
        }
      }
      continue;
    }
    const lead = rawValue.length - rawValue.trimStart().length;
    const trimmed = rawValue.trim();
    if (!isAssetGuess(trimmed)) continue;
    found.push({
      text: trimmed,
      start: valueOffset + lead,
      end: valueOffset + lead + trimmed.length,
      rule: "guess",
      isOptional: true,
    });
  }
  return found;
}

function splitSrcset(
  value: string,
  offset: number,
): { text: string; start: number; end: number }[] {
  const entries: { text: string; start: number; end: number }[] = [];
  let pos = 0;
  while (pos < value.length) {
    while (pos < value.length && /[\s,]/.test(value[pos]!)) pos += 1;
    if (pos >= value.length) break;
    const start = pos;
    while (pos < value.length && !/[\s,]/.test(value[pos]!)) pos += 1;
    const end = pos;
    entries.push({
      text: value.slice(start, end),
      start: offset + start,
      end: offset + end,
    });
    const comma = value.indexOf(",", pos);
    if (comma === -1) break;
    pos = comma + 1;
  }
  return entries;
}

function isAssetGuess(value: string): boolean {
  if (value === "" || /[\s{}]/.test(value)) return false;
  if (URL_SCHEME.test(value)) return false;
  if (value.startsWith("/")) return false;
  if (value.startsWith("#") && !value.includes("/")) return false;
  return true;
}

/**
 * Sorts specifiers by position and deduplicates identical ranges. A real import
 * wins over a markup guess at the same range, and a runtime import wins over a
 * type-only one when overlapping hidden-text parses find the same specifier.
 */
function mergeSpecifiers(
  specifiers: readonly ModuleSpecifier[],
): ModuleSpecifier[] {
  const sorted = [...specifiers].sort(
    (a, b) =>
      a.start - b.start ||
      a.end - b.end ||
      (a.text < b.text ? -1 : a.text > b.text ? 1 : 0),
  );
  const byRange = new Map<string, ModuleSpecifier[]>();
  for (const specifier of sorted) {
    const key = `${specifier.start}:${specifier.end}:${specifier.text}`;
    const group = byRange.get(key);
    if (group) group.push(specifier);
    else byRange.set(key, [specifier]);
  }

  const merged: ModuleSpecifier[] = [];
  for (const group of byRange.values()) {
    const hasReal = group.some((entry) => entry.rule !== "guess");
    const kept = hasReal
      ? group.filter((entry) => entry.rule !== "guess")
      : group;
    const byLoader = new Map<string, ModuleSpecifier>();
    for (const entry of kept) {
      const key = entry.loader ?? "script";
      const existing = byLoader.get(key);
      if (!existing) {
        byLoader.set(key, entry);
      } else {
        byLoader.set(key, preferSpecifier(existing, entry));
      }
    }
    for (const entry of byLoader.values()) merged.push(entry);
  }
  return merged;
}

function preferSpecifier(
  a: ModuleSpecifier,
  b: ModuleSpecifier,
): ModuleSpecifier {
  const isType = a.isType && b.isType ? true : undefined;
  const isOptional = a.isOptional && b.isOptional ? true : undefined;
  const isUnclear = a.isUnclear || b.isUnclear ? true : undefined;
  const names =
    a.names === undefined || b.names === undefined
      ? undefined
      : [...new Set([...a.names, ...b.names])];
  const inlineTypes =
    isType !== undefined
      ? undefined
      : a.inlineTypes !== undefined && b.inlineTypes !== undefined
        ? a.inlineTypes
        : undefined;
  const rule = a.rule ?? b.rule;
  const loader = a.loader ?? b.loader;
  const isSearched = a.isSearched || b.isSearched ? true : undefined;
  const isUrl = a.isUrl && b.isUrl ? true : undefined;
  return {
    text: a.text,
    start: a.start,
    end: a.end,
    ...(names && { names }),
    ...(isSearched && { isSearched }),
    ...(isUrl && { isUrl }),
    ...(isType && { isType }),
    ...(inlineTypes && { inlineTypes }),
    ...(rule && { rule }),
    ...(isUnclear && { isUnclear }),
    ...(isOptional && { isOptional }),
    ...(loader && { loader }),
  };
}
