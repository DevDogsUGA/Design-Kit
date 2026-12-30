/**
 * The entry for a Storybook of any framework. No file that it loads imports
 * React or a framework of Storybook. Storybook loads it in Node, in the manager
 * page, and in the preview page.
 */
import {
  createMain,
  type SharedMainOptions,
  type StorybookFramework,
} from "./main";
import { BASE_STORY_GLOB } from "./review-settings";
import {
  createPreview,
  type PreviewSettings,
  type SharedPreviewOptions,
} from "./preview";

export type {
  ColorScheme,
  ContrastPair,
  DisallowedPair,
  ScaleName,
} from "../theme/types";
export { registerTagBadges, tagBadgeConfig } from "./badges";
export { type HtmlPageSource, mountHtmlPage } from "./html-page";
export type { StorybookFramework } from "./main";

export interface CreateStorybookMainOptions extends SharedMainOptions {
  /** The Storybook package of the framework, such as `@storybook/vue3-vite`. */
  framework: StorybookFramework;
}

/**
 * Returns the config for `.storybook/main.ts`. The list of addons has the Vitest
 * addon only when the package of the framework depends on Storybook's builder for
 * Vite. Without an installed package, its name decides.
 */
export function createStorybookMain({
  framework,
  ...options
}: CreateStorybookMainOptions): Record<string, unknown> {
  return createMain(
    framework,
    options,
    ["@devdogsuga/design-kit/storybook/base"],
    ["../src/**/*.mdx", BASE_STORY_GLOB],
  );
}

export type CreateStorybookPreviewOptions = SharedPreviewOptions;
export type StorybookPreview = PreviewSettings;

/**
 * Returns the config for `.storybook/preview.ts`. Storybook itself adds what the
 * addons in `.storybook/main.ts` need in the preview, so there is no option for
 * them.
 */
export function createStorybookPreview(
  options: CreateStorybookPreviewOptions = {},
): StorybookPreview {
  return createPreview(options);
}
