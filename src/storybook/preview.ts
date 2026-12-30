/** The settings of Storybook's preview for any framework, without React. */
// In a browser, "storybook/theming" also loads Emotion and React. This entry
// holds only the theme values, and it is the same file in Node.
import { create, themes } from "storybook/theming/create";
import type { ColorScheme } from "../theme/types";

export interface SharedPreviewOptions {
  /** Extra Storybook decorators, such as `withThemeByClassName(...)`. */
  decorators?: unknown[];
  /** Extra Storybook parameters merged with `{ a11y: { test: "error" } }`. */
  parameters?: Record<string, unknown>;
  /**
   * Color schemes that the app supports. `["dark"]` gives the docs pages
   * Storybook's dark theme, unless `parameters.docs.theme` sets another one.
   */
  colorSchemes?: readonly ColorScheme[];
  /**
   * Background color of the docs pages, such as `"#101010"`. The docs theme is
   * Storybook's dark theme for `colorSchemes: ["dark"]` and its light theme
   * otherwise, with this color as `appContentBg`. `parameters.docs.theme` still
   * takes precedence.
   */
  docsBackground?: string;
  /** Default: ["autodocs"]. */
  tags?: string[];
}

export interface PreviewSettings extends Record<string, unknown> {
  /** Storybook puts the last decorator outside the others. */
  decorators?: unknown[];
  parameters: Record<string, unknown>;
  tags: string[];
}

export function createPreview({
  decorators = [],
  parameters = {},
  colorSchemes,
  docsBackground,
  tags = ["autodocs"],
}: SharedPreviewOptions): PreviewSettings {
  const isDarkOnly = colorSchemes?.length === 1 && colorSchemes[0] === "dark";
  const background = docsBackground?.trim();
  const theme = background
    ? create({ base: isDarkOnly ? "dark" : "light", appContentBg: background })
    : isDarkOnly
      ? themes.dark
      : undefined;
  const { docs } = parameters;
  return {
    ...(decorators.length > 0 ? { decorators } : {}),
    parameters: {
      a11y: { test: "error" },
      ...parameters,
      ...(theme
        ? { docs: { theme, ...(typeof docs === "object" ? docs : {}) } }
        : {}),
    },
    tags,
  };
}
