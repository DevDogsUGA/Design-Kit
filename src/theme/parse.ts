import type { ParsedTheme } from "./types";

/**
 * Reads the custom properties of a theme from CSS text. Several sources behave
 * like one file in the given order.
 *
 * `scopes` maps a scope name to selectors, lowest precedence first. The default
 * is `base` with `:root`, plus `dark` with `:root` and `.dark` when the CSS has
 * a `.dark` rule.
 */
export function parseTheme(
  _css: string | readonly string[],
  _scopes?: Record<string, string[]>,
): ParsedTheme {
  throw new Error("parseTheme is not implemented yet.");
}

/**
 * Returns the value of a token or CSS color in one scope, with every `var()`
 * reference followed. A name such as `card` resolves to `--card`, then
 * `--color-card`. Throws an error that names the token when it is missing or
 * when its references form a cycle.
 */
export function resolveToken(
  _theme: ParsedTheme,
  _scope: string,
  _tokenOrColor: string,
): string {
  throw new Error("resolveToken is not implemented yet.");
}
