/**
 * One run of the story tests for `design-kit review`: what the studio asks for,
 * and what it gets back. The browser part is in `story-setup.ts`, so this file is
 * safe to load in a browser.
 */
import type { ColorScheme } from "../theme/types";

/** Holds a `StoryRun` as JSON. Only the studio sets it. */
export const STORY_RUN_VARIABLE = "DESIGN_KIT_STORY_RUN";

/** The key of the `StoryRun` in Vitest's `inject`. */
export const STORY_RUN_KEY = "design-kit:story-run";

/**
 * A Storybook global next to `theme`. A story can set a theme of its own, as it
 * does in a preview. This one shows that the globals of the run arrived.
 */
export const THEME_MARK = "designKitTheme";

export interface StoryRun {
  /** Storybook ids. The other stories of the file are skipped. */
  stories: string[];
  width: number;
  height: number;
  /** Null when the app has one color scheme. Then no global is set. */
  theme: ColorScheme | null;
  /** Absolute path of the `StoryRunReport` to write. */
  report: string;
}

/** Measured inside the story, before it renders. */
export interface AppliedSettings {
  width: number;
  height: number;
  /** The value of `THEME_MARK`. */
  theme: unknown;
}

export interface StoryRunReport {
  stories: {
    id: string;
    /** From Vitest: "passed", "failed", "skipped" or "pending". */
    state: string;
    errors: string[];
    /** Null when the story never got that far. */
    applied: AppliedSettings | null;
  }[];
  /** Errors of the story file itself, for example while it loads. */
  fileErrors: string[];
  /** Errors that Vitest could not give to a test. */
  otherErrors: string[];
  /** "passed", "failed" or "interrupted". */
  reason: string;
}

export const themeMark = ({ theme }: Pick<StoryRun, "theme">): string =>
  theme ?? "none";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isLength = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Null when the studio did not start this run. Throws for a wrong value. */
export function readStoryRun(text: string | undefined): StoryRun | null {
  if (text === undefined || text === "") return null;
  const value = parseJson(text);
  if (isRecord(value)) {
    const { stories, width, height, theme, report } = value;
    if (
      isTextList(stories) &&
      isLength(width) &&
      isLength(height) &&
      (theme === null || theme === "light" || theme === "dark") &&
      typeof report === "string"
    )
      return { stories, width, height, theme, report };
  }
  throw new Error(
    `${STORY_RUN_VARIABLE} has a wrong value. Only "design-kit review" sets it, so unset it.`,
  );
}

/** Null for a report that this version did not write. */
export function readStoryRunReport(text: string): StoryRunReport | null {
  const value = parseJson(text);
  if (!isRecord(value) || !Array.isArray(value.stories)) return null;
  const { fileErrors, otherErrors, reason } = value;
  const stories = value.stories.map(readTestedStory);
  if (
    !isTextList(fileErrors) ||
    !isTextList(otherErrors) ||
    typeof reason !== "string" ||
    !stories.every((story) => story !== null)
  )
    return null;
  return { stories, fileErrors, otherErrors, reason };
}

function readTestedStory(
  value: unknown,
): StoryRunReport["stories"][number] | null {
  if (!isRecord(value)) return null;
  const { id, state, errors } = value;
  if (typeof id !== "string" || typeof state !== "string") return null;
  return isTextList(errors)
    ? { id, state, errors, applied: readApplied(value.applied) }
    : null;
}

/** Vitest sends it from the browser, so nothing about it is certain. */
export function readApplied(value: unknown): AppliedSettings | null {
  if (!isRecord(value)) return null;
  const { width, height, theme } = value;
  return isLength(width) && isLength(height) ? { width, height, theme } : null;
}
