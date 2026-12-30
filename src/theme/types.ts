export type ColorScheme = "light" | "dark";

export interface ContrastPair {
  /** Token name without the leading dashes, or a CSS color. */
  foreground: string;
  background: string;
  /** Where the pair appears. Shown in failures and in the matrix. */
  use: string;
  /** Default: 4.5. Use 3 for large text, icons, and control borders. */
  minimum?: number;
  /** Opaque color behind a background that has alpha. */
  backdrop?: string;
  /** Scope names to check. Default: every scope. */
  scopes?: string[];
}

export interface DisallowedPair {
  foreground: string;
  background: string;
  reason: string;
  /**
   * Scope names to check. Default: every scope that declares both tokens. A
   * listed scope must declare them.
   */
  scopes?: string[];
}

export interface ContrastOptions {
  /**
   * Theme files, read from disk. Relative paths start at rootDir, and
   * unconditional local or package `.css` `@import` chains are followed in
   * cascade order.
   */
  cssFiles?: string[];
  /** CSS source text. Use this or cssFiles. */
  css?: string | string[];
  /** Default: process.cwd(). */
  rootDir?: string;
  pairs: readonly ContrastPair[];
  disallowed?: readonly DisallowedPair[];
  /** Maps a scope name to selectors, lowest precedence first. */
  scopes?: Record<string, string[]>;
}

export interface ContrastRow {
  scope: string;
  pair: ContrastPair;
  /** Measured color as sRGB hex, after alpha is composited. */
  foreground: string;
  /** Measured color as sRGB hex, after alpha is composited. */
  background: string;
  /** Unrounded ratio. */
  ratio: number;
  minimum: number;
  pass: boolean;
}

export interface ContrastReport {
  rows: ContrastRow[];
  disallowed: { scope: string; pair: DisallowedPair; ratio: number }[];
}

export interface ApcaRow {
  scope: string;
  pair: ContrastPair;
  lc: number;
}

export type ScaleName =
  "text" | "spacing" | "radius" | "font-weight" | "breakpoint";

/** One value that the theme declares on a Tailwind scale. */
export interface ThemeScaleToken {
  scale: ScaleName;
  /** Name within the scale: "section" for `--text-section`. "" for `--spacing`. */
  name: string;
  /** Custom property without the leading dashes: "text-section". */
  token: string;
  /** Value as written in the CSS. */
  value: string;
  /**
   * Values of companion properties, keyed by suffix. `--text-section--line-height`
   * is `{ "line-height": "1.2" }` on the `text-section` token.
   */
  companions: Record<string, string>;
}

/** What the `html` element needs for the dark theme. */
export type DarkSwitch =
  /** `name` can hold several classes, with a space between them. */
  | { kind: "class"; name: string }
  | { kind: "attribute"; name: string; value: string }
  /** A selector that is neither classes alone nor one attribute with a value. */
  | { kind: "other"; selector: string };

export interface ParsedTheme {
  /**
   * Custom properties visible in each scope: scope name, then token name
   * without the leading dashes, then the value as written. Precedence between
   * rules is already applied. `var()` references are not followed.
   */
  scopes: Record<string, Record<string, string>>;
  /** Scale tokens from `@theme`, in source order. */
  scales: ThemeScaleToken[];
}
