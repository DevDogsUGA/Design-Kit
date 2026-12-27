import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withFilesLock } from "../../src/cli/recover";
import type { DesignKitConfig } from "../../src/core/config";
import { applyAction, parseAction } from "../../src/review/actions";
import { createReviewBook, type ReviewBook } from "../../src/review/book";
import type {
  ApprovalFile,
  CheckIssue,
  VariationKey,
} from "../../src/review/contract";
import { isRunning, takeLock } from "../../src/review/lock";
import {
  listPlayTests,
  type PlayAnswer,
  type PlayAnswers,
  type PlayTest,
  saveAnswers,
} from "../../src/review/play-answers";
import { mergeDevices } from "../../src/review/project";
import {
  createReview,
  EMPTY_REVIEW,
  type Facts,
  type SavedReview,
} from "../../src/review/rules";
import { parseSaved } from "../../src/review/store";
import {
  createStoryTester,
  judgeRun,
  type RunOutcome,
  runPlayTest,
} from "../../src/review/story-tests";
import type { StoryRunReport } from "../../src/vitest/story-run";
import { type Asked, withSeen } from "./review-asked";

const play: CheckIssue = { rule: "play", text: "Expected to be checked" };
const contrast: CheckIssue = { rule: "color-contrast", text: "Too light" };
const running = { rule: "unchecked", text: "The story test is running." };
const phone: VariationKey = "default/phone/light";
const tablet: VariationKey = "default/tablet/light";

const factsOf = (change: Partial<Facts> = {}): Facts => ({
  items: [
    {
      ...{ id: "ui-box", name: "Box", group: "Components", kind: "component" },
      ...{ file: "src/ui/box.stories.tsx", otherFiles: [], status: null },
      stories: [
        { id: "ui-box--default", slug: "default", name: "Default" },
        { id: "ui-box--open", slug: "open", name: "Open" },
      ],
      ...{ isBuilt: true, versions: [] },
    } as unknown as Facts["items"][number],
  ],
  designs: [],
  decisions: [],
  sources: {
    "ui-box": {
      uses: [],
      files: { "src/ui/box.stories.tsx": "1", "src/ui/box.tsx": "1" },
      source: "one",
    },
  },
  approvals: {},
  devices: mergeDevices(),
  colorSchemes: ["light"],
  hasValidDesigns: true,
  blocked: {},
  ...change,
});

interface Found {
  key: VariationKey;
  issues?: CheckIssue[];
  isAsked?: boolean;
}
function report(facts: Facts, found: Found[], saved = EMPTY_REVIEW) {
  const review = createReview(facts, saved);
  const result = applyAction(
    review,
    {
      type: "report-checks",
      item: "ui-box",
      source: review.review("ui-box").source,
      results: found.map(({ key, issues = [play], isAsked }) => ({
        ...{ variation: key, issues },
        ...(isAsked && { isAsked }),
      })),
    },
    { role: "reviewer" },
    1,
  );
  if (!result.ok) throw new Error(result.error);
  return result.saved;
}
function answer(facts: Facts, saved: SavedReview, answers: PlayAnswers) {
  const review = createReview(facts, saved);
  const { code } = review.review("ui-box");
  return saveAnswers(review, { item: "ui-box", code }, answers);
}
const issuesOf = (
  facts: Facts,
  saved: SavedReview,
  key: VariationKey = phone,
) =>
  createReview(facts, saved)
    .review("ui-box")
    .variations.find((variation) => variation.key === key)
    ?.issues?.map(({ rule, text }) => ({ rule, text })) ?? null;
const testsOf = (facts: Facts, saved: SavedReview) =>
  listPlayTests(createReview(facts, saved));

