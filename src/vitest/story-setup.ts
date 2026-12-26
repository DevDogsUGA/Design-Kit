/**
 * Runs in the browser before the story tests that `design-kit review` starts. It
 * gives each story the size of the studio's preview, skips the stories that
 * nobody asked for, and notes what the story really got.
 */
import { beforeEach, inject, type TestContext } from "vitest";
import { page } from "vitest/browser";
import {
  type AppliedSettings,
  STORY_RUN_KEY,
  type StoryRun,
  THEME_MARK,
} from "./story-run";

declare module "vitest" {
  interface ProvidedContext {
    [STORY_RUN_KEY]: StoryRun;
  }
  interface TaskMeta {
    /** Storybook sets it before it sets the size of the page. */
    storyId?: string;
    designKit?: AppliedSettings;
  }
}

/** Frames until the page must have its new size. */
const MAX_FRAMES = 60;

const run = inject(STORY_RUN_KEY);
const setSize = page.viewport.bind(page);
/** The test whose size Storybook has not set yet. */
let starting: TestContext | null = null;

beforeEach((context) => {
  starting = context;
});

/**
 * Storybook sets the size directly before it runs a story: the one of the story's
 * `viewport` global, or 1200 by 900. A preview in the studio ignores that global.
 * A play function can still set another size later.
 */
page.viewport = async (width, height) => {
  const test = starting;
  starting = null;
  if (!test) return setSize(width, height);
  const { meta } = test.task;
  if (meta.storyId === undefined || !run.stories.includes(meta.storyId))
    test.skip("The studio did not ask for this story.");
  await setSize(run.width, run.height);
  for (let frame = 0; frame < MAX_FRAMES && !hasSize(); frame++)
    await new Promise(requestAnimationFrame);
  meta.designKit = {
    width: innerWidth,
    height: innerHeight,
    theme: readGlobals(test)[THEME_MARK],
  };
};

const hasSize = () => innerWidth === run.width && innerHeight === run.height;

/** Storybook puts the composed story into the context. */
function readGlobals(context: object): Record<string, unknown> {
  const story: unknown = "story" in context ? context.story : null;
  // A composed story is a function with properties.
  if (typeof story !== "function" || !("globals" in story)) return {};
  const { globals } = story;
  return typeof globals === "object" && globals !== null ? { ...globals } : {};
}
