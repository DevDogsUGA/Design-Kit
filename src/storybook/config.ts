import addonA11y, { type A11yTypes } from "@storybook/addon-a11y";
import type { DocsTypes } from "@storybook/addon-docs";
// The package root reads `document` when it loads. This file does not.
import * as docsAnnotations from "@storybook/addon-docs/preview";
import addonThemes, {
  type ThemesTypes,
  withThemeByClassName,
} from "@storybook/addon-themes";
import {
  definePreview,
  type ReactPreview,
  type ReactTypes,
} from "@storybook/react-vite";
import { readKitDriftNotice } from "../core/version";
import { createStorybookViteConfig, type FilterPluginsOptions } from "./vite";

export interface CreateStorybookMainOptions extends FilterPluginsOptions {
  /** Story globs, relative to .storybook. Default: MDX pages and stories in src. */
  stories?: string[];
  /** Addons to load after the ones that Design-Kit needs. */
  addons?: string[];
  /** Folders to serve besides Vite's `publicDir`, which Storybook serves itself. */
  staticDirs?: string[];
  /** Default: true. False leaves out the theme switcher. */
  hasDarkMode?: boolean;
}

/**
 * Returns the config for `.storybook/main.ts`. Prints a notice to stderr when
 * design-kit.json was written by an older Design-Kit.
 */
export function createStorybookMain(
  options: CreateStorybookMainOptions = {},
): Record<string, unknown> {
  const notice = readKitDriftNotice(process.cwd());
  if (notice) console.error(notice);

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
        ...(options.hasDarkMode === false ? [] : ["@storybook/addon-themes"]),
        "@storybook/addon-vitest",
        "storybook-addon-tag-badges",
        ...(options.addons ?? []),
      ]),
    ],
    staticDirs: options.staticDirs ?? [],
    viteFinal: createStorybookViteConfig(options),
  };
}

export interface CreateStorybookPreviewOptions {
  /** Default: true. False leaves out the theme switcher and the `dark` class. */
  hasDarkMode?: boolean;
  /** Default: "light". */
  defaultTheme?: "light" | "dark";
}

/** A preview config that also has `meta()`, which stories call. */
export type StorybookPreview = Record<string, unknown> &
  ReactPreview<ReactTypes & A11yTypes & DocsTypes & ThemesTypes>;

/**
 * Returns the config for `.storybook/preview.ts`.
 *
 * Storybook reads it in two ways. A story made with `preview.meta()` uses only
 * the annotations passed to `definePreview`, so the addons are listed there.
 * MDX pages and other stories use the keys on the object itself, and Storybook
 * adds the addons from `main.ts` to those.
 */
export function createStorybookPreview(
  options: CreateStorybookPreviewOptions = {},
): StorybookPreview {
  const { hasDarkMode = true, defaultTheme = "light" } = options;

  const annotations = {
    ...(hasDarkMode && {
      decorators: [
        withThemeByClassName({
          themes: { light: "", dark: "dark" },
          defaultTheme,
        }),
      ],
    }),
    parameters: { a11y: { test: "error" as const } },
    tags: ["autodocs"],
  };

  const preview = definePreview({
    ...annotations,
    addons: [
      addonA11y(),
      docsAnnotations,
      ...(hasDarkMode ? [addonThemes()] : []),
    ],
  });
  return Object.assign(preview, annotations) as unknown as StorybookPreview;
}
