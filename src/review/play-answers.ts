/**
 * What the story tests say about play functions that failed in a preview. Like
 * `rules.ts`, this reads no file. `story-tests.ts` runs the tests.
 */
import type { ColorScheme } from "../theme/types";
import {
  type CheckIssue,
  STORY_TEST_RUNNING,
  UNCHECKED,
  type VariationKey,
} from "./contract";
import { type Device, type DeviceSize, isThemed } from "./project";
// Only types: the studio imports this file, and `rules.ts` reaches Node modules.
import type { Facts, Review, SavedReview, Stamp } from "./rules";
import { isRecord, own, readIssue } from "./values";

const PLAY = "play";

/** True while the previews still show what the entry is about. */
export const isAboutNow = (
  facts: Pick<Facts, "sources" | "currentLists">,
  id: string,
  { source, lists = [] }: Stamp,
): boolean =>
  source === own(facts.sources, id)?.source &&
  (facts.currentLists === undefined ||
    (lists.length > 0 && lists.every((name) => facts.currentLists?.has(name))));

/**
 * `unknown` means that no test ran as asked. Its text says why, and the failure
 * of the preview stays.
 */
export type PlayAnswer =
  { result: "passed" } | { result: "failed" | "unknown"; text: string };

/** The stories of one item whose test has to run at one size, in one theme. */
export interface PlayTest {
  item: string;
  /** `ItemReview.code`. An answer counts only for this one. */
  code: string;
  /** Paths of the story files and of every file that they load. */
  storyFiles: string[];
  files: string[];
  device: Device;
  size: DeviceSize;
  /** Null when the app has one color scheme, as in a preview. */
  theme: ColorScheme | null;
  stories: { id: string; key: VariationKey }[];
}

/** By variation key. */
export type PlayAnswers = Record<string, PlayAnswer>;

/**
 * The issues of one variation, with the answer in place of a failed play. A test
 * that failed counts until the reviewer runs the checks again, also when a later
 * preview finds nothing.
 */
export function applyAnswer(
  issues: readonly CheckIssue[],
  answer: PlayAnswer | undefined,
): CheckIssue[] {
  if (answer?.result === "failed" && !issues.some(({ rule }) => rule === PLAY))
    return [...issues, { rule: PLAY, text: answer.text }];
  return issues.flatMap((issue): CheckIssue[] => {
    if (issue.rule !== PLAY) return [issue];
    if (!answer) return [{ rule: UNCHECKED, text: STORY_TEST_RUNNING }];
    switch (answer.result) {
      case "passed":
        return [];
      case "failed":
        return [{ rule: PLAY, text: answer.text }];
      case "unknown":
        return [
          { ...issue, text: `${answer.text} The preview says: ${issue.text}` },
        ];
    }
  });
}

/** The picture of the preview then can show what the failed play left. */
export const passedOnlyInTest = (
  issues: readonly CheckIssue[],
  answer: PlayAnswer | undefined,
): boolean =>
  answer?.result === "passed" && issues.some(({ rule }) => rule === PLAY);

export const isTesting = ({ rule, text }: CheckIssue): boolean =>
  rule === UNCHECKED && text === STORY_TEST_RUNNING;

/** Every test that has to run, with one entry for each item, size and theme. */
export function listPlayTests({ facts, review }: Review): PlayTest[] {
  const tests = new Map<string, PlayTest>();
  for (const item of facts.items) {
    const { code, variations } = review(item.id);
    for (const { key, story: slug, device, theme, issues } of variations) {
      const story = item.stories.find((other) => other.slug === slug);
      if (!story || !issues?.some(isTesting)) continue;
      const name = JSON.stringify([item.id, device, theme]);
      const known = tests.get(name);
      const asked = { id: story.id, key };
      if (known) known.stories.push(asked);
      else
        tests.set(name, {
          ...{ item: item.id, code, device },
          storyFiles: [item.file, ...item.otherFiles],
          files: Object.keys(own(facts.sources, item.id)?.files ?? {}),
          size: facts.devices[device],
          theme: isThemed(facts) ? theme : null,
          stories: [asked],
        });
    }
  }
  return [...tests.values()];
}

/** Returns the same saved review when the code is another one now. */
export function saveAnswers(
  { facts, saved, item, review }: Review,
  test: Pick<PlayTest, "item" | "code">,
  answers: PlayAnswers,
): SavedReview {
  const checks = own(saved.checks, test.item);
  if (
    !checks ||
    !item(test.item) ||
    checks.isThemed !== isThemed(facts) ||
    review(test.item).code !== test.code ||
    !isAboutNow(facts, test.item, checks)
  )
    return saved;
  return {
    ...saved,
    checks: {
      ...saved.checks,
      [test.item]: { ...checks, plays: { ...checks.plays, ...answers } },
    },
  };
}

/**
 * The issues of a new report, with the failed play function of an earlier one
 * about the same code. Only its story test or the reviewer can clear that, and
 * not a preview that opens later.
 */
export function keepPlay(
  before: readonly CheckIssue[],
  { issues, isAsked }: { issues: CheckIssue[]; isAsked?: boolean },
): CheckIssue[] {
  const isPlay = ({ rule }: CheckIssue) => rule === PLAY;
  return isAsked || issues.some(isPlay)
    ? issues
    : [...before.filter(isPlay), ...issues];
}

/** A test that passed says the same about the same code, so it stays. */
export function forgetAsked(
  answers: PlayAnswers,
  results: readonly { variation: VariationKey; isAsked?: boolean }[],
): PlayAnswers {
  const asked = new Set<string>(
    results.filter(({ isAsked }) => isAsked).map(({ variation }) => variation),
  );
  return Object.fromEntries(
    Object.entries(answers).filter(
      ([key, { result }]) => result === "passed" || !asked.has(key),
    ),
  );
}

export function readPlayAnswer(value: unknown): PlayAnswer | null {
  if (!isRecord(value)) return null;
  if (value.result === "passed") return { result: "passed" };
  if (value.result !== "failed" && value.result !== "unknown") return null;
  // An issue shows the text, so it has the same limit.
  const issue = readIssue({ rule: PLAY, text: value.text });
  return issue && { result: value.result, text: issue.text };
}
