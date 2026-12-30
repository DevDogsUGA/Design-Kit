/** The config of Storybook for any framework. This file loads no React. */
import type { ColorScheme } from "../theme/types";
import { warnAboutDeprecatedUses } from "../core/deprecations";
import { readKitDriftNotice } from "../core/version";
import { usesVite } from "./builder";
import { REVIEW_ADDON } from "./review-settings";
import { createStorybookViteConfig, type FilterPluginsOptions } from "./vite";

export interface SharedMainOptions extends FilterPluginsOptions {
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

/** The framework of Storybook, as `framework` in its own config takes it. */
export type StorybookFramework =
  string | { name: string; options?: Record<string, unknown> };

/**
 * Prints a notice to stderr when design-kit.json was written by an older
 * Design-Kit. When Storybook starts in development, it also prints a warning for
 * each deprecated option that the app uses. `lateEntries` are the entries of
 * Design-Kit that a story can import.
 */
export function createMain(
  framework: StorybookFramework,
  options: SharedMainOptions,
  lateEntries: readonly string[],
): Record<string, unknown> {
  const notice = readKitDriftNotice(process.cwd());
  if (notice) console.error(notice);
  warnAboutDeprecatedUses(process.cwd());

  const { colorSchemes, hasDarkMode } = options;
  const hasThemeSwitcher = colorSchemes
    ? colorSchemes.includes("light") && colorSchemes.includes("dark")
    : hasDarkMode !== false;

  return {
    framework,
    stories: options.stories ?? [
      "../src/**/*.mdx",
      "../src/**/*.stories.@(ts|tsx)",
    ],
    addons: [
      ...new Set([
        "@storybook/addon-docs",
        "@storybook/addon-a11y",
        ...(hasThemeSwitcher ? ["@storybook/addon-themes"] : []),
        ...(buildsWithVite(framework) ? ["@storybook/addon-vitest"] : []),
        "storybook-addon-tag-badges",
        ...(options.addons ?? []),
        // It works only for `design-kit review` and `design-kit bundle`. The last
        // addon puts its script in front of what the others add to a preview.
        REVIEW_ADDON,
      ]),
    ],
    staticDirs: options.staticDirs ?? [],
    ...(options.disableTelemetry ? { core: { disableTelemetry: true } } : {}),
    // Storybook calls it only when the framework builds with Vite.
    viteFinal: createStorybookViteConfig(options, lateEntries),
  };
}

/** The Vitest addon runs stories only through Vite. */
const buildsWithVite = (framework: StorybookFramework): boolean =>
  usesVite(
    {
      fs: process.getBuiltinModule("node:fs"),
      path: process.getBuiltinModule("node:path"),
    },
    process.cwd(),
    typeof framework === "string" ? framework : framework.name,
  );