describe("a play function that failed in a preview", () => {
  const facts = factsOf();
  const failed = report(facts, [{ key: phone, issues: [play, contrast] }]);

  it("is open until the story test answers, next to what axe found", () => {
    expect(issuesOf(facts, failed)).toEqual([running, contrast]);
    const { missing } = createReview(facts, failed).review("ui-box");
    expect(missing).toContainEqual({
      step: "checks",
      text: "The story test of Default is running.",
    });
  });
  it.each<[PlayAnswer, CheckIssue[]]>([
    [{ result: "passed" }, [contrast]],
    [
      { result: "failed", text: "Not checked" },
      [{ rule: "play", text: "Not checked" }, contrast],
    ],
    [
      { result: "unknown", text: "No test." },
      [
        {
          rule: "play",
          text: "No test. The preview says: Expected to be checked",
        },
        contrast,
      ],
    ],
  ])("after the answer %o", (given, issues) => {
    const saved = answer(facts, failed, { [phone]: given });
    expect(issuesOf(facts, saved)).toEqual(issues);
    expect(testsOf(facts, saved)).toEqual([]);
  });
  it("is noted when only its story test passed, as the preview can differ", () => {
    const noted = (saved: SavedReview) =>
      createReview(facts, saved)
        .review("ui-box")
        .variations.filter(({ passedOnlyInTest }) => passedOnlyInTest)
        .map(({ key }) => key);
    const answers = (given: PlayAnswer) =>
      noted(answer(facts, failed, { [phone]: given }));
    expect(noted(failed)).toEqual([]);
    expect(answers({ result: "passed" })).toEqual([phone]);
    expect(answers({ result: "failed", text: "x" })).toEqual([]);
    expect(answers({ result: "unknown", text: "x" })).toEqual([]);
  });
  it("needs no test when it passed, or when only axe found something", () => {
    expect(testsOf(facts, report(facts, [{ key: phone, issues: [] }]))).toEqual(
      [],
    );
    const saved = report(facts, [{ key: phone, issues: [contrast] }]);
    expect(testsOf(facts, saved)).toEqual([]);
  });
  it("shares one run with the stories of the same size and theme", () => {
    const saved = report(facts, [
      { key: phone },
      { key: "open/phone/light" },
      { key: tablet },
    ]);
    expect(testsOf(facts, saved)).toMatchObject([
      { device: "tablet", stories: [{ id: "ui-box--default", key: tablet }] },
      {
        device: "phone",
        size: { width: 375, height: 812 },
        theme: null,
        stories: [{ key: phone }, { key: "open/phone/light" }],
      },
    ]);
  });
  it("asks for a theme only in an app that has two", () => {
    const both = factsOf({ colorSchemes: ["light", "dark"] });
    const saved = report(both, [{ key: "default/phone/dark" }]);
    expect(testsOf(both, saved)).toMatchObject([{ theme: "dark" }]);
  });
  it("has no answer from other code or from another size", () => {
    const passed = answer(facts, failed, { [phone]: { result: "passed" } });
    const edited = factsOf({
      sources: { "ui-box": { uses: [], files: {}, source: "two" } },
    });
    expect(issuesOf(edited, passed)).toBeNull();
    const again = report(edited, [{ key: phone }], passed);
    expect(issuesOf(edited, again)).toEqual([running]);
    // The run read the code of before.
    const { code } = createReview(facts, failed).review("ui-box");
    const late = saveAnswers(
      createReview(edited, again),
      { item: "ui-box", code },
      { [phone]: { result: "passed" } },
    );
    expect(issuesOf(edited, late)).toEqual([running]);
    const small = factsOf({
      devices: mergeDevices({ phone: { width: 320, height: 600 } }),
    });
    const resized = report(small, [{ key: phone }], passed);
    expect(issuesOf(small, resized)).toEqual([running]);
  });
  it("keeps its answer when a preview only opens again", () => {
    for (const result of ["passed", "failed"] as const) {
      const given = { result, text: "x" } as PlayAnswer;
      const saved = answer(facts, failed, { [phone]: given });
      const opened = report(facts, [{ key: phone }], saved);
      expect(testsOf(facts, opened)).toEqual([]);
    }
  });
  it("stays failed after a later preview that finds nothing", () => {
    const text = "Failed in the test";
    const saved = answer(facts, failed, {
      [phone]: { result: "failed", text },
    });
    const opened = report(facts, [{ key: phone, issues: [] }], saved);
    expect(issuesOf(facts, opened)).toEqual([{ rule: "play", text }]);
    const asked = [{ key: phone, issues: [], isAsked: true }];
    expect(issuesOf(facts, report(facts, asked, opened))).toEqual([]);
  });
  it("stays open after a later preview that finds only something else", () => {
    const later = report(facts, [{ key: phone, issues: [contrast] }], failed);
    expect(issuesOf(facts, later)).toEqual([running, contrast]);
    expect(testsOf(facts, later)).toHaveLength(1);
    const opened = report(facts, [{ key: phone, issues: [] }], later);
    expect(issuesOf(facts, opened)).toEqual([running]);
    const passed = answer(facts, opened, { [phone]: { result: "passed" } });
    expect(issuesOf(facts, passed)).toEqual([]);
    const asked = [{ key: phone, issues: [], isAsked: true }];
    const repaired = report(facts, asked, opened);
    expect(issuesOf(facts, repaired)).toEqual([]);
    expect(testsOf(facts, repaired)).toEqual([]);
  });
  it("stays failed without an answer after a later preview that finds nothing", () => {
    const saved = answer(facts, failed, {
      [phone]: { result: "unknown", text: "No test." },
    });
    const opened = report(facts, [{ key: phone, issues: [] }], saved);
    expect(issuesOf(facts, opened)).toEqual([
      { rule: "play", text: `No test. The preview says: ${play.text}` },
    ]);
    const asked = [{ key: phone, issues: [], isAsked: true }];
    expect(issuesOf(facts, report(facts, asked, opened))).toEqual([]);
  });
  it("is not kept for other code or for another size", () => {
    const clean = [{ key: phone, issues: [] }];
    const edited = factsOf({
      sources: { "ui-box": { uses: [], files: {}, source: "two" } },
    });
    expect(issuesOf(edited, report(edited, clean, failed))).toEqual([]);
    const small = factsOf({
      devices: mergeDevices({ phone: { width: 320, height: 600 } }),
    });
    expect(issuesOf(small, report(small, clean, failed))).toEqual([]);
  });
  it("is not cleared by a check from before a second color scheme", () => {
    const key: VariationKey = "default/phone/dark";
    const dark = factsOf({ colorSchemes: ["dark"] });
    const { source } = createReview(dark, EMPTY_REVIEW).review("ui-box");
    const both = factsOf({ colorSchemes: ["light", "dark"] });
    const saved = answer(both, report(both, [{ key }]), {
      [key]: { result: "failed", text: "Failed in the test" },
    });
    const late = applyAction(
      createReview(both, saved),
      {
        ...{ type: "report-checks", item: "ui-box", source },
        results: [{ variation: key, issues: [], isAsked: true }],
      },
      { role: "reviewer" },
      1,
    );
    expect(late).toMatchObject({ ok: false });
  });
  it("is tested again when the app gets a second color scheme", () => {
    const key: VariationKey = "default/phone/dark";
    const dark = factsOf({ colorSchemes: ["dark"] });
    const saved = answer(dark, report(dark, [{ key }]), {
      [key]: { result: "passed" },
    });
    expect(issuesOf(dark, saved, key)).toEqual([]);
    const both = factsOf({ colorSchemes: ["light", "dark"] });
    expect(issuesOf(both, saved, key)).toBeNull();
    // A test that began before the change says nothing about the new theme.
    const { code } = createReview(dark, saved).review("ui-box");
    const late = saveAnswers(
      createReview(both, saved),
      { item: "ui-box", code },
      { [key]: { result: "passed" } },
    );
    const again = report(both, [{ key }], late);
    expect(issuesOf(both, again, key)).toEqual([running]);
    expect(testsOf(both, again)).toMatchObject([{ theme: "dark" }]);
  });
  it("is tested again when the reviewer runs a check that did not pass", () => {
    const answered = answer(facts, failed, {
      [phone]: { result: "unknown", text: "x" },
      [tablet]: { result: "passed" },
    });
    const saved = report(
      facts,
      [
        { key: phone, isAsked: true },
        { key: tablet, isAsked: true },
      ],
      answered,
    );
    expect(issuesOf(facts, saved)).toEqual([running]);
    expect(issuesOf(facts, saved, tablet)).toEqual([]);
  });
  it("ends an approval only when the test fails too", () => {
    const approval: ApprovalFile = {
      ...{ schemaVersion: 1, item: "ui-box", name: "Box", proposedBy: "Ada" },
      approvedAt: "2026-01-10T10:00:00.000Z",
      ...{ decisions: [], waived: [], devices: mergeDevices() },
      variations: ["default", "open"].flatMap((story) =>
        (["desktop", "tablet", "phone"] as const).map(
          (device): VariationKey => `${story}/${device}/light`,
        ),
      ),
      files: facts.sources["ui-box"]!.files,
    };
    const approved = factsOf({ approvals: { "ui-box": approval } });
    const statusOf = (saved: SavedReview) =>
      createReview(approved, saved).review("ui-box").status;
    const saved = report(approved, [{ key: phone }]);
    expect(statusOf(saved)).toBe("approved");
    const text = { result: "failed", text: "x" } as const;
    expect(statusOf(answer(approved, saved, { [phone]: text }))).toBe("ready");
  });
  it("keeps the answers in the saved review, and does without wrong ones", () => {
    const saved = answer(facts, failed, { [phone]: { result: "passed" } });
    const text = JSON.stringify({ schemaVersion: 1, ...saved });
    expect(parseSaved(text)?.checks).toEqual(saved.checks);
    const wrong = parseSaved(text.replace('"passed"', '"fine"'));
    expect(wrong && issuesOf(facts, wrong)).toEqual([running, contrast]);
  });
  it("reads from a request whether the reviewer asked", () => {
    const body = (isAsked: unknown) =>
      parseAction({
        ...{ type: "report-checks", item: "ui-box", source: "s" },
        results: [{ variation: phone, issues: [], isAsked }],
      });
    expect(body(true)).toMatchObject({
      action: { results: [{ isAsked: true }] },
    });
    expect(body("yes")).toEqual({
      ok: true,
      action: {
        ...{ type: "report-checks", item: "ui-box", source: "s" },
        results: [{ variation: phone, issues: [] }],
      },
    });
  });
});

