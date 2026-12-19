import type { ContrastPair, ContrastReport, DisallowedPair } from "./types";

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
export function measureContrast(_input: ThemeContrastInput): ContrastReport {
  throw new Error("measureContrast is not implemented yet.");
}

/** Rounds a ratio down to two decimals, so 4.499 prints as "4.49". */
export function formatRatio(_ratio: number): string {
  throw new Error("formatRatio is not implemented yet.");
}
