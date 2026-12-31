import addonA11y, { type A11yTypes } from "@storybook/addon-a11y";
import type { DocsTypes } from "@storybook/addon-docs";
// The package root reads `document` when it loads. This file does not.
import * as docsAnnotations from "@storybook/addon-docs/preview";
import {
  definePreview,
  type ReactPreview,
  type ReactTypes,
} from "@storybook/react-vite";
// In a browser, "storybook/theming" also loads Emotion and React. This entry
// holds only the theme values, and it is the same file in Node.
import { create, themes } from "storybook/theming/create";
import type { ColorScheme } from "../theme/types";
import { warnAboutDeprecatedUses } from "../core/deprecations";
import { readKitDriftNotice } from "../core/version";
import {
  type AgentationDecoratorOptions,
  createAgentationDecorator,
} from "./agentation";
import { REVIEW_ADDON } from "./review-settings";
import { createStorybookViteConfig, type FilterPluginsOptions } from "./vite";

/**
 * Structural copy of `@storybook/addon-themes`'s `ThemesTypes`. Keeping it local
 * keeps `@storybook/addon-themes` out of the emitted `.d.ts`, so single-theme
 * apps that do not install `@storybook/addon-themes` still get strict story
 * argument inference from `preview.meta()`.
 */
interface DesignKitThemesTypes {
  parameters: {
    themes?: {
      disable?: boolean;
      themeOverride?: string;
    };
  };
  globals: {
    theme?: string;
  };
}

export interface CreateStorybookMainOptions extends FilterPluginsOptions {
  /** Story globs, relative to .storybook. Default: MDX pages and stories in src. */
  stories?: string[];
  /** Addons to load after the ones that Design-Kit needs. */
  addons?: string[];
  /** Folders to serve besides Vite's `publicDir`, which Storybook serves itself. */
  staticDirs?: string[];
  /**
   * Color schemes that the app supports. Only both together load the theme
   * switcher. Takes precedence over `hasDarkMode`.
   */
  colorSchemes?: readonly ColorScheme[];
  /** Default: true. False leaves out the theme switcher. */
  hasDarkMode?: boolean;
  /** Default: false. True stops Storybook from sending usage data. */
  disableTelemetry?: boolean;
}

/**
 * Returns the config for `.storybook/main.ts`. Prints a notice to stderr when
 * design-kit.json was written by an older Design-Kit. When Storybook starts in
 * development, it also prints a warning for each deprecated option that the app
 * uses.
 */
export function createStorybookMain(
  options: CreateStorybookMainOptions = {},
): Record<string, unknown> {
  const notice = readKitDriftNotice(process.cwd());
  if (notice) console.error(notice);
  warnAboutDeprecatedUses(process.cwd());

  const { colorSchemes, hasDarkMode } = options;
  const hasThemeSwitcher = colorSchemes
    ? colorSchemes.includes("light") && colorSchemes.includes("dark")
    : hasDarkMode !== false;

  return {
    framework: "@storybook/react-vite",
    stories: options.stories ?? [
      "../src/**/*.mdx",
      "../src/**/*.stories.@(ts|tsx)",
    ],
    addons: [
      ...new Set([
        "@storybook/addon-docs",
        "@storybook/addon-a11y",
        ...(hasThemeSwitcher ? ["@storybook/addon-themes"] : []),
        "@storybook/addon-vitest",
        "storybook-addon-tag-badges",
        ...(options.addons ?? []),
        // It works only for `design-kit review` and `design-kit bundle`. The last
        // addon puts its script in front of what the others add to a preview.
        REVIEW_ADDON,
      ]),
    ],
    staticDirs: options.staticDirs ?? [],
    ...(options.disableTelemetry ? { core: { disableTelemetry: true } } : {}),
    viteFinal: createStorybookViteConfig(options),
  };
}

export interface CreateStorybookPreviewOptions {
  /** Extra Storybook preview addons, such as `addonThemes()` for dark-mode sites. */
  addons?: unknown[];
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
  /**
   * Default: false. True or an options object adds the Agentation toolbar to
   * stories in dev mode. It needs the optional `agentation` package.
   *
   * @deprecated Use the review studio, which `design-kit review` starts. There a
   * reviewer comments on stories without a package or an option. This option
   * works in 0.5.x.
   */
  annotations?: boolean | AgentationDecoratorOptions;
}

/** A preview config that also has `meta()`, which stories call. */
export type StorybookPreview = Record<string, unknown> &
  ReactPreview<ReactTypes & A11yTypes & DocsTypes & DesignKitThemesTypes>;

/**
 * Returns the config for `.storybook/preview.ts`.
 *
 * `@storybook/addon-themes` is NOT statically imported here so single-theme
 * sites that do not install it never fail with `ERR_MODULE_NOT_FOUND`. Dark-mode
 * sites import `addonThemes` and `withThemeByClassName` in `.storybook/preview.ts`
 * and pass them via `addons` and `decorators`.
 */
export function createStorybookPreview(
  options: CreateStorybookPreviewOptions = {},
): StorybookPreview {
  const {
    addons = [],
    parameters = {},
    colorSchemes,
    tags = ["autodocs"],
  } = options;
  // Storybook puts the last decorator outside the others.
  const decorators = [
    ...(options.decorators ?? []),
    ...(options.annotations
      ? [
          createAgentationDecorator(
            options.annotations === true ? {} : options.annotations,
          ),
        ]
      : []),
  ];
  const isDarkOnly = colorSchemes?.length === 1 && colorSchemes[0] === "dark";
  const docsBackground = options.docsBackground?.trim();
  const docsTheme = docsBackground
    ? create({
        base: isDarkOnly ? "dark" : "light",
        appContentBg: docsBackground,
      })
    : isDarkOnly
      ? themes.dark
      : undefined;

  const annotations = {
    ...(decorators.length > 0 ? { decorators } : {}),
    parameters: {
      a11y: { test: "error" as const },
      ...parameters,
      ...(docsTheme
        ? {
            docs: {
              theme: docsTheme,
              ...(parameters.docs as Record<string, unknown> | undefined),
            },
          }
        : {}),
    },
    tags,
  };

  const preview = definePreview({
    ...annotations,
    addons: [addonA11y(), docsAnnotations, ...addons],
  } as unknown as Parameters<typeof definePreview>[0]);
  return Object.assign(preview, annotations) as unknown as StorybookPreview;
}
