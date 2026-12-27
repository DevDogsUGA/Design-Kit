import {
  blend,
  clampRgb,
  converter,
  formatHex,
  modeHsl,
  modeLrgb,
  modeOklch,
  modeRgb,
  parse,
  type Rgb,
  useMode,
  wcagContrast,
} from "culori/fn";
import {
  findDarkSelectors,
  hasToken,
  isNamedColor,
  parseTheme,
  resolveToken,
} from "./parse";
import type {
  ColorScheme,
  ContrastPair,
  ContrastReport,
  DisallowedPair,
  ParsedTheme,
} from "./types";

const DEFAULT_MINIMUM = 4.5;

/** The part of `ContrastOptions` that needs no file system. */
export interface ThemeContrastInput {
  css: string | string[];
  pairs: readonly ContrastPair[];
  disallowed?: readonly DisallowedPair[];
  scopes?: Record<string, string[]>;
}

/**
 * Measures every pair in every scope. `assertContrast` and `ContrastMatrix`
 * both call this, so they report the same ratios. A low ratio sets `pass` to
 * false. A missing token, an unsupported color, or a translucent background
 * without a backdrop throws.
 */
export function measureContrast(input: ThemeContrastInput): ContrastReport {
  const { report, problems } = inspectContrast(input);
  if (problems.length > 0) {
    throw new Error(
      `The theme has contrast pairs that cannot be measured:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`,
    );
  }
  return report;
}

/**
 * Does the work of `measureContrast`, but lists the pairs that cannot be
 * measured instead of throwing. `assertContrast` adds them to its own failures.
 */
export function inspectContrast(input: ThemeContrastInput): {
  report: ContrastReport;
  problems: string[];
} {
  const theme = parseTheme(input.css, input.scopes);
  const scopes = Object.keys(theme.scopes);
  const report: ContrastReport = { rows: [], disallowed: [] };
  const problems: string[] = [];
  const attempt = (label: string, measure: () => void) => {
    try {
      measure();
    } catch (error) {
      problems.push(`${label}: ${(error as Error).message}`);
    }
  };

  const checkScopes = (label: string, listed: string[] = []) => {
    for (const scope of listed) {
      if (!scopes.includes(scope)) {
        problems.push(
          `${label}: The theme has no scope "${scope}". Its scopes are: ${scopes.join(", ")}.`,
        );
      }
    }
  };
  for (const pair of input.pairs) checkScopes(`"${pair.use}"`, pair.scopes);
  for (const pair of input.disallowed ?? []) {
    checkScopes(labelDisallowed(pair), pair.scopes);
  }

  for (const scope of scopes) {
    for (const pair of input.pairs) {
      if (pair.scopes && !pair.scopes.includes(scope)) continue;
      attempt(`"${pair.use}"`, () => {
        const minimum = pair.minimum ?? DEFAULT_MINIMUM;
        const measured = measurePair(theme, scope, pair);
        const pass = measured.ratio >= minimum;
        report.rows.push({ scope, pair, ...measured, minimum, pass });
      });
    }
    for (const pair of input.disallowed ?? []) {
      if (pair.scopes && !pair.scopes.includes(scope)) continue;
      // Without a scope list, a token that only another scope declares is not
      // an error here. In a listed scope, measurePair reports it as missing.
      const isElsewhere =
        !pair.scopes &&
        [pair.foreground, pair.background].some(
          (name) =>
            !hasToken(theme, scope, name) &&
            scopes.some((other) => hasToken(theme, other, name)),
        );
      if (isElsewhere) continue;
      attempt(labelDisallowed(pair), () => {
        const { ratio } = measurePair(theme, scope, pair);
        report.disallowed.push({ scope, pair, ratio });
      });
    }
  }
  return { report, problems };
}

/**
 * Says that the contrast test without `scopes` measures no dark theme, although
 * the app has one. Returns null when the test finds it. An app with only a dark
 * color scheme has its dark theme in `:root`, which the test always measures.
 * `test` names the file that has to pass `scopes`.
 */