const box: PlayTest = {
  ...{ item: "ui-box", code: "c", device: "phone", theme: "dark" },
  storyFiles: ["src/ui/box.stories.tsx"],
  files: ["src/ui/box.stories.tsx", "src/ui/box.tsx"],
  size: { width: 375, height: 812 },
  stories: [{ id: "ui-box--default", key: phone }],
};

describe("what a run of the story tests says", () => {
  type Story = StoryRunReport["stories"][number];
  const good: Story = {
    ...{ id: "ui-box--default", state: "passed", errors: [] },
    applied: { width: 375, height: 812, theme: "dark" },
  };
  const ended = (
    story: Partial<Story> | null,
    change: Partial<StoryRunReport> = {},
    status = 0,
  ): RunOutcome => ({
    ...{ kind: "ended", status },
    report: {
      stories: story ? [{ ...good, ...story }] : [],
      ...{ fileErrors: [], otherErrors: [], reason: "passed" },
      ...change,
    },
  });
  const judge = (outcome: RunOutcome, test = box) =>
    judgeRun(outcome, test)[phone];

  it("passes a story that ran as asked", () => {
    expect(judge(ended({}))).toEqual({ result: "passed" });
  });
  it("fails with the text of the test, without Storybook's link and colors", () => {
    const text =
      "\n\u001B[34mClick to debug the error directly in Storybook: http://localhost:6006/?path=/story/x\u001B[39m\n\n\u001B[2mexpect(\u001B[22mbox).toBeChecked()";
    const outcome = ended({ state: "failed", errors: [text] }, {}, 1);
    expect(judge(outcome)).toEqual({
      result: "failed",
      text: "expect(box).toBeChecked()",
    });
  });
  it.each<[string, RunOutcome, string]>([
    ["no command", { kind: "not-started", error: "ENOENT" }, "ENOENT"],
    ["a run without an end", { kind: "timeout" }, "within 3 minutes"],
    [
      "an old config",
      { kind: "ended", report: null, status: 0 },
      "createStorybookTestProject",
    ],
    ["no test", ended(null), "no test for this story"],
    ["a test of another story", ended({ id: "ui-box--open" }), "no test"],
    ["a skipped story", ended({ state: "skipped" }), "skipped"],
    ["a story that never ended", ended({ state: "pending" }), "before the end"],
    ["a run that was cut off", ended({}, { reason: "interrupted" }), "before"],
    ["no measurement", ended({ applied: null }), "did not start"],
    [
      "another size",
      ended({ applied: { width: 1200, height: 900, theme: "dark" } }),
      "1200 by 900 pixels",
    ],
    [
      "another theme",
      ended({ applied: { width: 375, height: 812, theme: "light" } }),
      "dark theme",
    ],
    [
      "a story file with an error",
      ended(null, { fileErrors: ["No box.tsx"] }, 1),
      "No box.tsx",
    ],
    [
      "an error outside of the tests",
      ended({}, { otherErrors: ["Late error"] }, 1),
      "Late error",
    ],
    ["another error of Vitest", ended({}, {}, 1), "ended with an error"],
  ])("does not pass a story after %s", (_, outcome, text) => {
    const found = judge(outcome);
    expect(found).toMatchObject({ result: "unknown" });
    expect(found).toHaveProperty("text", expect.stringContaining(text));
    expect(found).toHaveProperty(
      "text",
      expect.stringMatching(/^The story test gave no answer\. /),
    );
  });
  it("fails a story at another size as no answer, too", () => {
    const applied = { width: 1200, height: 900, theme: "dark" };
    expect(judge(ended({ state: "failed", applied }, {}, 1))).toMatchObject({
      result: "unknown",
    });
  });
  it("passes a story next to another one that failed", () => {
    const outcome = ended({}, {}, 1);
    if (outcome.kind !== "ended" || !outcome.report) throw new Error();
    outcome.report.stories.push({
      ...good,
      id: "ui-box--open",
      state: "failed",
    });
    expect(judge(outcome)).toEqual({ result: "passed" });
  });
});

