import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  formatRatio,
  inspectContrast,
  measureContrast,
  type ThemeContrastInput,
} from "../theme/contrast";
import { parseTheme, resolvePropertyName } from "../theme/parse";
import type {
  ApcaRow,
  ContrastOptions,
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

/** Throws one error that lists every low ratio and every invalid pair. */
export function assertContrast(options: ContrastOptions): ContrastReport {
  const input = readTheme(options);
  const { report, problems } = inspectContrast(input);
  let theme: ParsedTheme | undefined;
  try {
    theme = parseTheme(input.css, input.scopes);
  } catch {
    theme = undefined;
  }
  const failures = [
    ...report.rows.filter((row) => !row.pass).map(describeRow),
    ...problems,
    ...(options.disallowed ?? []).flatMap((pair) =>
      describeCollision(pair, options, theme),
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
    css:
      css ??
      cssFiles!.map((file) =>
        readFileSync(resolve(rootDir ?? process.cwd(), file), "utf8"),
      ),
    pairs,
    disallowed,
    scopes,
  };
}

function describeRow(row: ContrastRow): string {
  const { pair, scope, foreground, background, ratio, minimum } = row;
  return `"${pair.use}" in scope "${scope}": ${pair.foreground} (${foreground}) on ${pair.background} (${background}) measures ${formatRatio(ratio)}:1. The minimum is ${minimum}:1.`;
}

function describeCollision(
  disallowed: DisallowedPair,
  { pairs }: ContrastOptions,
  theme?: ParsedTheme,
): string[] {
  const scopes = theme ? Object.keys(theme.scopes) : [];
  return pairs
    .filter((pair) => {
      if (!theme || scopes.length === 0) {
        return (
          rawKey(pair.foreground) === rawKey(disallowed.foreground) &&
          rawKey(pair.background) === rawKey(disallowed.background)
        );
      }
      const pairScopes = pair.scopes ?? scopes;
      return pairScopes.some(
        (scope) =>
          Object.hasOwn(theme.scopes, scope) &&
          resolvedKey(theme, scope, pair.foreground) ===
            resolvedKey(theme, scope, disallowed.foreground) &&
          resolvedKey(theme, scope, pair.background) ===
            resolvedKey(theme, scope, disallowed.background),
      );
    })
    .map(
      (pair) =>
        `"${pair.use}": ${pair.foreground} on ${pair.background} is also a disallowed pair. Reason: ${disallowed.reason}`,
    );
}

function resolvedKey(theme: ParsedTheme, scope: string, name: string): string {
  const property = resolvePropertyName(theme, scope, name);
  return property !== null ? `prop:${property}` : `raw:${rawKey(name)}`;
}

function rawKey(name: string): string {
  return name.replace(/\s+/g, " ").trim().toLowerCase();
}
