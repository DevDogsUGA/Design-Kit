import type { StoryBase } from "./bases";

/**
 * Every upstream version that Design-Kit uses at run time. No other file names
 * one. A change here must pass the live fixture tests.
 */

export const SHADCN_VERSION = "4.24.1";
export const STORYBOOK_VERSION = "11.0.7";
export const TAG_BADGES_VERSION = "4.1.2";
export const CN_VERSION = "0.5.2";
/** Registry stories import icons from lucide-react without naming a version. */
export const LUCIDE_REACT_VERSION = "1.94.0";

/** Packages that share `STORYBOOK_VERSION`. `init` installs them together. */
export const STORYBOOK_PACKAGES: readonly string[] = [
  "storybook",
  "@storybook/addon-a11y",
  "@storybook/addon-docs",
  "@storybook/addon-themes",
  "@storybook/addon-vitest",
  "@storybook/react-vite",
];

/** Source of the example stories. The commit is tag v0.16.0. */
export const STORY_REGISTRY = {
  repository: "lloydrichards/shadcn-storybook-registry",
  commit: "6f021b67e3dcaa90290bbf5cc510c7d2d4d8f573",
  license: "MIT",
} as const;

/** URL of the registry item that holds the stories for a shadcn component. */
export function storyRegistryUrl(
  component: string,
  base: StoryBase = "radix",
): string {
  const { repository, commit } = STORY_REGISTRY;
  return `https://raw.githubusercontent.com/${repository}/${commit}/public/v4/${base}/${component}-story.json`;
}
