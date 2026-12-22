import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, relative, resolve } from "node:path";
import postcss from "postcss";

const IGNORED_PACKAGE_IMPORTS = new Set(["tailwindcss", "tw-animate-css"]);

const IGNORED_PACKAGE_PREFIXES = ["tailwindcss/", "shadcn/"];

export interface ResolvedThemeCssFile {
  /** Absolute path on disk. */
  path: string;
  /**
   * Original bare package specifier when imported from a package (for example
   * `@devdogsuga/sdk/brand/palette.css`), or null for local file paths.
   */
  packageSpecifier: string | null;
}

/**
 * Extracts an unconditional stylesheet specifier from a CSS `@import` rule's
 * params, returning null for URLs, ignored framework stylesheets, or
 * conditional imports with media queries or `supports(...)`.
 */
function parseImportSpecifier(params: string): string | null {
  const trimmed = params.trim();
  const match =
    /^(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)\s"']+))\s*\)|"([^"]+)"|'([^']+)')([\s\S]*)$/i.exec(
      trimmed,
    );
  if (!match) return null;

  const specifier = (
    match[1] ??
    match[2] ??
    match[3] ??
    match[4] ??
    match[5] ??
    ""
  ).trim();
  if (!specifier || /^(?:https?:)?\/\//i.test(specifier)) return null;
  if (specifier.startsWith("data:")) return null;

  // Strip comments and an optional unconditional `layer` or `layer(...)`.
  const rest = (match[6] ?? "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .trim()
    .replace(/^layer(?:\s*\([^)]*\))?(?:\s+|$)/i, "")
    .trim();
  // Anything left is a `supports(...)` or media query condition.
  if (rest.length > 0) return null;

  return specifier;
}

function isRelativeSpecifier(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../");
}

function isIgnoredPackageSpecifier(specifier: string): boolean {
  return (
    IGNORED_PACKAGE_IMPORTS.has(specifier) ||
    IGNORED_PACKAGE_PREFIXES.some((prefix) => specifier.startsWith(prefix))
  );
}

function resolveImportTarget(
  fromFile: string,
  specifier: string,
): ResolvedThemeCssFile | null {
  if (isRelativeSpecifier(specifier)) {
    const baseDir = dirname(fromFile);
    const exact = resolve(baseDir, specifier);
    if (existsSync(exact)) return { path: exact, packageSpecifier: null };
    if (!specifier.toLowerCase().endsWith(".css")) {
      const withExt = `${exact}.css`;
      if (existsSync(withExt)) return { path: withExt, packageSpecifier: null };
    }
    return null;
  }

  if (
    isIgnoredPackageSpecifier(specifier) ||
    !specifier.toLowerCase().endsWith(".css")
  ) {
    return null;
  }

  try {
    const req = createRequire(fromFile);
    const resolved = req.resolve(specifier);
    return existsSync(resolved)
      ? { path: resolved, packageSpecifier: specifier }
      : null;
  } catch {
    return null;
  }
}

/**
 * Returns every resolved CSS file in cascade order, expanding unconditional
 * relative `@import` chains and package `.css` `@import`s recursively while
 * skipping URLs, ignored framework stylesheets (`tailwindcss`, `tw-animate-css`,
 * `shadcn/*`), conditional imports, cycles, and unresolvable imports.
 *
 * Each returned file appears at most once. Top-level entries in `cssFiles` must
 * exist (their `readFileSync` errors propagate as before).
 */
export function resolveThemeCssEntries(
  cssFiles: readonly string[],
  rootDir: string = process.cwd(),
): ResolvedThemeCssFile[] {
  const ordered: ResolvedThemeCssFile[] = [];
  const emitted = new Set<string>();
  const visiting = new Set<string>();

  const visit = (entry: ResolvedThemeCssFile, required: boolean): void => {
    const absPath = entry.path;
    if (emitted.has(absPath) || visiting.has(absPath)) return;
    if (!required && !existsSync(absPath)) return;

    const source = readFileSync(absPath, "utf8");
    visiting.add(absPath);

    try {
      const root = postcss.parse(source, { from: absPath });
      for (const node of root.nodes ?? []) {
        if (node.type !== "atrule" || node.name.toLowerCase() !== "import") {
          continue;
        }
        const specifier = parseImportSpecifier(node.params);
        if (!specifier) continue;
        const target = resolveImportTarget(absPath, specifier);
        if (target) visit(target, false);
      }
    } catch {
      // Malformed CSS is surfaced by parseTheme() with its normal error.
    } finally {
      visiting.delete(absPath);
    }

    if (!emitted.has(absPath)) {
      emitted.add(absPath);
      ordered.push(entry);
    }
  };

  for (const file of cssFiles) {
    visit({ path: resolve(rootDir, file), packageSpecifier: null }, true);
  }
  return ordered;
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
  return resolveThemeCssEntries(cssFiles, rootDir).map((entry) =>
    readFileSync(entry.path, "utf8"),
  );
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
