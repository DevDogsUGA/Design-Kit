import type { ReactElement } from "react";
import type { TagBadgeParameters } from "storybook-addon-tag-badges/manager-helpers";
import type { InlineConfig, Plugin, PluginOption } from "vite";
import type { ContrastPair, DisallowedPair, ScaleName } from "../theme/types";

export type { ContrastPair, DisallowedPair, ScaleName } from "../theme/types";

export const tagBadgeConfig: TagBadgeParameters = [];

export function registerTagBadges(): void {
  throw new Error("registerTagBadges is not implemented yet.");
}

export interface FilterPluginsOptions {
  /** More plugin names to remove. A string must match the whole name. */
  remove?: (string | RegExp)[];
  /** Module aliases applied only in Storybook and story tests (for example, cloudflare:* or next/* stubs). */
  alias?: Record<string, string>;
}

export interface CreateStorybookMainOptions extends FilterPluginsOptions {
  stories?: string[];
  addons?: string[];
  staticDirs?: string[];
  hasDarkMode?: boolean;
}

export function createStorybookMain(
  _options?: CreateStorybookMainOptions,
): Record<string, unknown> {
  throw new Error("createStorybookMain is not implemented yet.");
}

export interface CreateStorybookPreviewOptions {
  hasDarkMode?: boolean;
  defaultTheme?: "light" | "dark";
}

export function createStorybookPreview(
  _options?: CreateStorybookPreviewOptions,
): Record<string, unknown> {
  throw new Error("createStorybookPreview is not implemented yet.");
}

export async function filterCloudflarePlugins(
  _plugins: PluginOption[] | undefined,
  _options?: FilterPluginsOptions,
): Promise<Plugin[]> {
  throw new Error("filterCloudflarePlugins is not implemented yet.");
}

export function createStorybookViteConfig(
  _options?: FilterPluginsOptions,
): (config: InlineConfig) => Promise<InlineConfig> {
  throw new Error("createStorybookViteConfig is not implemented yet.");
}

export interface ContrastMatrixProps {
  css: string | string[];
  pairs: readonly ContrastPair[];
  disallowed?: readonly DisallowedPair[];
  scopes?: Record<string, string[]>;
}

export function ContrastMatrix(_props: ContrastMatrixProps): ReactElement {
  throw new Error("ContrastMatrix is not implemented yet.");
}

export interface ScaleSpecimensProps {
  css: string | string[];
  /** Default: every scale that the CSS declares. */
  scales?: ScaleName[];
  sampleText?: string;
}

export function ScaleSpecimens(_props: ScaleSpecimensProps): ReactElement {
  throw new Error("ScaleSpecimens is not implemented yet.");
}
