/**
 * Finds scripts, styles and markup asset paths in `.vue`, `.svelte` and
 * `.astro` files without a framework compiler. Positions count from the start
 * of the file. When a language, HTML reference or block boundary is unclear, it
 * reports a problem so the item becomes unknown instead of missing a file.
 */
import {
  componentCssSpecifiers,
  sheetImports,
  type SheetSyntax,
} from "./sheet-imports";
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

const BLOCK_TAGS: Record<"script" | "style", { open: RegExp; close: RegExp }> =
  {
    script: {
      open: /<script(?=[\s/>]|$)/gi,
      close: /<\/script(?=[\s>])/gi,
    },
    style: {
      open: /<style(?=[\s/>]|$)/gi,
      close: /<\/style(?=[\s>])/gi,
    },
  };
const TEMPLATE_OPEN = /<template(?=[\s/>]|$)/gi;
const URL_SCHEME = /^(\/\/|[a-z][a-z\d+.-]*:)/i;
const MAY_IMPORT =
  /\b(?:import|export|require|URL|(?:do|un)?[Mm]ock|importActual|importMock|requireActual|requireMock)\b/;
const MARKUP_ATTR_START =
  /(?<![\w:-])(src|href|xlink:href|poster|srcset)\s*=\s*/gi;
/** A comment can stand before the bracket. */
const DYNAMIC_IMPORT = /(?<![\w$.])import(?![\w$])/g;
const ESCAPED_CSS_URL = /url\(\s*[^\s"'()\\]*\\/i;
const NOT_SPACE = /\S|$/g;

const HTML_REFERENCE = /&(?:#x([\da-f]+);?|#(\d+);?|([a-z][a-z\d]*);)/gi;
const HAS_UNKNOWN_REFERENCE = /&(?:#|[a-z][a-z\d]*;)/i;

/** The names that HTML has for the characters of ASCII. No letter or digit has one. */
const HTML_REFERENCES = new Map(
  Object.entries({
    ...{ Tab: "\t", NewLine: "\n", excl: "!", quot: '"', QUOT: '"', num: "#" },
    ...{ dollar: "$", percnt: "%", amp: "&", AMP: "&", apos: "'", lpar: "(" },
    ...{ rpar: ")", ast: "*", midast: "*", plus: "+", comma: ",", period: "." },
    ...{ sol: "/", colon: ":", semi: ";", lt: "<", LT: "<", equals: "=" },
    ...{ gt: ">", GT: ">", quest: "?", commat: "@", lsqb: "[", lbrack: "[" },
    ...{ bsol: "\\", rsqb: "]", rbrack: "]", Hat: "^", lowbar: "_" },
    ...{ UnderBar: "_", grave: "`", DiacriticalGrave: "`", lcub: "{" },
    ...{ lbrace: "{", verbar: "|", vert: "|", VerticalLine: "|", rcub: "}" },
    rbrace: "}",
  }),
);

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

/**
 * A browser runs no script of these types. Vue and Svelte still compile the
 * imports of one at the top of a file, so they are read as well.
 */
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

/** A text without HTML references, and where each part stood before. */
export interface DecodedText {
  text: string;
  /** References that nobody here knows. They stay in `text`. */
  unknown: string[];
  /** The place in the original text of a place in `text`. */
  toRaw: (position: number) => number;
}

/** Decodes `&#46;`, `&#x2e;` and the names of characters that code or a path can have. */
export function decodeHtmlReferences(raw: string): DecodedText {
  const parts: string[] = [];
  const unknown: string[] = [];
  /** Pairs of a place in the new text and the same place in the old one. */
  const places: [number, number][] = [[0, 0]];
  let from = 0;
  let length = 0;
  for (const match of raw.matchAll(HTML_REFERENCE)) {
    const [whole, hex, decimal, name] = match;
    const char =
      name === undefined
        ? charOf(hex ? Number.parseInt(hex, 16) : Number(decimal))
        : HTML_REFERENCES.get(name);
    if (char === undefined) {
      unknown.push(whole);
      continue;
    }
    parts.push(raw.slice(from, match.index), char);
    length += match.index - from + char.length;
    from = match.index + whole.length;
    places.push([length, from]);
  }
  parts.push(raw.slice(from));
  return {
    text: parts.join(""),
    unknown,
    toRaw(position) {
      let low = 0;
      let high = places.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >>> 1;
        if (places[middle]![0] <= position) low = middle;
        else high = middle - 1;
      }
      const [start, rawStart] = places[low]!;
      return rawStart + position - start;
    },
  };
}

const charOf = (code: number): string | undefined =>
  code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : undefined;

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
        ? componentCssSpecifiers(style.text)
        : sheetImports(style.text, style.syntax);
    if (style.syntax === "css" && ESCAPED_CSS_URL.test(style.text))
      ctx.addProblem(
        `${ctx.displayName} has a path with an escape in url(), and Design-Kit cannot read it. Put the path in quotes, without the escape`,
      );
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
  if (!ctx.exceeded()) found.push(...findMarkupAssets(content, kind, ctx));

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
        if (lang !== "" && lang !== "html" && !isSpokenLanguage(lang)) {
          ctx.addProblem(
            `${ctx.displayName} has a <template> block with the language "${attr.value}", and Design-Kit cannot read it. Write the template in HTML`,
          );
        }
      }
      const refs = readBlockSrc(attributes, undefined, ctx);
      blockRefs.push(...refs);
      if (kind === "vue" && refs.length > 0)
        ctx.addProblem(
          `${ctx.displayName} takes its template from "${refs[0]!.text}", and Design-Kit cannot read what that file uses. Put the template into the .vue file`,
        );
    }
  }
  if (kind === "vue" && !ctx.exceeded()) {
    blockRefs.push(...findVueCustomBlockRefs(content, ctx));
  }
  return { scripts, styles, blockRefs };
}