let folder: string;
let app: string;
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(app, path)), { recursive: true });
  writeFileSync(join(app, path), text);
};
const wait = (test: () => boolean) =>
  vi.waitFor(() => expect(test()).toBe(true), { timeout: 5000, interval: 10 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "design-kit-plays-"));
  app = folder;
  write("design-kit.json", "{}");
  write("src/ui/box.tsx", "1");
  write("src/ui/box.stories.tsx", "1");
});
afterEach(() => {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
});

/** A run that ends when the test says so, or when it is stopped. */
function fakeRuns() {
  const runs: {
    test: PlayTest;
    signal: AbortSignal;
    end: (answers?: PlayAnswers) => void;
  }[] = [];
  const run = (_: string, test: PlayTest, signal: AbortSignal) =>
    new Promise<PlayAnswers | null>((resolve) => {
      signal.addEventListener("abort", () => resolve(null));
      runs.push({
        ...{ test, signal },
        end: (answers = { [phone]: { result: "passed" } }) => resolve(answers),
      });
    });
  return { runs, run };
}

describe("the story tests of a studio", () => {
  let close: () => Promise<void>;
  const start = ({
    confirm = () => Promise.resolve(true),
    gatherMs = 50,
  } = {}) => {
    const { runs, run } = fakeRuns();
    const saved: PlayAnswers[] = [];
    const tester = createStoryTester({
      ...{ appDir: app, confirm, run, gatherMs },
      save: (test, answers) => {
        saved.push(answers);
        tester.update(rest.filter((other) => other !== test));
        return Promise.resolve(true);
      },
    });
    let rest: PlayTest[] = [];
    ({ close } = tester);
    return {
      ...{ runs, saved },
      update(tests: PlayTest[]) {
        rest = tests;
        tester.update(tests);
      },
    };
  };
  afterEach(() => close());

  it("run one at a time, and wait for more failures first", async () => {
    const { runs, saved, update } = start();
    const wide: PlayTest = { ...box, device: "desktop" };
    update([box]);
    await pause(20);
    const both = { ...box, stories: [...box.stories, ...box.stories] };
    update([both, wide]);
    await wait(() => runs.length === 1);
    expect(runs[0]?.test).toBe(both);
    await pause(100);
    expect(runs).toHaveLength(1);
    runs[0]?.end();
    await wait(() => runs.length === 2);
    expect(runs[1]?.test).toBe(wide);
    runs[1]?.end();
    await wait(() => saved.length === 2);
  });
  it("follow each other without another wait", async () => {
    const { runs, update } = start({ gatherMs: 600 });
    update([box, { ...box, device: "desktop" }]);
    await wait(() => runs.length === 1);
    runs[0]?.end();
    await pause(300);
    expect(runs).toHaveLength(2);
  });
  it("stop when the review does not need them any more", async () => {
    const { runs, saved, update } = start();
    update([box]);
    await wait(() => runs.length === 1);
    update([{ ...box, stories: [...box.stories] }]);
    expect(runs[0]?.signal.aborted).toBe(false);
    update([{ ...box, code: "new" }]);
    expect(runs[0]?.signal.aborted).toBe(true);
    await wait(() => runs.length === 2);
    expect(runs[1]?.test.code).toBe("new");
    expect(saved).toEqual([]);
  });
  it("drop their answer after an edit, also one that was taken back", async () => {
    const { runs, saved, update } = start();
    update([box]);
    await wait(() => runs.length === 1);
    write("src/ui/box.tsx", "22");
    await wait(() => runs[0]?.signal.aborted === true);
    write("src/ui/box.tsx", "1");
    await wait(() => runs.length === 2);
    expect(saved).toEqual([]);
    // The same content is no edit.
    write("src/ui/box.tsx", "1");
    await pause(250);
    expect(runs[1]?.signal.aborted).toBe(false);
    // The last look comes after the end of the run.
    write("src/ui/box.stories.tsx", "2");
    runs[1]?.end();
    await wait(() => runs.length === 3);
    expect(saved).toEqual([]);
  });
  it("do not start for code that is gone", async () => {
    let isCurrent = false;
    const { runs, update } = start({
      confirm: () => Promise.resolve(isCurrent),
    });
    update([box]);
    await pause(200);
    expect(runs).toEqual([]);
    isCurrent = true;
    await wait(() => runs.length === 1);
  });
  it("end before a command changes files, and wait for its end", async () => {
    const { runs, saved, update } = start();
    update([box]);
    await wait(() => runs.length === 1);
    await withFilesLock(app, "promote", async (recovery) => {
      expect(recovery).toEqual([]);
      expect(runs[0]?.signal.aborted).toBe(true);
      expect(existsSync(join(app, ".design-kit/story-test-lock"))).toBe(false);
      await pause(1300);
      expect(runs).toHaveLength(1);
    });
    await wait(() => runs.length === 2);
    runs[1]?.end();
    await wait(() => saved.length === 1);
  });
  it("let a command continue that began while they read the app again", async () => {
    // In the studio, that read waits for the end of a withdrawal.
    let isFree = false;
    const { runs, update } = start({
      confirm: async () => {
        await wait(() => isFree);
        return true;
      },
    });
    update([box]);
    await wait(() => existsSync(join(app, ".design-kit/story-test-lock")));
    // The time of day can jump while the computer sets its clock.
    const begin = performance.now();
    await withFilesLock(app, "review", async (recovery) => {
      expect(recovery).toEqual([]);
      expect(performance.now() - begin).toBeLessThan(2000);
    });
    expect(runs).toEqual([]);
    isFree = true;
    await wait(() => runs.length === 1);
  });
  it("wait for the ones of another studio", async () => {
    mkdirSync(join(app, ".design-kit"), { recursive: true });
    const lock = await takeLock(join(app, ".design-kit/story-test-lock"));
    const { runs, update } = start();
    update([box]);
    await pause(200);
    expect(runs).toEqual([]);
    await lock?.release();
    await wait(() => runs.length === 1);
  });
  it("end with the studio", async () => {
    const { runs, saved, update } = start();
    update([box]);
    await wait(() => runs.length === 1);
    await close();
    expect(runs[0]?.signal.aborted).toBe(true);
    update([box]);
    await pause(100);
    expect(runs).toHaveLength(1);
    expect(saved).toEqual([]);
  });
});

