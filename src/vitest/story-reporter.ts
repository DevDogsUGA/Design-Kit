/** The Node part of a run of the story tests for `design-kit review`. */
import { renameSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { SerializedError } from "vitest";
import type { Reporter, TestModule, VitestPluginContext } from "vitest/node";
import {
  readApplied,
  STORY_RUN_KEY,
  type StoryRun,
  type StoryRunReport,
  THEME_MARK,
  themeMark,
} from "./story-run";

/** `tsdown` puts it next to this file's chunk. */
const SETUP_FILE = "./vitest-story-setup.js";
/**
 * Where Storybook's test plugin looks for the settings of a run. Without axe, a
 * failed test means that the story or its play function failed.
 */
const STORYBOOK_RUN_KEY = "storybook/test-provided";

/** Options for Storybook's test plugin. */
export const storybookOptionsOf = (run: StoryRun) => ({
  initialGlobals: {
    ...(run.theme !== null && { theme: run.theme }),
    [THEME_MARK]: themeMark(run),
  },
});

/** Options for the Vitest project. */
export const testOptionsOf = (run: StoryRun) => ({
  setupFiles: [fileURLToPath(new URL(SETUP_FILE, import.meta.url))],
  provide: { [STORY_RUN_KEY]: run, [STORYBOOK_RUN_KEY]: { a11y: false } },
});

/** Writes a `StoryRunReport` when the run ends. */
export function storyRunPlugin({ report: file }: StoryRun) {
  const reporter: Reporter = {
    onTestRunEnd(modules, otherErrors, reason) {
      const report = describeRun(modules, otherErrors, reason);
      // The studio never sees a part of the file.
      writeFileSync(`${file}.tmp`, JSON.stringify(report));
      renameSync(`${file}.tmp`, file);
    },
  };
  return {
    name: "design-kit:story-run",
    configureVitest({ vitest }: VitestPluginContext) {
      const { reporters } = vitest.config;
      if (!reporters.includes(reporter)) reporters.push(reporter);
    },
  };
}

const textOf = ({ message }: SerializedError) => message;

function describeRun(
  modules: readonly TestModule[],
  otherErrors: readonly SerializedError[],
  reason: string,
): StoryRunReport {
  return {
    stories: modules.flatMap((module) =>
      [...module.children.allTests()].flatMap((test) => {
        const { storyId, designKit } = test.meta();
        if (storyId === undefined) return [];
        const { state, errors = [] } = test.result();
        return [
          {
            id: storyId,
            state,
            errors: errors.map(textOf),
            applied: readApplied(designKit),
          },
        ];
      }),
    ),
    fileErrors: modules.flatMap((module) => module.errors().map(textOf)),
    otherErrors: otherErrors.map(textOf),
    reason,
  };
}
