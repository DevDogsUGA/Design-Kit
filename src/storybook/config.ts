import addonA11y, { type A11yTypes } from "@storybook/addon-a11y";
import type { DocsTypes } from "@storybook/addon-docs";
// The package root reads `document` when it loads. This file does not.
import * as docsAnnotations from "@storybook/addon-docs/preview";
import {
  definePreview,
  type ReactPreview,
  type ReactTypes,
} from "@storybook/react-vite";
import {
  type AgentationDecoratorOptions,
  createAgentationDecorator,
} from "./agentation";
import { createMain, type SharedMainOptions } from "./main";
import { createPreview, type SharedPreviewOptions } from "./preview";
import { REACT_ENTRIES } from "./vite";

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

export type CreateStorybookMainOptions = SharedMainOptions;

/**
 * Returns the config for `.storybook/main.ts`. Prints a notice to stderr when
 * design-kit.json was written by an older Design-Kit. When Storybook starts in
 * development, it also prints a warning for each deprecated option that the app
 * uses.
 */
export function createStorybookMain(
  options: CreateStorybookMainOptions = {},
): Record<string, unknown> {
  return createMain("@storybook/react-vite", options, REACT_ENTRIES);
}

export interface CreateStorybookPreviewOptions extends SharedPreviewOptions {
  /** Extra Storybook preview addons, such as `addonThemes()` for dark-mode sites. */
  addons?: unknown[];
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
  const { addons = [], annotations, ...shared } = options;
  const settings = createPreview({
    ...shared,
    decorators: [
      ...(shared.decorators ?? []),
      ...(annotations
        ? [createAgentationDecorator(annotations === true ? {} : annotations)]
        : []),
    ],
  });
  const preview = definePreview({
    ...settings,
    addons: [addonA11y(), docsAnnotations, ...addons],
  } as unknown as Parameters<typeof definePreview>[0]);
  return Object.assign(preview, settings) as unknown as StorybookPreview;
}