/**
 * `lang="en"` or `lang="pt-br"` on a template inside the markup says what people
 * speak. "md" is the only short name of a language for templates.
 */
const isSpokenLanguage = (lang: string): boolean =>
  /^[a-z]{2}(-[a-z\d]+)*$/.test(lang) && lang !== "md";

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
  const { open, close } = BLOCK_TAGS[tag];
  const openings = findTagOpenings(content, open, allowBraces, ctx);
  if (ctx.exceeded() || openings.length === 0) return;
  const closings = [...content.matchAll(close)].map((m) => m.index);
  for (const opening of openings) {
    if (ctx.exceeded()) break;
    const onBody = onOpening(opening.attributes);
    if (opening.isSelfClosing) continue;
    // No compiler accepts a tag without an end, so this is only text.
    if (opening.tagEnd === -1) continue;
    const start = opening.tagEnd + 1;
    // Without a closing tag it is only text too, or no compiler accepts the file.
    // Reading the rest of the file makes sure that no import gets lost.
    const end = findNextClose(closings, start) ?? content.length;
    if (!ctx.take(end - start)) break;
    onBody(start, end);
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

function findNextClose(
  closings: readonly number[],
  from: number,
): number | undefined {
  let low = 0;
  let high = closings.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (closings[mid]! < from) low = mid + 1;
    else high = mid;
  }
  return closings[low];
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
      if (
        normalized === "" ||
        normalized === "module" ||
        DATA_SCRIPT_TYPES.has(normalized)
      )
        continue;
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
  return langFile ?? typeFile ?? defaultFile;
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
 * Finds literal `import("./x")` calls in markup expressions. Vue decodes the HTML
 * references of an expression first. TypeScript parses each path, so an escape
 * counts as in a script.
 */
function findDynamicImports(
  content: string,
  kind: ComponentKind,
  ctx: ScanContext,
): ModuleSpecifier[] {
  const { text, toRaw } =
    kind === "vue" && content.includes("&")
      ? decodeHtmlReferences(content)
      : { text: content, toRaw: (position: number) => position };
  const found: ModuleSpecifier[] = [];
  for (const match of text.matchAll(DYNAMIC_IMPORT)) {
    const after = match.index + match[0].length;
    const open = skipJsTrivia(text, after);
    if (!ctx.take(open - after + 1)) break;
    if (text[open] !== "(") continue;
    const from = skipJsTrivia(text, open + 1);
    const literal = readLiteral(text, from);
    if (!ctx.take((literal?.end ?? from) - open + 1)) break;
    if (!literal) continue;
    const end = skipJsTrivia(text, literal.end + 1);
    if (!ctx.take(end - literal.end + DYNAMIC_PARSE_WEIGHT)) break;
    if (text[end] !== ")" && text[end] !== ",") continue;
    const [parsed] = moduleSpecifiers(
      `import(${text.slice(from, literal.end + 1)})`,
      "expression.ts",
    );
    if (!parsed || parsed.text === "") continue;
    const [unknown] =
      kind === "vue" ? (HAS_UNKNOWN_REFERENCE.exec(parsed.text) ?? []) : [];
    if (unknown !== undefined && !URL_SCHEME.test(parsed.text))
      ctx.addProblem(unknownReferenceReason(ctx.displayName, parsed.text));
    else
      found.push({
        text: parsed.text,
        start: toRaw(from + 1),
        end: toRaw(literal.end),
      });
  }
  return found;
}

/** `end` is the place of the closing quote. Null for code, and for an open text. */
function readLiteral(text: string, from: number): { end: number } | null {
  const quote = text[from];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  for (let pos = from + 1; pos < text.length; pos += 1) {
    const char = text[pos]!;
    if (char === quote) return { end: pos };
    if (quote === "`" ? char === "$" && text[pos + 1] === "{" : char === "\n")
      return null;
    if (char === "\\") pos += text.startsWith("\r\n", pos + 1) ? 2 : 1;
  }
  return null;
}

/** The next place behind spaces and comments. The caller counts what this reads. */
function skipJsTrivia(content: string, from: number): number {
  let pos = from;
  while (pos < content.length) {
    NOT_SPACE.lastIndex = pos;
    const next = NOT_SPACE.exec(content)?.index ?? content.length;
    const close = content.startsWith("/*", next)
      ? "*/"
      : content.startsWith("//", next)
        ? "\n"
        : null;
    if (close === null) return next;
    const end = content.indexOf(close, next + 2);
    pos = end === -1 ? content.length : end + close.length;
  }
  return pos;
}

/**
 * Finds relative and aliased asset paths in HTML attributes (`src`, `href`,
 * `xlink:href`, `poster`, `srcset`) as optional guesses. Root-relative public
 * paths (`/images/logo.png`) are left to `public-files.ts`. Vue turns a path with
 * `@`, `~` or `#` at its start into an import. Such a path counts like one in a
 * script, also when nothing in the commit says where its alias leads.
 */
function findMarkupAssets(
  content: string,
  kind: ComponentKind,
  ctx: ScanContext,
): ModuleSpecifier[] {
  const found: ModuleSpecifier[] = [];
  const emit = (
    raw: string,
    start: number,
    end: number,
    isImport: boolean,
    isLink = false,
  ) => {
    const decoded = decodeHtmlReferences(raw);
    const trimmed = decoded.text.trim();
    if (
      trimmed === "" ||
      /[\r\n{}]/.test(trimmed) ||
      URL_SCHEME.test(trimmed) ||
      trimmed.startsWith("/") ||
      // A part of the page, unless Vue takes it from package.json.
      (trimmed.startsWith("#") &&
        !trimmed.includes("/") &&
        (!isImport || isLink || trimmed === "#"))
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
    const guess = { start, end, rule: "guess", isOptional: true } as const;
    if (!isImport || !/^[@~#]/.test(text)) {
      found.push({ ...guess, text });
      return;
    }
    // Vue takes `~pkg/logo.png` from a package. It takes the sign off `~/logo.png`
    // too, but an app can have that as an alias.
    const isPackage = /^~[^/]/.test(text);
    found.push({ text: isPackage ? text.slice(1) : text, start, end });
    if (text.startsWith("~/")) found.push({ ...guess, text: text.slice(2) });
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
        emit(entry.text, entry.start, entry.end, kind === "vue");
      continue;
    }
    const lead = rawValue.length - rawValue.trimStart().length;
    const rawTrimmed = rawValue.trim();
    if (rawTrimmed !== "") {
      emit(
        rawTrimmed,
        valueOffset + lead,
        valueOffset + lead + rawTrimmed.length,
        kind === "vue" &&
          (m[1]!.toLowerCase() !== "href" || !isInLink(content, m.index)),
        /href$/i.test(m[1]!),
      );
    }
  }
  return found;
}

/** `href` of a link is an address, and Vue does not import it. */
const isInLink = (content: string, at: number): boolean =>
  /^<(?:a|area|base|link)\s/i.test(
    content.slice(Math.max(0, at - 2000), at).match(/<[a-z][^<]*$/i)?.[0] ?? "",
  );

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
  const isWorker = a.isWorker || b.isWorker ? true : undefined;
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
    ...(isWorker && { isWorker }),
    ...(isType && { isType }),
    ...(inlineTypes && { inlineTypes }),
    ...(rule && { rule }),
    ...(isUnclear && { isUnclear }),
    ...(isOptional && { isOptional }),
    ...(loader && { loader }),
  };
}