// The fake program is a shell script.
describe.skipIf(process.platform === "win32")("one run of Vitest", () => {
  const install = (script: string) => {
    write("package.json", '{"packageManager":"npm@11.0.0"}');
    write("package-lock.json", "{}");
    write("vitest.config.ts", "export default {};");
    write("node_modules/.bin/vitest", `#!/bin/sh\n${script}\n`);
    chmodSync(join(app, "node_modules/.bin/vitest"), 0o755);
  };
  const run = (signal = new AbortController().signal) =>
    runPlayTest(app, box, signal);

  it("gets the size, the theme and the stories", async () => {
    install(`echo "$DESIGN_KIT_STORY_RUN" > ${app}/asked; echo "$@" > args`);
    expect(await run()).toMatchObject({
      [phone]: { result: "unknown", text: expect.stringContaining("config") },
    });
    expect(JSON.parse(readFileSync(join(app, "asked"), "utf8"))).toMatchObject({
      ...{ stories: ["ui-box--default"], width: 375, height: 812 },
      theme: "dark",
    });
    expect(readFileSync(join(app, "args"), "utf8")).toContain(
      `run ${join(app, "src/ui/box.stories.tsx")} --root ${app}`,
    );
  });
  it("starts again when Vite replaced a file that the browser needs", async () => {
    install(
      `echo x >> ${app}/runs; echo "Failed to fetch dynamically imported module"; exit 1`,
    );
    await run();
    expect(readFileSync(join(app, "runs"), "utf8")).toBe("x\nx\n");
  });
  it("ends with every process that it started", async () => {
    install(`sleep 60 & echo $! > ${app}/child; wait`);
    const stop = new AbortController();
    const running = run(stop.signal);
    await wait(() => existsSync(join(app, "child")));
    await pause(50);
    const child = Number(readFileSync(join(app, "child"), "utf8"));
    expect(isRunning(child)).toBe(true);
    stop.abort();
    expect(await running).toBeNull();
    await wait(() => !isRunning(child));
  });
});

