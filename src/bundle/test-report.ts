/**
 * Reads the JSON report of a Vitest run, from `vitest run --reporter=json`.
 * Storybook's test plugin puts the id of the story into the `meta` of each test.
 */
import { isAbsolute, relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { isRecord } from "../review/values";
import { BUNDLE_LIMITS, cleanText, type StoryTest } from "./bundle-file";

export type TestReport =
  | {
      ok: true;
      /** One result for each story. An app with two themes tests it twice. */
      tests: StoryTest[];
      /** Test files that did not run, as sentences. */
      problems: string[];
    }
  | { ok: false; error: string };

/** Paths in the messages become relative to `appDir`. */
export function readTestReport(text: string, appDir: string): TestReport {
  let report: unknown;
  try {
    report = JSON.parse(text);
  } catch {
    return { ok: false, error: "It is not valid JSON." };
  }
  if (!isRecord(report) || !Array.isArray(report.testResults))
    return { ok: false, error: "It is not a JSON report of Vitest." };
  const found = new Map<string, StoryTest>();
  const problems: string[] = [];
  for (const file of report.testResults.filter(isRecord)) {
    const tests = Array.isArray(file.assertionResults)
      ? file.assertionResults.filter(isRecord)
      : [];
    for (const { meta, status, failureMessages } of tests) {
      if (!isRecord(meta) || typeof meta.storyId !== "string") continue;
      const next: StoryTest = {
        story: meta.storyId,
        result: resultOf(status),
        errors: Array.isArray(failureMessages)
          ? limit(failureMessages.filter(isText).map(readMessage))
          : [],
      };
      const known = found.get(next.story);
      found.set(next.story, known ? join(known, next) : next);
    }
    if (tests.length === 0 && file.status === "failed") {
      const name = isText(file.name)
        ? pathIn(appDir, file.name)
        : "A test file";
      const message = isText(file.message) ? readMessage(file.message) : "";
      problems.push(`${name} did not run. ${message}`.trim());
    }
  }
  return { ok: true, tests: [...found.values()], problems };
}

const isText = (value: unknown): value is string => typeof value === "string";

function resultOf(status: unknown): StoryTest["result"] {
  return status === "passed" || status === "failed" ? status : "skipped";
}

/** One failure is enough, and one run is enough for "passed". */
const WEIGHT = { failed: 2, passed: 1, skipped: 0 } as const;

function join(a: StoryTest, b: StoryTest): StoryTest {
  return {
    story: a.story,
    result: WEIGHT[a.result] >= WEIGHT[b.result] ? a.result : b.result,
    errors: limit([...a.errors, ...b.errors]),
  };
}

const limit = (errors: readonly string[]): string[] =>
  [...new Set(errors)].slice(0, BUNDLE_LIMITS.errors);

/** The message without colors and without the lines of the stack. */
function readMessage(message: string): string {
  const lines = stripVTControlCharacters(message).split("\n");
  const stack = lines.findIndex((line) => /^\s+at \S/.test(line));
  return cleanText(
    (stack > 0 ? lines.slice(0, stack) : lines).join("\n"),
    BUNDLE_LIMITS.text,
  );
}

function pathIn(appDir: string, file: string): string {
  const path = isAbsolute(file) ? relative(appDir, file) : file;
  return path.replaceAll("\\", "/");
}
