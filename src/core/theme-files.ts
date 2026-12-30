import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import postcss from "postcss";

const IGNORED_PACKAGE_IMPORTS = new Set(["tailwindcss", "tw-animate-css"]);

const IGNORED_PACKAGE_PREFIXES = ["tailwindcss/", "shadcn/"];

/** Conditions for a CSS file in a package `exports` map, in order. */
const CSS_EXPORT_CONDITIONS = ["style", "import", "default"];

/** More entries than this means the imports repeat without end. */
const MAX_ENTRIES = 10_000;

export interface ResolvedThemeCssFile {
  /** Absolute path on disk. */
  path: string;
  /**
   * Original bare package specifier when imported from a package (for example
   * `@devdogsuga/sdk/brand/palette.css`), or null for local file paths. It has
   * no `?query` or `#hash`.
   */
  packageSpecifier: string | null;
}

interface ParsedImport {
  specifier: string;
  /** True for `layer` or `layer(name)`. */
  layered: boolean;
  /** True for a media query or `supports(...)` condition. */
  conditional: boolean;
}

const QUOTED_DOUBLE = String.raw`"((?:[^"\\]|\\[\s\S])*)"`;
const QUOTED_SINGLE = String.raw`'((?:[^'\\]|\\[\s\S])*)'`;
const UNQUOTED_URL = String.raw`((?:[^)\s"'\\]|\\[\s\S])+)`;
const IMPORT_PARAMS = new RegExp(
  String.raw`^(?:url\(\s*(?:${QUOTED_DOUBLE}|${QUOTED_SINGLE}|${UNQUOTED_URL})\s*\)|${QUOTED_DOUBLE}|${QUOTED_SINGLE})([\s\S]*)$`,
  "i",
);

/**
 * Replaces CSS escapes, such as `\"`, `\\`, `\ ` and `\31 `, with the
 * characters they stand for. An escaped newline continues the string.
 */
function unescapeCss(text: string): string {
  return text.replace(
    /\\(?:([0-9a-f]{1,6})[ \t\n\f]?|\r\n|[\n\f\r]|([\s\S]))/gi,
    (_match, hex: string | undefined, char: string | undefined) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        const invalid =
          code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff);
        return invalid ? "\uFFFD" : String.fromCodePoint(code);
      }
      return char ?? "";
    },
  );
}

/**
 * Reads the stylesheet specifier of a CSS `@import` rule's params and whether
 * the rule has a `layer` or a condition. Returns null when the params name no
 * stylesheet.
 */
function parseImport(params: string): ParsedImport | null {
  const match = IMPORT_PARAMS.exec(params.trim());
  if (!match) return null;

  const raw =
    match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? undefined;
  if (raw === undefined) return null;
  const specifier = unescapeCss(raw.trim());
  if (!specifier) return null;

  let rest = (match[6] ?? "").replace(/\/\*[\s\S]*?\*\//g, " ").trim();
  const layer = /^layer(?:\s*\([^)]*\))?(?:\s+|$)/i.exec(rest);
  if (layer) rest = rest.slice(layer[0].length).trim();
  return {
    specifier,
    layered: layer !== null,
    // Anything left is a `supports(...)` or media query condition.
    conditional: rest.length > 0,
  };
}

function isUrlSpecifier(specifier: string): boolean {
  return (
    /^(?:https?:)?\/\//i.test(specifier) || /^data:/i.test(specifier.trim())
  );
}

function isRelativeSpecifier(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../");
}

function isIgnoredPackageSpecifier(specifier: string): boolean {
  const path = withoutQuery(specifier);
  return (
    IGNORED_PACKAGE_IMPORTS.has(path) ||
    IGNORED_PACKAGE_PREFIXES.some((prefix) => path.startsWith(prefix))
  );
}