describe("a review with story tests", () => {
  const config: DesignKitConfig = {
    ...{ schemaVersion: 1, kitVersion: "0.4.1", framework: "vite" },
    colorSchemes: ["light"],
    paths: {
      ...{ draft: "src/draft", ui: "src/ui", components: "src/components" },
      ...{ routes: "src/routes", hooks: "src/hooks", theme: "src/app.css" },
      foundations: "src/design",
    },
  };
  let book: ReviewBook;
  afterEach(() => book.close());
  const open = () => {
    const { runs, run } = fakeRuns();
    write("design-kit.json", JSON.stringify(config));
    write("src/app.css", "");
    write("src/ui/box.tsx", "export const Box = () => null;");
    write("src/ui/box.stories.tsx", 'import { Box } from "./box";');
    book = createReviewBook({
      ...{ appDir: app, config, storyTests: { run, gatherMs: 20 } },
      readIndex: () =>
        Promise.resolve({
          entries: {
            "ui-box--default": {
              ...{ id: "ui-box--default", type: "story", title: "ui/Box" },
              ...{ name: "Default", tags: [] },
              importPath: "./src/ui/box.stories.tsx",
            },
          },
        }),
    });
    return runs;
  };
  const act = async (action: Asked) => {
    const state = await book.readState();
    const result = await book.act(withSeen(action, state), {
      role: "reviewer",
    });
    if (!result.ok) throw new Error(result.error);
  };
  const send = (issues: CheckIssue[]) =>
    act({
      ...{ type: "report-checks", item: "ui-box" },
      results: [{ variation: phone, issues }],
    });
  const fail = () => send([play]);
  const readIssues = async (actor?: Parameters<ReviewBook["readState"]>[0]) =>
    (await book.readState(actor)).items["ui-box"]?.variations.find(
      ({ key }) => key === phone,
    )?.issues;

  it("shows the answer to the reviewer and to agents", async () => {
    const runs = open();
    await fail();
    expect(await readIssues()).toMatchObject([running]);
    await wait(() => runs.length === 1);
    expect(runs[0]?.test).toMatchObject({
      stories: [{ id: "ui-box--default", key: phone }],
      files: expect.arrayContaining(["src/ui/box.tsx"]) as string[],
    });
    runs[0]?.end({ [phone]: { result: "failed", text: "Not checked" } });
    await vi.waitFor(async () => {
      for (const actor of [{ role: "reviewer" }, { role: "agent", name: "a" }])
        expect(
          await readIssues(actor as Parameters<ReviewBook["readState"]>[0]),
        ).toMatchObject([{ rule: "play", text: "Not checked" }]);
    });
    await pause(100);
    expect(runs).toHaveLength(1);
  });
  it("finishes the test when a preview opens during the run", async () => {
    const runs = open();
    await fail();
    await wait(() => runs.length === 1);
    await send([]);
    expect(await readIssues()).toMatchObject([running]);
    expect(runs[0]?.signal.aborted).toBe(false);
    runs[0]?.end({ [phone]: { result: "failed", text: "Not checked" } });
    await vi.waitFor(async () =>
      expect(await readIssues()).toMatchObject([
        { rule: "play", text: "Not checked" },
      ]),
    );
    expect(runs).toHaveLength(1);
  });
  it("tests again after an edit during the run", async () => {
    const runs = open();
    await fail();
    await wait(() => runs.length === 1);
    write("src/ui/box.tsx", "export const Box = () => 1;");
    await wait(() => runs[0]?.signal.aborted === true);
    // The preview of the new code has not reported yet.
    expect(await readIssues()).toBeNull();
    await fail();
    await wait(() => runs.length === 2);
    runs[1]?.end();
    await vi.waitFor(async () => expect(await readIssues()).toEqual([]));
  });
  it.each([
    ["the theme", "src/app.css", ".box { color: blue; }"],
    ["another package", "../../packages/sdk/box.css", ".box { margin: 1px; }"],
  ])("stops after an edit in %s that reaches it", async (_, file, css) => {
    mkdirSync(join(folder, ".git"));
    const real = join(folder, "apps/web");
    mkdirSync(real, { recursive: true });
    // Paths with `../` start at the real folder of the app.
    app = join(folder, "link");
    symlinkSync(real, app, "junction");
    const runs = open();
    write("src/ui/box.tsx", 'export const Box = () => <i className="box" />;');
    writeFileSync(
      join(real, "src/app.css"),
      '@import "../../../packages/sdk/box.css";\n.box { color: red; }',
    );
    mkdirSync(join(folder, "packages/sdk"), { recursive: true });
    writeFileSync(join(folder, "packages/sdk/package.json"), "{}");
    writeFileSync(join(folder, "packages/sdk/box.css"), ".box { margin: 0; }");
    await fail();
    await wait(() => runs.length === 1);
    expect(runs[0]?.test.files).toEqual(
      expect.arrayContaining(["src/app.css", "../../packages/sdk/box.css"]),
    );
    writeFileSync(join(real, file), css);
    await wait(() => runs[0]?.signal.aborted === true);
    expect(await readIssues()).toBeNull();
  });
  it("saves no answer when a sheet begins to reach it during the run", async () => {
    const runs = open();
    write("src/ui/box.tsx", 'export const Box = () => <i className="box" />;');
    write("src/app.css", '@import "./extra.css";\n.box { color: red; }');
    write("src/extra.css", "@theme { --color-unused: red; }");
    await fail();
    await wait(() => runs.length === 1);
    // Nothing in this sheet counts for the item yet, so the run does not watch it.
    expect(runs[0]?.test.files).not.toContain("src/extra.css");
    write("src/extra.css", ".box { margin: 1px; }");
    runs[0]?.end();
    await pause(100);
    expect(await readIssues()).toBeNull();
    await fail();
    await wait(() => runs.length === 2);
    expect(runs[1]?.test.files).toContain("src/extra.css");
    expect(await readIssues()).toMatchObject([running]);
  });
  it("continues after a restart", async () => {
    open();
    await fail();
    await book.close();
    const runs = open();
    await book.readState();
    await wait(() => runs.length === 1);
  });
});
