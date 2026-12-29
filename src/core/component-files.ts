/**
 * Finds scripts, styles and markup asset paths in `.vue`, `.svelte` and
 * `.astro` files without a framework compiler. Positions count from the start
 * of the file. When a language, HTML reference or block boundary is unclear, it
 * reports a problem so the item becomes unknown instead of missing a file.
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
  tagEnd: number;
  isSelfClosing: boolean;
  attributes: TagAttribute[];
}

interface ScanContext {
  displayName: string;
  addProblem: (text: string) => void;
  /** Adds `chars` to the scanned count and returns false once the limit is passed. */
  take: (chars: number) => boolean;
  exceeded: () => boolean;
  problems: () => ComponentProblem[];
}

/**
 * Character budget for scanning one file. Normal files stay far below this,
 * while hostile files with thousands of repeated tags stop with a problem
 * instead of taking quadratic time.
 */
const MAX_SCAN_CHARS = 20_000_000;
const BUDGET_CHUNK = 4096;
const DYNAMIC_PARSE_WEIGHT = 500;

const BLOCK_TAGS: Record<
  "script" | "style",
  { open: RegExp; close: RegExp; label: string }
> = {
  script: {
    open: /<script(?=[\s/>]|$)/gi,
    close: /<\/script(?=[\s>])/gi,
    label: "<script>",
  },
  style: {
    open: /<style(?=[\s/>]|$)/gi,
    close: /<\/style(?=[\s>])/gi,
    label: "<style>",
  },
};
const TEMPLATE_OPEN = /<template(?=[\s/>]|$)/gi;
const URL_SCHEME = /^(\/\/|[a-z][a-z\d+.-]*:)/i;
const MAY_IMPORT =
  /\b(?:import|export|require|URL|(?:do|un)?[Mm]ock|importActual|importMock|requireActual|requireMock)\b/;
const MARKUP_ATTR_START =
  /(?<![\w:-])(src|href|xlink:href|poster|srcset)\s*=\s*/gi;