/** Removes a `?query` or `#hash`, which a bundler reads and a file lacks. */
function withoutQuery(specifier: string): string {
  return specifier.replace(/[?#][\s\S]*$/, "");
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** The real path, so a symlink and its target count as one file. */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Splits `@scope/name/sub/path.css` into `@scope/name` and `./sub/path.css`. */
export function splitPackageSpecifier(
  specifier: string,
): { name: string; subpath: string } | null {
  const parts = specifier.split("/");
  const size = specifier.startsWith("@") ? 2 : 1;
  if (parts.length < size || parts.slice(0, size).some((part) => !part)) {
    return null;
  }
  const rest = parts.slice(size);
  return {
    name: parts.slice(0, size).join("/"),
    subpath: rest.length > 0 ? `./${rest.join("/")}` : ".",
  };
}

/** Finds `node_modules/<name>` in the folder of `fromFile` or a parent. */
function findPackageFolder(fromFile: string, name: string): string | null {
  let folder = dirname(fromFile);
  for (;;) {
    const candidate = join(folder, "node_modules", name);
    if (isFile(join(candidate, "package.json"))) return candidate;
    const parent = dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
}

/** Vite has other rules for `imports` in package.json than for `exports`. */
type MapKind = "exports" | "imports";

/** Resolves one target of a map. */
function resolveMapTarget(
  target: unknown,
  match: string,
  conditions: readonly string[],
  kind: MapKind,
): string | null {
  if (typeof target === "string") return target.replaceAll("*", () => match);
  if (Array.isArray(target)) {
    for (const item of target) {
      const found = resolveMapTarget(item, match, conditions, kind);
      if (found !== null) return found;
    }
    return null;
  }
  if (target && typeof target === "object") {
    for (const [key, value] of Object.entries(target)) {
      if (!conditions.includes(key)) continue;
      const found = resolveMapTarget(value, match, conditions, kind);
      // In `imports`, the first condition that matches decides alone.
      if (found !== null || kind === "imports") return found;
    }
  }
  return null;
}

/** Resolves a subpath through an `exports` map, including `*` patterns. */
export function resolveExportsSubpath(
  exports: unknown,
  subpath: string,
  conditions: readonly string[] = CSS_EXPORT_CONDITIONS,
): string | null {
  const isSubpathMap =
    exports !== null &&
    typeof exports === "object" &&
    !Array.isArray(exports) &&
    Object.keys(exports).some((key) => key.startsWith("."));
  const map: Record<string, unknown> = isSubpathMap
    ? (exports as Record<string, unknown>)
    : { ".": exports };
  return resolveInMap(map, subpath, conditions, "exports");
}

/**
 * Resolves an import such as "#lib/date" through an `imports` map. The target
 * can be another entry of the map. Vite looks that one up with the rules for
 * `exports`, and follows no third entry, so a loop ends here.
 */
export function resolveImportsEntry(
  imports: Record<string, unknown>,
  specifier: string,
  conditions: readonly string[],
): string | null {
  const target = resolveInMap(imports, specifier, conditions, "imports");
  return target?.startsWith("#")
    ? resolveInMap(imports, target, conditions, "exports")
    : target;
}

function resolveInMap(
  map: Record<string, unknown>,
  subpath: string,
  conditions: readonly string[],
  kind: MapKind,
): string | null {
  if (Object.hasOwn(map, subpath)) {
    return resolveMapTarget(map[subpath], "", conditions, kind);
  }
  // Only in `exports` may the `*` stand for nothing.
  const extra = kind === "imports" ? 0 : 1;
  let best: { key: string; match: string } | null = null;
  for (const key of Object.keys(map)) {
    const start = key.indexOf("*");
    if (start === -1) continue;
    const suffix = key.slice(start + 1);
    if (
      subpath.length >= key.length - extra &&
      subpath.startsWith(key.slice(0, start)) &&
      subpath.endsWith(suffix) &&
      (!best || isBetterKey(key, best.key, kind))
    ) {
      best = {
        key,
        match: subpath.slice(start, subpath.length - suffix.length),
      };
    }
  }
  return best
    ? resolveMapTarget(map[best.key], best.match, conditions, kind)
    : null;
}

/**
 * For `exports`, the pattern with the longest text before the `*` wins, and
 * then the longest one. For `imports`, only the whole length counts, and the
 * last pattern of that length wins.
 */
function isBetterKey(key: string, best: string, kind: MapKind): boolean {
  if (kind === "imports") return key.length >= best.length;
  const difference = key.indexOf("*") - best.indexOf("*");
  return difference > 0 || (difference === 0 && key.length > best.length);
}

/**
 * Resolves a bare package `.css` specifier from `fromFile`, as a bundler does
 * for CSS: first the `style`, `import` and `default` conditions of the
 * package's `exports` map, then Node's `require` resolution. Returns null when
 * the package is missing or does not export the file. `fromFile` need not
 * exist.
 */
export function resolvePackageCss(
  fromFile: string,
  specifier: string,
): string | null {
  const bare = withoutQuery(specifier);
  const parts = splitPackageSpecifier(bare);
  const folder = parts && findPackageFolder(fromFile, parts.name);
  if (parts && folder) {
    try {
      const manifest: unknown = JSON.parse(
        readFileSync(join(folder, "package.json"), "utf8"),
      );
      if (
        manifest &&
        typeof manifest === "object" &&
        "exports" in manifest &&
        manifest.exports !== undefined
      ) {
        const target = resolveExportsSubpath(manifest.exports, parts.subpath);
        if (target?.startsWith("./")) {
          const file = resolve(folder, target);
          if (isFile(file)) return file;
        }
      } else if (
        manifest &&
        typeof manifest === "object" &&
        parts.subpath === "." &&
        "style" in manifest &&
        typeof manifest.style === "string"
      ) {
        const file = resolve(folder, manifest.style);
        if (isFile(file)) return file;
      }
    } catch {
      // An unreadable package.json falls through to Node's resolution.
    }
  }
  try {
    const file = createRequire(fromFile).resolve(bare);
    return isFile(file) ? file : null;
  } catch {
    return null;
  }
}

function resolveImportTarget(
  fromFile: string,
  specifier: string,
): ResolvedThemeCssFile | null {
  const path = withoutQuery(specifier);
  if (!path) return null;
  const baseDir = dirname(fromFile);

  if (isRelativeSpecifier(path)) {
    const exact = resolve(baseDir, path);
    if (isFile(exact)) return { path: exact, packageSpecifier: null };
    if (!path.toLowerCase().endsWith(".css")) {
      const withExt = `${exact}.css`;
      if (isFile(withExt)) return { path: withExt, packageSpecifier: null };
    }
    return null;
  }

  if (!path.toLowerCase().endsWith(".css")) return null;

  // Browsers read `@import "tokens.css"` as a file beside the stylesheet.
  const sibling = resolve(baseDir, path);
  if (isFile(sibling)) return { path: sibling, packageSpecifier: null };

  const resolved = resolvePackageCss(fromFile, path);
  return resolved ? { path: resolved, packageSpecifier: path } : null;
}

/** True for a top-level node that may come before an `@import`. */
function isImportPrelude(node: postcss.ChildNode): boolean {
  if (node.type === "comment") return true;
  if (node.type !== "atrule") return false;
  const name = node.name.toLowerCase();
  if (name === "import" || name === "charset") return true;
  // `@layer a, b;` declares an order. `@layer a { ... }` holds rules.
  return name === "layer" && node.nodes === undefined;
}

/**
 * Lists the stylesheets that a CSS file imports, in order. As in a browser,
 * only `@import` rules before any other rule count. Throws for a theme
 * stylesheet imported into a cascade layer.
 */
function readImports(absPath: string, source: string): ResolvedThemeCssFile[] {
  let root: postcss.Root;
  try {
    root = postcss.parse(source, { from: absPath });
  } catch {
    // Malformed CSS is surfaced by parseTheme() with its normal error.
    return [];
  }
  const targets: ResolvedThemeCssFile[] = [];
  for (const node of root.nodes) {
    if (!isImportPrelude(node)) break;
    if (node.type !== "atrule" || node.name.toLowerCase() !== "import") {
      continue;
    }
    const parsed = parseImport(node.params);
    if (!parsed) continue;
    const { specifier } = parsed;
    if (isUrlSpecifier(specifier) || isIgnoredPackageSpecifier(specifier)) {
      continue;
    }
    if (parsed.conditional) continue;
    if (parsed.layered) {
      throw new Error(
        `Unsupported layered @import "${specifier}" in ${absPath}. Design-Kit cannot measure CSS cascade layer precedence for @import ... layer(...) yet; list the files explicitly or remove the layer modifier.`,
      );
    }
    const target = resolveImportTarget(absPath, specifier);
    if (target) targets.push(target);
  }
  return targets;
}

/**
 * Returns every resolved CSS file in cascade order, expanding unconditional
 * relative `@import` chains and package `.css` `@import`s recursively while
 * skipping URLs, ignored framework stylesheets (`tailwindcss`, `tw-animate-css`,
 * `shadcn/*`), conditional imports, `@import` rules after other rules, cycles,
 * and unresolvable imports.
 *
 * A file appears once for each time the cascade applies it, so `a`, `b`, `a`
 * lists `a` twice and the second `a` wins. An import back into a file that is
 * still being read is a cycle and is skipped. Throws for an `@import` with
 * `layer` of a theme stylesheet, because the order of cascade layers decides
 * which value wins. Top-level entries in `cssFiles` must exist (their
 * `readFileSync` errors propagate as before).
 */
export function resolveThemeCssEntries(
  cssFiles: readonly string[],
  rootDir: string = process.cwd(),
): ResolvedThemeCssFile[] {
  const ordered: ResolvedThemeCssFile[] = [];
  const visiting = new Set<string>();
  const imports = new Map<string, ResolvedThemeCssFile[]>();

  const visit = (entry: ResolvedThemeCssFile, required: boolean): void => {
    const absPath = entry.path;
    const key = canonicalPath(absPath);
    if (visiting.has(key)) return;
    if (!required && !existsSync(absPath)) return;

    let targets = imports.get(absPath);
    if (!targets) {
      targets = readImports(absPath, readFileSync(absPath, "utf8"));
      imports.set(absPath, targets);
    }
    visiting.add(key);
    try {
      for (const target of targets) visit(target, false);
    } finally {
      visiting.delete(key);
    }

    if (ordered.length >= MAX_ENTRIES) {
      throw new Error(
        `The theme CSS imports more than ${MAX_ENTRIES} files. Check ${absPath} for imports that repeat.`,
      );
    }
    ordered.push(entry);
  };

  for (const file of cssFiles) {
    visit({ path: resolve(rootDir, file), packageSpecifier: null }, true);
  }
  return ordered;
}

const TAILWIND_RULES = new Set([
  "apply",
  "config",
  "custom-variant",
  "plugin",
  "source",
  "tailwind",
  "theme",
  "utility",
  "variant",
]);

/** True when a stylesheet directly uses Tailwind CSS. */
export function namesTailwind(root: postcss.Root): boolean {
  let found = false;
  root.walkAtRules((node) => {
    const name = node.name.toLowerCase();
    const specifier =
      name === "import" || name === "reference"
        ? parseImport(node.params)?.specifier
        : undefined;
    if (
      TAILWIND_RULES.has(name) ||
      (specifier !== undefined && /^tailwindcss(?:[/?#]|$)/.test(specifier))
    ) {
      found = true;
      return false;
    }
  });
  return found;
}

/**
 * Finds Tailwind CSS in a theme and the sheets it imports or references.
 * References affect detection only. They do not add rules to the theme.
 */
export function importsTailwind(
  cssFiles: readonly string[],
  rootDir: string,
): boolean {
  const files = new Set(
    cssFiles.map((file) => canonicalPath(resolve(rootDir, file))),
  );
  for (const path of files) {
    if (files.size > MAX_ENTRIES) return true;
    let root: postcss.Root;
    try {
      root = postcss.parse(readFileSync(path, "utf8"), { from: path });
    } catch {
      return true;
    }
    if (namesTailwind(root)) return true;
    let unclear = false;
    root.walkAtRules(/^(import|reference)$/i, (node) => {
      const specifier = parseImport(node.params)?.specifier;
      if (!specifier) {
        unclear = true;
        return false;
      }
      if (isIgnoredPackageSpecifier(specifier) || isUrlSpecifier(specifier))
        return;
      const target = resolveImportTarget(path, specifier);
      if (target) {
        files.add(canonicalPath(target.path));
        return;
      }
      if (!/^[.#/]/.test(specifier)) {
        const installed = resolvePackageCss(path, specifier);
        if (installed && /\.(?:css|pcss|postcss)$/i.test(installed))
          files.add(canonicalPath(installed));
        return;
      }
      unclear = true;
      return false;
    });
    if (unclear) return true;
  }
  return false;
}

/**
 * Returns the absolute paths of every resolved theme CSS file in cascade order.
 */
export function resolveThemeCssFiles(
  cssFiles: readonly string[],
  rootDir: string = process.cwd(),
): string[] {
  return resolveThemeCssEntries(cssFiles, rootDir).map((entry) => entry.path);
}

/**
 * Reads `cssFiles` and every unconditional `@import` they reference in CSS
 * cascade order.
 */
export function readThemeCssFiles(
  cssFiles: readonly string[],
  rootDir: string = process.cwd(),
): string[] {
  const texts = new Map<string, string>();
  return resolveThemeCssEntries(cssFiles, rootDir).map((entry) => {
    let text = texts.get(entry.path);
    if (text === undefined) {
      text = readFileSync(entry.path, "utf8");
      texts.set(entry.path, text);
    }
    return text;
  });
}

/**
 * Returns `resolveThemeCssFiles` paths relative to `rootDir` with forward
 * slashes, suitable for diagnostics.
 */
export function resolveThemeCssRelativePaths(
  cssFiles: readonly string[],
  rootDir: string = process.cwd(),
): string[] {
  const base = resolve(rootDir);
  return resolveThemeCssEntries(cssFiles, base).map((entry) =>
    relative(base, entry.path).replaceAll("\\", "/"),
  );
}
