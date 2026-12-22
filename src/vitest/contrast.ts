import { readThemeCssFiles } from "../core/theme-files";
import {
  formatRatio,
  inspectContrast,
  measureContrast,
  measurePair,
  type ThemeContrastInput,
} from "../theme/contrast";
import { isNamedColor, parseTheme, resolvePropertyName } from "../theme/parse";
import type {
  ApcaRow,
  ContrastOptions,
  ContrastPair,
  ContrastReport,
  ContrastRow,
  DisallowedPair,
  ParsedTheme,
} from "../theme/types";

/**
 * Measures every pair without failing on a low ratio. Throws when a pair cannot
 * be measured, for example because a token is missing.
 */
export function checkContrast(options: ContrastOptions): ContrastReport {
  return measureContrast(readTheme(options));
}

/**
 * Throws one error that lists every low ratio, every invalid pair, and every
 * pair that has the tokens or the measured colors of a disallowed pair.
 */
export function assertContrast(options: ContrastOptions): ContrastReport {
  const input = readTheme(options);
  const { report, problems } = inspectContrast(input);
  const theme = parseTheme(input.css, input.scopes);
  const failures = [
    ...report.rows.filter((row) => !row.pass).map(describeRow),
    ...problems,
    ...(options.disallowed ?? []).flatMap((disallowed) =>
      options.pairs.flatMap((pair) =>
        describeCollisions(theme, pair, disallowed),
      ),
    ),
  ];
  if (failures.length > 0) {
    throw new Error(
      `Color contrast has ${failures.length} ${failures.length === 1 ? "failure" : "failures"}:\n${failures.map((failure) => `  - ${failure}`).join("\n")}`,
    );
  }
  return report;
}

/**
 * Returns the APCA lightness contrast of every pair. A low value never fails.
 * A negative value means light text on a dark background.
 */
export async function reportApca(options: ContrastOptions): Promise<ApcaRow[]> {
  const { rows } = checkContrast(options);
  const { default: Color } = await import("colorjs.io").catch(
    (cause: unknown) => {
      throw new Error(
        'reportApca needs the optional package colorjs.io. Install it with "npm install --save-dev colorjs.io" or the same command of your package manager.',
        { cause },
      );
    },
  );
  return rows.map(({ scope, pair, foreground, background }) => ({
    scope,
    pair,
    lc: Color.contrast(background, foreground, "APCA"),
  }));
}

function readTheme(options: ContrastOptions): ThemeContrastInput {
  const { cssFiles, css, rootDir, pairs, disallowed, scopes } = options;
  if ((cssFiles === undefined) === (css === undefined)) {
    throw new Error("Pass either cssFiles or css to the contrast check.");
  }
  return {
    // Follows unconditional `@import` rules, so `cssFiles` may list only the
    // entry stylesheet. A file listed after a file that imports it is applied
    // again and wins, as in a browser.
    css: css ?? readThemeCssFiles(cssFiles!, rootDir ?? process.cwd()),
    pairs,
    disallowed,
    scopes,
  };
}

function describeRow(row: ContrastRow): string {
  const { pair, scope, foreground, background, ratio, minimum } = row;
  return `"${pair.use}" in scope "${scope}": ${pair.foreground} (${foreground}) on ${pair.background} (${background}) measures ${formatRatio(ratio)}:1. The minimum is ${minimum}:1.`;
}

/** Scopes where the pair collides in the same way share one failure. */
function describeCollisions(
  theme: ParsedTheme,
  pair: ContrastPair,
  disallowed: DisallowedPair,
): string[] {
  const scopesByCollision = new Map<string, string[]>();
  for (const scope of Object.keys(theme.scopes)) {
    if (pair.scopes && !pair.scopes.includes(scope)) continue;
    if (disallowed.scopes && !disallowed.scopes.includes(scope)) continue;
    const collision = findCollision(theme, scope, pair, disallowed);
    if (!collision) continue;
    const scopes = scopesByCollision.get(collision) ?? [];
    scopesByCollision.set(collision, [...scopes, scope]);
  }
  return [...scopesByCollision].map(
    ([collision, scopes]) =>
      `"${pair.use}" in ${scopes.length === 1 ? "scope" : "scopes"} ${scopes.map((scope) => `"${scope}"`).join(", ")}: ${collision} Reason: ${disallowed.reason}`,
  );
}

function findCollision(
  theme: ParsedTheme,
  scope: string,
  pair: ContrastPair,
  disallowed: DisallowedPair,
): string | undefined {
  const hasSameName = (["foreground", "background"] as const).every(
    (side) =>
      resolvedKey(theme, scope, pair[side]) ===
      resolvedKey(theme, scope, disallowed[side]),
  );
  if (hasSameName) {
    return `${pair.foreground} on ${pair.background} is also a disallowed pair.`;
  }
  const colors = readColors(theme, scope, pair);
  if (!colors || colors !== readColors(theme, scope, disallowed)) {
    return undefined;
  }
  return `${pair.foreground} on ${pair.background} has the same colors (${colors}) as the disallowed pair ${disallowed.foreground} on ${disallowed.background}.`;
}

/** Returns undefined for a pair that `inspectContrast` lists as a problem. */
function readColors(
  theme: ParsedTheme,
  scope: string,
  pair: ContrastPair | DisallowedPair,
): string | undefined {
  try {
    const { foreground, background } = measurePair(theme, scope, pair);
    return `${foreground} on ${background}`;
  } catch {
    return undefined;
  }
}

function resolvedKey(theme: ParsedTheme, scope: string, name: string): string {
  const property = resolvePropertyName(theme, scope, name);
  return property !== null ? `prop:${property}` : `raw:${rawKey(name)}`;
}

/**
 * CSS ignores the case of colors and functions, but not of custom properties:
 * `--Ink` and `--ink` are two properties.
 */
function rawKey(name: string): string {
  const text = name.replace(/\s+/g, " ").trim();
  const isColor = /^#|\(/.test(text) || isNamedColor(text);
  if (!isColor) return text;
  return text
    .split(/(--[^\s(),]+)/)
    .map((part) => (part.startsWith("--") ? part : part.toLowerCase()))
    .join("");
}
