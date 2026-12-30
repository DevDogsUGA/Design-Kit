/**
 * What the commands, the addon in `src/addon/` and `createStorybookViteConfig`
 * agree on. Storybook also loads this file in a browser.
 */
import { APPROVALS_FOLDER, DESIGN_FILE_NAME } from "../review/contract";

/** `design-kit review` sets this variable when it starts Storybook. */
export const REVIEW_ORIGIN_VARIABLE = "DESIGN_KIT_REVIEW_ORIGIN";
/** The process id of `design-kit review`. */
export const REVIEW_PROCESS_VARIABLE = "DESIGN_KIT_REVIEW_PROCESS";
/** Per-process token echoed by the addon so `design-kit review` verifies its child. */
export const REVIEW_TOKEN_VARIABLE = "DESIGN_KIT_REVIEW_TOKEN";
export const REVIEW_TOKEN_HEADER = "x-design-kit-token";
export const REVIEW_FORCE_PACKAGES = "DESIGN_KIT_REVIEW_FORCE_PACKAGES";
export const REVIEW_CACHE = "node_modules/.cache/design-kit-review";
export const REVIEW_PROOF_PATH = "/__design-kit/proof";

export type RestartCause =
  { kind: "package" } | { kind: "file"; file: string | null };

/**
 * `design-kit bundle` sets this variable when it builds Storybook. It holds the
 * origin of the review page, or `OWN_ORIGIN`.
 */
export const BUNDLE_ORIGIN_VARIABLE = "DESIGN_KIT_BUNDLE_ORIGIN";
export const OWN_ORIGIN = "own";
/** The addon in `src/addon/preset.ts`, as an app writes it into its `addons`. */
export const REVIEW_ADDON = "@devdogsuga/design-kit/storybook/preset";
/** How long the addon waits for the builder before restarting Storybook. */
export const WATCHER_WAIT_MS = 12_000;
/**
 * The addon ends Storybook with this code when it has to start again. No program
 * that Storybook starts uses it.
 */
export const RESTART_EXIT_CODE = 86;
/** The name of the `meta` tag in the preview page of a bundle. */
export const BUNDLE_META = "design-kit-bundle";

/**
 * `GET <path>?id=<component id>` returns the prop types that Storybook reads
 * from the component's source. A preview frame cannot ask for them, because
 * Storybook answers only its own page.
 */
export const REVIEW_PROPS_PATH = "/__design-kit/props";

/**
 * The studio writes these files at every action. With Tailwind, a change to any
 * file in the app updates the styles, and Storybook then stops a story whose
 * play function still runs.
 */
export const REVIEW_FILES = [
  "**/.design-kit/**",
  `**/${APPROVALS_FOLDER}/**`,
  `**/${DESIGN_FILE_NAME}`,
];

/**
 * True for the origin of a web page, without a path or a slash at the end. A
 * star would match no page, because the script compares the whole text.
 */
export function isPageOrigin(value: string): boolean {
  if (!/^https?:\/\/[^*]+$/.test(value) || !URL.canParse(value)) return false;
  return new URL(value).origin === value;
}