const DYNAMIC_IMPORT = /(?<![\w$.])import\s*\(/g;
const JS_TRIVIA = /\s+|\/\*[\s\S]*?\*\/|\/\/[^\n]*/y;
const HTML_QUOTE = /^(&quot;|&apos;|&#0*(?:34|39);?|&#x0*(?:22|27);?)/i;

/** The names that HTML has for characters of a path or an address. */
const HTML_REFERENCES = new Map([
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

const SCRIPT_LANGS = new Map<string, string>([
  ...["ts", "typescript", "mts", "cts"].map((k): [string, string] => [
    k,
    "block.ts",
  ]),
  ["tsx", "block.tsx"],
  ["jsx", "block.jsx"],
  ...["js", "javascript", "mjs", "cjs"].map((k): [string, string] => [
    k,
    "block.js",
  ]),
]);

const DATA_SCRIPT_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "importmap",
  "speculationrules",
  "text/plain",
  "text/html",
]);

const STYLE_SYNTAXES = new Map<string, StyleSyntax>([
  ["", "css"],
  ["css", "css"],
  ["postcss", "css"],
  ["scss", "scss"],
  ["sass", "sass"],
  ["less", "less"],
]);

/**
 * Decodes HTML numeric references (`&#46;`, `&#x2e;`) and path-safe named
 * references (`&period;`, `&sol;`). Unknown or out-of-range references stay in
 * `text` and are returned in `unknown`.
 */
export function decodeHtmlReferences(text: string): {
  text: string;
  unknown: string[];
} {
  const unknown: string[] = [];
  const decoded = text.replace(
    /&(?:#x([\da-f]+);?|#(\d+);?|([a-z][a-z\d]*);)/gi,
    (all: string, hex?: string, decimal?: string, name?: string) => {
      if (name !== undefined) {
        const known = HTML_REFERENCES.get(name);
        if (known !== undefined) return known;
        unknown.push(all);
        return all;
      }
      const code = hex ? Number.parseInt(hex, 16) : Number(decimal);
      if (code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
      unknown.push(all);
      return all;
    },
  );
  return { text: decoded, unknown };
}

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
  const ctx = createContext(displayName);
  return {
    ...scanComponentParts(content, kind, ctx),
    problems: ctx.problems(),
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
  const ctx = createContext(displayName);
  const parts = scanComponentParts(content, kind, ctx);
  const found: ModuleSpecifier[] = [...parts.blockRefs];

  for (const script of parts.scripts) {
    if (!MAY_IMPORT.test(script.text)) continue;
    for (const s of moduleSpecifiers(script.text, script.fileName)) {
      found.push({
        ...s,
        start: script.start + s.start,
        end: script.start + s.end,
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
    const list =
      style.syntax === "css"
        ? cssSpecifiers(style.text)
        : sheetImports(style.text, style.syntax);
    for (const s of list) {
      found.push({
        ...s,
        loader,
        start: style.start + s.start,
        end: style.start + s.end,
      });
    }
  }
  if (!ctx.exceeded()) found.push(...findDynamicImports(content, kind, ctx));
  if (!ctx.exceeded()) found.push(...findMarkupAssets(content, ctx));

  return { imports: mergeSpecifiers(found), problems: ctx.problems() };
}

function createContext(displayName: string): ScanContext {
  const seen = new Set<string>();
  let used = 0;
  let stopped = false;
  const addProblem = (text: string) => void seen.add(text);
  return {
    displayName,
    addProblem,
    take(chars) {
      if (stopped) return false;
      used += chars;
      if (used > MAX_SCAN_CHARS) {
        stopped = true;
        addProblem(
          `${displayName} has too many repeated or nested tags for Design-Kit to scan safely. Simplify the file or split it into smaller components`,
        );
        return false;
      }
      return true;
    },
    exceeded: () => stopped,
    problems: () => [...seen].map((text) => ({ text, isHidden: true })),
  };
}

function scanComponentParts(
  content: string,
  kind: ComponentKind,
  ctx: ScanContext,
): Omit<ComponentParts, "problems"> {
  const scripts: ScriptPart[] = [];
  const styles: StylePart[] = [];
  const blockRefs: ModuleSpecifier[] = [];
  const allowBraces = kind !== "vue";

  if (kind === "astro") {
    const frontmatter = findAstroFrontmatter(content, ctx);
    if (frontmatter) scripts.push(frontmatter);
  }

  scanTagBlocks(content, "script", allowBraces, ctx, (attrs) => {
    const fileName = resolveScriptLang(attrs, kind, ctx);
    blockRefs.push(...readBlockSrc(attrs, undefined, ctx));
    return (start, end) => {
      if (fileName !== null) {
        scripts.push({ fileName, text: content.slice(start, end), start, end });
      }
    };
  });

  scanTagBlocks(content, "style", allowBraces, ctx, (attrs) => {
    const syntax = resolveStyleLang(attrs, ctx);
    blockRefs.push(...readBlockSrc(attrs, styleSpecLoader(syntax), ctx));
    return (start, end) => {
      if (syntax !== null) {
        styles.push({ syntax, text: content.slice(start, end), start, end });
      }
    };
  });

  if (!ctx.exceeded()) {
    for (const { attributes } of findTagOpenings(
      content,
      TEMPLATE_OPEN,
      allowBraces,
      ctx,
    )) {
      for (const attr of attributes) {
        if (attr.name !== "lang") continue;
        const lang = attr.value.trim().toLowerCase();
        if (lang !== "" && lang !== "html") {
          ctx.addProblem(
            `${ctx.displayName} has a <template> block with the language "${attr.value}", and Design-Kit cannot read it. Write the template in HTML`,
          );
        }
      }
      blockRefs.push(...readBlockSrc(attributes, undefined, ctx));
    }
  }
  if (kind === "vue" && !ctx.exceeded()) {
    blockRefs.push(...findVueCustomBlockRefs(content, ctx));
  }
  return { scripts, styles, blockRefs };
}

function scanTagBlocks(
  content: string,
  tag: keyof typeof BLOCK_TAGS,
  allowBraces: boolean,
  ctx: ScanContext,
  onOpening: (
    attrs: readonly TagAttribute[],
  ) => (start: number, end: number) => void,
): void {
  if (ctx.exceeded()) return;
  const { open, close, label } = BLOCK_TAGS[tag];
  const openings = findTagOpenings(content, open, allowBraces, ctx);
  if (ctx.exceeded() || openings.length === 0) return;
  const closings = [...content.matchAll(close)].map((m) => m.index);
  for (const opening of openings) {
    if (ctx.exceeded()) break;
    const onBody = onOpening(opening.attributes);
    if (opening.isSelfClosing) continue;
    const start = opening.tagEnd + 1;
    const closePos =
      opening.tagEnd === -1 ? -1 : findNextClose(closings, start);
    if (closePos === -1) {
      ctx.addProblem(
        `${ctx.displayName} has an unclosed ${label} block, and Design-Kit cannot tell where it ends. Close the ${label} block`,
      );
      continue;
    }
    if (!ctx.take(closePos - start)) break;
    onBody(start, closePos);
  }
}

const unknownReferenceReason = (displayName: string, reference: string) =>
  `${displayName} uses the unknown HTML character reference "${reference}" in a path, and Design-Kit cannot resolve it. Replace it with the plain character`;

/**
 * Reads Astro frontmatter from the opening `---` to the last `---` in the file.
 * Astro accepts a BOM, whitespace, blank lines and plain text without `<` or `{`
 * before the fence; skipping HTML comments covers comments placed before it too.
 */
function findAstroFrontmatter(
  content: string,
  ctx: ScanContext,
): ScriptPart | null {
  let pos = content.startsWith("\uFEFF") ? 1 : 0;
  let openPos = -1;
  while (pos < content.length) {
    if (content.startsWith("---", pos)) {
      openPos = pos;
      break;
    }
    if (content.startsWith("<!--", pos)) {
      const end = content.indexOf("-->", pos + 4);
      if (end === -1) return null;
      pos = end + 3;
      continue;
    }
    if (content[pos] === "<" || content[pos] === "{") return null;
    pos += 1;
  }
  if (openPos === -1) return null;
  const start = openPos + 3;
  const lastFence = content.lastIndexOf("---");
  if (lastFence < start) {
    ctx.addProblem(
      `${ctx.displayName} has Astro frontmatter without a closing "---" line. Add a closing "---" line after the frontmatter`,
    );
    return null;
  }
  if (!ctx.take(lastFence - start)) return null;
  return {
    fileName: "frontmatter.ts",
    text: content.slice(start, lastFence),
    start,
    end: lastFence,
  };
}

function findNextClose(closings: readonly number[], from: number): number {
  let low = 0;
  let high = closings.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (closings[mid]! < from) low = mid + 1;
    else high = mid;
  }
  return low < closings.length ? closings[low]! : -1;
}

function findTagOpenings(
  content: string,
  pattern: RegExp,
  allowBraces: boolean,
  ctx: ScanContext,
): TagOpening[] {
  const openings: TagOpening[] = [];
  for (const m of content.matchAll(pattern)) {
    if (ctx.exceeded()) break;
    const attrStart = m.index + m[0].length;
    const tagEnd = findTagEnd(content, attrStart, allowBraces, ctx);
    if (ctx.exceeded()) break;
    const isSelfClosing = tagEnd > attrStart && content[tagEnd - 1] === "/";
    const headerEnd = isSelfClosing ? tagEnd - 1 : tagEnd;
    let attributes: TagAttribute[] = [];
    if (tagEnd !== -1) {
      if (!ctx.take(headerEnd - attrStart)) break;
      attributes = parseAttributes(content, attrStart, headerEnd, allowBraces);
    }
    openings.push({ tagEnd, isSelfClosing, attributes });
  }
  return openings;
}

function findTagEnd(
  content: string,
  from: number,
  allowBraces: boolean,
  ctx: ScanContext,
): number {
  let pos = from;
  let quote: '"' | "'" | null = null;
  let afterEquals = false;
  let scanned = 0;
  while (pos < content.length) {
    const ch = content[pos]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === ">") {
      ctx.take(scanned + 1);
      return pos;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      afterEquals = false;
    } else if (allowBraces && afterEquals && ch === "{") {
      const next = skipBraced(content, pos, content.length);
      scanned += next - pos;
      pos = next;
      afterEquals = false;
      if (scanned >= BUDGET_CHUNK && !ctx.take(scanned)) return -1;
      if (scanned >= BUDGET_CHUNK) scanned = 0;
      continue;
    } else if (ch === "=") {
      afterEquals = true;
    } else if (!/\s/.test(ch)) {
      afterEquals = false;
    }
    pos += 1;
    scanned += 1;
    if (scanned >= BUDGET_CHUNK) {
      if (!ctx.take(scanned)) return -1;
      scanned = 0;
    }
  }
  ctx.take(scanned);
  return -1;
}

function skipBraced(content: string, from: number, to: number): number {
  let pos = from + 1;
  let depth = 1;
  while (pos < to && depth > 0) {
    const ch = content[pos]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      pos = Math.min(to, skipJsString(content, pos));
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    pos += 1;
  }
  return pos;
}

function skipJsString(content: string, from: number): number {
  const quote = content[from]!;
  let pos = from + 1;
  while (pos < content.length) {
    const ch = content[pos]!;
    if (ch === "\\") {
      pos += content[pos + 1] === "\r" && content[pos + 2] === "\n" ? 3 : 2;
      continue;
    }
    if (ch === quote) return pos + 1;
    if ((ch === "\r" || ch === "\n") && quote !== "`") return pos;
    pos += 1;
  }
  return pos;
}

function parseAttributes(
  content: string,
  from: number,
  to: number,
  allowBraces: boolean,
): TagAttribute[] {
  const attributes: TagAttribute[] = [];
  let pos = from;
  while (pos < to) {
    while (pos < to && /\s/.test(content[pos]!)) pos += 1;
    if (pos >= to) break;
    const nameStart = pos;
    while (pos < to && !/[\s=/>"'`{}]/.test(content[pos]!)) pos += 1;
    if (pos === nameStart) {
      pos += 1;
      continue;
    }
    const name = content.slice(nameStart, pos).toLowerCase();
    while (pos < to && /\s/.test(content[pos]!)) pos += 1;
    if (pos >= to || content[pos] !== "=") {
      attributes.push({ name, value: "", start: pos, end: pos });
      continue;
    }
    pos += 1;
    while (pos < to && /\s/.test(content[pos]!)) pos += 1;
    const ch = content[pos];
    if (ch === '"' || ch === "'") {
      const start = pos + 1;
      const close = content.indexOf(ch, start);
      const end = close === -1 || close > to ? to : close;
      attributes.push({ name, value: content.slice(start, end), start, end });
      pos = end + 1;
    } else if (allowBraces && ch === "{") {
      const end = skipBraced(content, pos, to);
      attributes.push({
        name,
        value: content.slice(pos, end),
        start: pos,
        end,
      });
      pos = end;
    } else {
      const start = pos;
      while (pos < to && !/[\s"'`]/.test(content[pos]!)) pos += 1;
      attributes.push({
        name,
        value: content.slice(start, pos),
        start,
        end: pos,
      });
    }
  }
  return attributes;
}

function resolveScriptLang(
  attributes: readonly TagAttribute[],
  kind: ComponentKind,
  ctx: ScanContext,
): string | null {
  const defaultFile = kind === "astro" ? "block.ts" : "block.js";
  let langFile: string | null = null;
  let typeFile: string | null = null;
  let isDataBlock = false;
  for (const attr of attributes) {
    const normalized = attr.value.trim().toLowerCase();
    if (attr.name === "lang") {
      const mapped =
        normalized === "" ? defaultFile : SCRIPT_LANGS.get(normalized);
      if (mapped === undefined) {
        ctx.addProblem(
          `${ctx.displayName} has a <script> block with the language "${attr.value}", and Design-Kit cannot read it. Write the script in JavaScript or TypeScript`,
        );
        return null;
      }
      langFile = mapped;
    } else if (attr.name === "type") {
      if (normalized === "" || normalized === "module") continue;
      if (DATA_SCRIPT_TYPES.has(normalized)) {
        isDataBlock = true;
        continue;
      }
      const bare = normalized.replace(/^(?:text|application)\//, "");
      const mapped =
        bare === "ecmascript" ? "block.js" : SCRIPT_LANGS.get(bare);
      if (mapped === undefined) {
        ctx.addProblem(
          `${ctx.displayName} has a <script> block with the type "${attr.value}", and Design-Kit cannot read it. Write the script in JavaScript or TypeScript`,
        );
        return null;
      }
      typeFile = mapped === "block.js" ? defaultFile : mapped;
    }
  }
  return langFile ?? (isDataBlock ? null : (typeFile ?? defaultFile));
}

function resolveStyleLang(
  attributes: readonly TagAttribute[],
  ctx: ScanContext,
): StyleSyntax | null {
  let langSyntax: StyleSyntax | null = null;
  let typeSyntax: StyleSyntax | null = null;
  for (const attr of attributes) {
    if (attr.name !== "lang" && attr.name !== "type") continue;
    const key = attr.value
      .trim()
      .toLowerCase()
      .replace(/^text\//, "");
    const syntax = STYLE_SYNTAXES.get(key);
    if (syntax === undefined) {
      ctx.addProblem(
        `${ctx.displayName} has a <style> block with the language "${attr.value}", and Design-Kit cannot read it. Write the style in CSS, PostCSS, Sass, SCSS or Less`,
      );
      return null;
    }
    if (attr.name === "lang") langSyntax = syntax;
    else typeSyntax = syntax;
  }
  return langSyntax ?? typeSyntax ?? "css";
}

function styleSpecLoader(
  syntax: StyleSyntax | null,
): Pick<ModuleSpecifier, "loader" | "rule"> | undefined {
  if (syntax === null) return undefined;
  if (syntax === "css") return { loader: "css" };
  return syntax === "less"
    ? { loader: "less", rule: "import" }
    : { loader: "sass", rule: "use" };
}

function readBlockSrc(
  attributes: readonly TagAttribute[],
  extra: Pick<ModuleSpecifier, "loader" | "rule"> | undefined,
  ctx: ScanContext,
): ModuleSpecifier[] {
  const found: ModuleSpecifier[] = [];
  for (const attr of attributes) {
    if (attr.name !== "src") continue;
    const rawTrimmed = attr.value.trim();
    if (rawTrimmed === "") continue;
    const decoded = decodeHtmlReferences(rawTrimmed);
    const value = decoded.text.trim();
    if (value === "" || URL_SCHEME.test(value)) continue;
    if (decoded.unknown.length > 0) {
      ctx.addProblem(
        unknownReferenceReason(ctx.displayName, decoded.unknown[0]!),
      );
      continue;
    }
    const lead = attr.value.length - attr.value.trimStart().length;
    found.push({
      text: value,
      start: attr.start + lead,
      end: attr.start + lead + rawTrimmed.length,
      ...extra,
    });
  }
  return found;
}

/** Walks top-level blocks in a Vue file to find `src` on custom blocks such as `<i18n>`. */
function findVueCustomBlockRefs(
  content: string,
  ctx: ScanContext,
): ModuleSpecifier[] {
  const refs: ModuleSpecifier[] = [];
  let pos = 0;
  while (pos < content.length && !ctx.exceeded()) {
    while (pos < content.length && /\s/.test(content[pos]!)) pos += 1;
    if (pos >= content.length) break;
    if (content.startsWith("<!--", pos)) {
      const end = content.indexOf("-->", pos + 4);
      if (end === -1) break;
      pos = end + 3;
      continue;
    }
    if (content[pos] !== "<") {
      pos = content.indexOf("<", pos + 1);
      if (pos === -1) break;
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
    const tagEnd = findTagEnd(content, attrStart, false, ctx);
    if (tagEnd === -1 || ctx.exceeded()) break;
    const isSelfClosing = tagEnd > attrStart && content[tagEnd - 1] === "/";
    const headerEnd = isSelfClosing ? tagEnd - 1 : tagEnd;
    if (tagName !== "script" && tagName !== "style" && tagName !== "template") {
      if (!ctx.take(headerEnd - attrStart)) break;
      refs.push(
        ...readBlockSrc(
          parseAttributes(content, attrStart, headerEnd, false),
          undefined,
          ctx,
        ),
      );
    }
    pos = tagEnd + 1;
    if (isSelfClosing) continue;
    if (tagName === "template") {
      pos = skipNestedTemplate(content, pos, ctx);
    } else {
      const closePattern = new RegExp(
        `</${tagName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s*>|\\s[^>]*>)`,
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

function skipNestedTemplate(
  content: string,
  from: number,
  ctx: ScanContext,
): number {
  const pattern = /<\/?template(?=[\s/>])/gi;
  pattern.lastIndex = from;
  let depth = 1;
  for (let m = pattern.exec(content); m !== null; m = pattern.exec(content)) {
    if (ctx.exceeded()) return content.length;
    const isClose = m[0].startsWith("</");
    const tagEnd = findTagEnd(content, m.index + m[0].length, false, ctx);
    if (tagEnd === -1 || ctx.exceeded()) return content.length;
    const isSelfClosing =
      !isClose && tagEnd > m.index && content[tagEnd - 1] === "/";
    depth += isClose ? -1 : isSelfClosing ? 0 : 1;
    if (depth === 0) return tagEnd + 1;
    pattern.lastIndex = tagEnd + 1;
  }
  return content.length;
}

/**
 * Finds literal `import("./x")` calls in markup expressions, letting TypeScript
 * parse the string literal so escapes are decoded as in a script.
 */
function findDynamicImports(
  content: string,
  kind: ComponentKind,
  ctx: ScanContext,
): ModuleSpecifier[] {
  if (!content.includes("import")) return [];
  const found: ModuleSpecifier[] = [];
  for (const m of content.matchAll(DYNAMIC_IMPORT)) {
    if (ctx.exceeded()) break;
    const openPos = skipJsTrivia(content, m.index + m[0].length);
    const literal = readDynamicLiteral(content, openPos, kind === "vue");
    if (!literal) continue;
    const next = content[skipJsTrivia(content, literal.afterClose)];
    if (next !== ")" && next !== ",") continue;
    if (!ctx.take(literal.afterClose - openPos + DYNAMIC_PARSE_WEIGHT)) break;

    let inner = literal.inner;
    if (kind === "vue" && inner.includes("&")) {
      const decoded = decodeHtmlReferences(inner);
      if (decoded.unknown.length > 0 && !URL_SCHEME.test(decoded.text.trim())) {
        ctx.addProblem(
          unknownReferenceReason(ctx.displayName, decoded.unknown[0]!),
        );
        continue;
      }
      inner = decoded.text;
    }
    const [parsed] = moduleSpecifiers(
      `import(${literal.quote}${inner}${literal.quote})`,
      "expr.ts",
    );
    if (parsed && parsed.text !== "") {
      found.push({ text: parsed.text, start: literal.start, end: literal.end });
    }
  }
  return found;
}

function readDynamicLiteral(
  content: string,
  from: number,
  allowHtmlQuotes: boolean,
) {
  const ch = content[from];
  let quote: '"' | "'" | "`";
  let closeToken: string;
  if (ch === '"' || ch === "'" || ch === "`") {
    quote = ch;
    closeToken = ch;
  } else if (allowHtmlQuotes) {
    const entity = HTML_QUOTE.exec(content.slice(from, from + 8))?.[1];
    const decoded = entity ? decodeHtmlReferences(entity).text : "";
    if (!entity || (decoded !== '"' && decoded !== "'")) return null;
    quote = decoded;
    closeToken = entity;
  } else return null;

  const start = from + closeToken.length;
  for (let pos = start; pos < content.length;) {
    const cur = content[pos]!;
    if (cur === "\\") {
      pos += content[pos + 1] === "\r" && content[pos + 2] === "\n" ? 3 : 2;
      continue;
    }
    if (content.startsWith(closeToken, pos)) {
      return {
        quote,
        inner: content.slice(start, pos),
        start,
        end: pos,
        afterClose: pos + closeToken.length,
      };
    }
    if ((cur === "\r" || cur === "\n") && closeToken !== "`") return null;
    if (closeToken.length > 1 && (cur === '"' || cur === "'")) return null;
    if (closeToken === "`" && cur === "$" && content[pos + 1] === "{")
      return null;
    pos += 1;
  }
  return null;
}

function skipJsTrivia(content: string, from: number): number {
  let pos = from;
  while (pos < content.length) {
    JS_TRIVIA.lastIndex = pos;
    const match = JS_TRIVIA.exec(content);
    if (!match) break;
    pos += match[0].length;
  }
  return pos;
}

/**
 * Finds relative and aliased asset paths in HTML attributes (`src`, `href`,
 * `xlink:href`, `poster`, `srcset`) as optional guesses. Root-relative public
 * paths (`/images/logo.png`) are left to `public-files.ts`.
 */
function findMarkupAssets(
  content: string,
  ctx: ScanContext,
): ModuleSpecifier[] {
  const found: ModuleSpecifier[] = [];
  const emitGuess = (raw: string, start: number, end: number) => {
    const decoded = decodeHtmlReferences(raw);
    const trimmed = decoded.text.trim();
    if (
      trimmed === "" ||
      /[\r\n{}]/.test(trimmed) ||
      URL_SCHEME.test(trimmed) ||
      trimmed.startsWith("/") ||
      (trimmed.startsWith("#") && !trimmed.includes("/"))
    ) {
      return;
    }
    if (decoded.unknown.length > 0) {
      ctx.addProblem(
        unknownReferenceReason(ctx.displayName, decoded.unknown[0]!),
      );
      return;
    }
    const text = decodeUriPath(trimmed);
    found.push({ text, start, end, rule: "guess", isOptional: true });
    // Vue strips a leading `~/` or `~` from asset URLs, while Vite apps can
    // also define a `~/` alias in tsconfig.json, so both forms count as guesses.
    const stripped = text.startsWith("~/")
      ? text.slice(2)
      : text.startsWith("~")
        ? text.slice(1)
        : "";
    if (stripped !== "") {
      found.push({
        text: stripped,
        start,
        end,
        rule: "guess",
        isOptional: true,
      });
    }
  };

  for (const m of content.matchAll(MARKUP_ATTR_START)) {
    if (ctx.exceeded()) break;
    const valPos = m.index + m[0].length;
    if (valPos >= content.length) break;
    const ch = content[valPos]!;
    let rawValue: string;
    let valueOffset: number;
    if (ch === '"' || ch === "'") {
      const close = content.indexOf(ch, valPos + 1);
      if (close === -1) {
        ctx.take(content.length - valPos);
        continue;
      }
      if (!ctx.take(close - valPos + 1)) break;
      rawValue = content.slice(valPos + 1, close);
      valueOffset = valPos + 1;
    } else {
      let end = valPos;
      while (end < content.length && !/[\s"'`<>={}]/.test(content[end]!))
        end += 1;
      if (!ctx.take(end - valPos + 1)) break;
      rawValue = content.slice(valPos, end);
      valueOffset = valPos;
    }
    if (m[1]!.toLowerCase() === "srcset") {
      for (const entry of splitSrcset(rawValue, valueOffset))
        emitGuess(entry.text, entry.start, entry.end);
      continue;
    }
    const lead = rawValue.length - rawValue.trimStart().length;
    const rawTrimmed = rawValue.trim();
    if (rawTrimmed !== "") {
      emitGuess(
        rawTrimmed,
        valueOffset + lead,
        valueOffset + lead + rawTrimmed.length,
      );
    }
  }
  return found;
}

function splitSrcset(value: string, offset: number) {
  const entries: { text: string; start: number; end: number }[] = [];
  let pieceStart = 0;
  let skipNext = false;
  for (let pos = 0; pos <= value.length; pos += 1) {
    if (pos < value.length && value[pos] !== ",") continue;
    const raw = value.slice(pieceStart, pos);
    const start = pieceStart;
    pieceStart = pos + 1;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    const lead = raw.length - raw.trimStart().length;
    const trimmed = raw.trimStart();
    if (trimmed === "") continue;
    if (/^data:/i.test(trimmed)) {
      skipNext = !/\s/.test(trimmed);
      continue;
    }
    const urlEnd = trimmed.search(/\s/);
    const url = urlEnd === -1 ? trimmed : trimmed.slice(0, urlEnd);
    if (url !== "") {
      entries.push({
        text: url,
        start: offset + start + lead,
        end: offset + start + lead + url.length,
      });
    }
  }
  return entries;
}

function decodeUriPath(path: string): string {
  if (!path.includes("%")) return path;
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

/**
 * Sorts specifiers by position and deduplicates identical ranges. A real import
 * wins over a markup guess at the same range, and a runtime import wins over a
 * type-only one when overlapping hidden-text parses find the same specifier.
 */
function mergeSpecifiers(
  specifiers: readonly ModuleSpecifier[],
): ModuleSpecifier[] {
  const byRange = new Map<string, ModuleSpecifier[]>();
  for (const s of [...specifiers].sort(
    (a, b) =>
      a.start - b.start ||
      a.end - b.end ||
      (a.text < b.text ? -1 : a.text > b.text ? 1 : 0),
  )) {
    const key = `${s.start}:${s.end}:${s.text}`;
    const group = byRange.get(key);
    if (group) group.push(s);
    else byRange.set(key, [s]);
  }
  const merged: ModuleSpecifier[] = [];
  for (const group of byRange.values()) {
    const kept = group.some((e) => e.rule !== "guess")
      ? group.filter((e) => e.rule !== "guess")
      : group;
    const byLoader = new Map<string, ModuleSpecifier>();
    for (const entry of kept) {
      const key = entry.loader ?? "script";
      const prev = byLoader.get(key);
      byLoader.set(key, prev ? preferSpecifier(prev, entry) : entry);
    }
    merged.push(...byLoader.values());
  }
  return merged;
}

function preferSpecifier(
  a: ModuleSpecifier,
  b: ModuleSpecifier,
): ModuleSpecifier {
  const isType = a.isType && b.isType ? true : undefined;
  const isSearched = a.isSearched || b.isSearched ? true : undefined;
  const isUrl = a.isUrl && b.isUrl ? true : undefined;
  const isUnclear = a.isUnclear || b.isUnclear ? true : undefined;
  const isOptional = a.isOptional && b.isOptional ? true : undefined;
  const names =
    a.names && b.names ? [...new Set([...a.names, ...b.names])] : undefined;
  const inlineTypes =
    isType === undefined && a.inlineTypes && b.inlineTypes
      ? a.inlineTypes
      : undefined;
  const rule = a.rule ?? b.rule;
  const loader = a.loader ?? b.loader;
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