export function describeMissingDarkTheme(
  css: string | readonly string[],
  colorSchemes: readonly ColorScheme[] | undefined,
  test?: string,
): string | null {
  const hasBoth =
    colorSchemes?.includes("light") && colorSchemes.includes("dark");
  if (!hasBoth || findDarkSelectors(css).length > 0) return null;
  return [
    'design-kit.json lists the color scheme "dark", but the contrast test finds no dark theme in the CSS.',
    'It looks for custom properties under .dark, [data-theme="dark"] or the selector of "@custom-variant dark", alone or after :root or html, and not inside @media.',
    `${test ? `In ${test}, pass` : "To name another selector, pass"} scopes: { base: [":root"], dark: [":root", ".my-dark"] } to defineDesignKitTests(), with your selector in place of .my-dark.`,
    'To measure only the light theme, pass scopes: { base: [":root"] }.',
  ].join(" ");
}

/** Rounds a ratio down to two decimals, so 4.499 prints as "4.49". */
export function formatRatio(ratio: number): string {
  // Cutting the decimal text avoids `ratio * 100`, which turns 4.35 into
  // 434.99999999999994.
  const [whole, fraction = ""] = String(ratio).split(".");
  return `${whole}.${fraction.slice(0, 2).padEnd(2, "0")}`;
}

function labelDisallowed({ foreground, background }: DisallowedPair): string {
  return `Disallowed pair "${foreground}" on "${background}"`;
}

/**
 * Returns the colors of a pair in one scope as sRGB hex, after alpha is
 * composited, and their unrounded ratio. Throws when it cannot measure them.
 */
export function measurePair(
  theme: ParsedTheme,
  scope: string,
  pair: ContrastPair | DisallowedPair,
): { foreground: string; background: string; ratio: number } {
  const foreground = readColor(theme, scope, pair.foreground);
  let background = readColor(theme, scope, pair.background);
  const backdropName = "backdrop" in pair ? pair.backdrop : undefined;
  const backdrop =
    backdropName === undefined
      ? undefined
      : readColor(theme, scope, backdropName);

  if (isTranslucent(background)) {
    if (!backdrop) {
      throw new Error(
        `Background "${pair.background}" has alpha in scope "${scope}". ${
          "reason" in pair
            ? "A disallowed pair needs an opaque background."
            : 'Set "backdrop" to the opaque color behind it.'
        }`,
      );
    }
    if (isTranslucent(backdrop)) {
      throw new Error(
        `Backdrop "${backdropName}" has alpha in scope "${scope}". A backdrop must be opaque.`,
      );
    }
    background = blend([backdrop, background]);
  }
  // wcagContrast ignores alpha, so the text must be opaque before it runs.
  const text = blend([background, foreground]);
  return {
    foreground: formatHex(text),
    background: formatHex(background),
    // Measured before the colors are rounded to hex, which could lift a pair
    // just below its minimum above it.
    ratio: wcagContrast(text, background),
  };
}

function isTranslucent(color: Rgb): boolean {
  return (color.alpha ?? 1) < 1;
}

function readColor(theme: ParsedTheme, scope: string, name: string): Rgb {
  const value = resolveToken(theme, scope, name);
  const color = parseColor(value);
  if (!color) {
    throw new Error(
      `"${name}" is "${value}" in scope "${scope}", which Design-Kit cannot measure. Use a hex, rgb(), hsl(), or oklch() color.`,
    );
  }
  return color;
}

/** Returns the color in sRGB, with channels outside the gamut clamped. */
function parseColor(value: string): Rgb | undefined {
  registerModes();
  const text = value.replace(/\s+/g, " ").trim().toLowerCase();
  // culori also accepts hex digits without "#", which is not a CSS color.
  if (!/^#|\(/.test(text) && !isNamedColor(text)) return undefined;
  const color = parse(text);
  return color && clampRgb(converter("rgb")(color));
}

let hasModes = false;

/**
 * `culori/fn` knows no color format until it is registered. This runs on first
 * use, not at module load, so a bundler can drop culori when nothing calls it.
 */
function registerModes(): void {
  if (hasModes) return;
  for (const mode of [modeRgb, modeLrgb, modeHsl, modeOklch]) useMode(mode);
  hasModes = true;
}
