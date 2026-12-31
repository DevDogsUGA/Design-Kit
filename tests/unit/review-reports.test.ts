import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CheckIssue,
  type ItemReview,
  type StudioAction,
  type ReviewState,
  UNCHECKED,
  type VariationKey,
} from "../../src/review/contract";
import { mergeDevices } from "../../src/review/project";
import type { Outcome } from "../../src/review/ui/data";
import { createReportQueue, issuesOf } from "../../src/review/ui/reports";
import type { ColorScheme } from "../../src/theme/types";

const phone = "plain/phone/light";
const desktop = "plain/desktop/light";
const contrast: CheckIssue = { rule: "contrast", text: "Too pale" };
const play: CheckIssue = { rule: "play", text: "Expected 1" };

/** A server that answers only when the test says so, and a page that reads it. */
function start() {
  let code = "one";
  let decision = "a";
  let colorSchemes: ColorScheme[] = ["light"];
  let revision = 0;
  let approving: ReviewState["approving"] = null;
  let isReachable = true;
  let isOldPreview = false;
  let isStale = false;
  let isForNow = false;
  let storybookRun = 0;
  let listed: VariationKey[] = [];
  const saved = new Map<VariationKey, CheckIssue[]>();
  const sourceNow = () => `${code} ${decision}`;
  const state = (): ReviewState => ({
    revision,
    reviewer: null,
    project: { items: [], devices: mergeDevices(), colorSchemes },
    designs: [],
    decisions: [],
    changes: [],
    comments: [],
    hasAgent: false,
    items: {
      tag: {
        status: "ready",
        ...{ source: sourceNow(), code, earlierMoves: [] },
        uses: [],
        usedBy: [],
        decisions: [],
        changes: [],
        variations: listed.map((key) => ({
          ...{ key, story: "plain", device: "phone", theme: "light" },
          ...{ isApproved: false, issues: saved.has(key) ? [] : null },
        })),
        missing: [],
        approval: null,
        promoted: null,
      } satisfies ItemReview,
    },
    approving,
    problems: [],
  });
  const requests: {
    run: number | undefined;
    results: [VariationKey, ...string[]][];
    asked: VariationKey[];
    answer: () => void;
  }[] = [];
  const failures: (string | null)[] = [];
  const again: VariationKey[] = [];
  /** The ones of `again` that the reviewer asked for. */
  const asked: VariationKey[] = [];
  let refusal: string | null = null;
  function act(action: StudioAction, run?: number): Promise<Outcome> {
    if (action.type !== "report-checks") throw new Error(action.type);
    return new Promise((done) => {
      requests.push({
        run,
        results: action.results.map(({ variation, issues }) => [
          variation,
          ...issues.map(({ rule }) => rule),
        ]),
        asked: action.results
          .filter(({ isAsked }) => isAsked)
          .map(({ variation }) => variation),
        answer() {
          if (!isReachable) {
            done({ ok: false, error: "No answer." });
            return;
          }
          if (isOldPreview) {
            const error = "Storybook started again.";
            done({ ok: false, error, isFromOldPreview: true });
            return;
          }
          revision += 1;
          if (isStale) {
            done({
              ok: false,
              error: "tag.tsx changed.",
              isStale: true,
              ...(isForNow && { isForNow: true }),
              state: state(),
            });
            return;
          }
          const isGone = action.results.some(
            ({ variation }) =>
              !colorSchemes.some((scheme) => variation.endsWith(scheme)),
          );
          const error =
            refusal ??
            (action.source !== sourceNow()
              ? "Tag changed."
              : isGone
                ? "Tag has no such variation."
                : null);
          if (error !== null || approving) {
            done({ ok: false, error: error ?? "Wait.", state: state() });
            return;
          }
          for (const { variation, issues } of action.results)
            saved.set(variation, issues);
          done({ ok: true, state: state() });
        },
      });
    });
  }
  const queue = createReportQueue(act, {
    onFailure: (failure) => failures.push(failure && failure.error),
    onUnsaved(reports) {
      again.push(...reports.map(({ variation }) => variation));
      const byReviewer = reports.filter(({ isAsked }) => isAsked);
      asked.push(...byReviewer.map(({ variation }) => variation));
    },
  });
  const read = () => queue.update(state());
  read();
  const item = { id: "tag", file: "tag.stories.tsx" };
  const add = (issues: CheckIssue[], variation: VariationKey = phone) =>
    queue.add({ item, variation, run: storybookRun, result: { code, issues } });
  /** The reviewer runs the check of the phone again. */
  const rerun = (issues: CheckIssue[]) =>
    queue.add({
      ...{ item, variation: phone, isAsked: true, run: storybookRun },
      result: { code, issues },
    });
  return {
    ...{ queue, requests, failures, again, asked, read, add, rerun, saved },
    async report(issues: CheckIssue[], variation?: VariationKey) {
      add(issues, variation);
      await vi.advanceTimersByTimeAsync(300);
    },
    async answer() {
      requests.at(-1)?.answer();
      await vi.advanceTimersByTimeAsync(0);
    },
    rulesOf: (key: VariationKey) => saved.get(key)?.map(({ rule }) => rule),
    edit(next: string) {
      code = next;
      saved.clear();
      revision += 1;
    },
    decide(next: string) {
      decision = next;
      revision += 1;
    },
    /** The settings of the app have other color schemes. */
    color(next: ColorScheme[]) {
      colorSchemes = next;
      revision += 1;
    },
    approve(isRunning: boolean) {
      approving = isRunning ? { item: "chip", step: "Running" } : null;
      revision += 1;
    },
    /** Something else in the review, such as the end of a command. */
    change: () => (revision += 1),
    refuse: (error: string | null) => (refusal = error),
    connect: (isOn: boolean) => (isReachable = isOn),
    /** Storybook has started again, and the page does not know it yet. */
    restart: (isOld: boolean) => (isOldPreview = isOld),
    stale: (value: boolean) => (isStale = value),
    /** A page still loads a file that changed. */
    staleForNow: (value: boolean) => (isStale = isForNow = value),
    /** The review lists these variations of the item. */
    list(keys: VariationKey[]) {
      listed = keys;
      revision += 1;
    },
    /** The next results come from the previews of another Storybook. */
    openNext: () => (storybookRun += 1),
  };
}

describe("the queue of check results", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("sends every result, also one that looks saved already", async () => {
    const page = start();
    await page.report([contrast]);
    await page.answer();
    page.read();
    // Another studio saves a pass, and this page has not read it yet.
    page.saved.set(phone, []);
    await page.report([contrast]);
    await page.answer();
    expect(page.requests).toHaveLength(2);
    expect(page.rulesOf(phone)).toEqual(["contrast"]);
  });
  it("sends one request at a time, with what came in between", async () => {
    const page = start();
    await page.report([]);
    await page.report([contrast]);
    await page.report([], desktop);
    expect(page.requests).toHaveLength(1);
    await page.answer();
    expect(page.requests[1]?.results).toEqual([[phone, "contrast"], [desktop]]);
  });
  it("keeps the reviewer's request when a preview opens before it is sent", async () => {
    const page = start();
    page.rerun([]);
    await page.report([contrast]);
    expect(page.requests).toMatchObject([
      { results: [[phone, "contrast"]], asked: [phone] },
    ]);
  });
  it("keeps the reviewer's request when it is refused and a preview waits", async () => {
    const page = start();
    page.rerun([]);
    await vi.advanceTimersByTimeAsync(300);
    page.add([contrast]);
    page.decide("b");
    await page.answer();
    expect(page.requests).toHaveLength(2);
    expect(page.requests[1]).toMatchObject({
      ...{ results: [[phone, "contrast"]], asked: [phone] },
    });
  });
  it("keeps the reviewer's request of a result that could not be saved", async () => {
    const page = start();
    page.refuse("Another command is changing the files.");
    page.rerun([play]);
    await vi.advanceTimersByTimeAsync(300);
    await page.answer();
    page.refuse(null);
    await page.report([]);
    expect(page.requests[1]).toMatchObject({
      ...{ results: [[phone, "play"]], asked: [phone] },
    });
  });
  it("keeps a failed play function that a later preview does not have", async () => {
    const page = start();
    page.add([play]);
    await page.report([contrast]);
    expect(page.requests[0]?.results).toEqual([[phone, "play", "contrast"]]);
    await page.answer();
    // A rerun of the reviewer replaces it.
    page.add([play]);
    page.rerun([]);
    await page.report([]);
    expect(page.requests[1]).toMatchObject({
      ...{ results: [[phone]], asked: [phone] },
    });
  });
  it("joins no reports from different runs of Storybook", async () => {
    const page = start();
    page.rerun([play]);
    page.openNext();
    await page.report([]);
    expect(page.requests).toMatchObject([
      { run: 1, results: [[phone]], asked: [] },
    ]);
  });
  it("keeps no old play failure or request when a new run reports during a refusal", async () => {
    const page = start();
    page.rerun([play]);
    await vi.advanceTimersByTimeAsync(300);
    page.openNext();
    page.add([]);
    page.restart(true);
    await page.answer();
    expect(page.requests[1]).toMatchObject({
      run: 1,
      results: [[phone]],
      asked: [],
    });
  });
  it("joins no reports about different code", async () => {
    const page = start();
    page.rerun([play]);
    page.edit("two");
    page.read();
    await page.report([]);
    expect(page.requests).toMatchObject([{ results: [[phone]], asked: [] }]);
  });
  it("runs a check again when a decision changed on the way", async () => {
    const page = start();
    await page.report([contrast]);
    page.decide("b");
    await page.answer();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(page.requests).toHaveLength(1);
    expect(page.again).toEqual([phone]);
    // Nothing failed that the reviewer should know.
    expect(page.failures).toEqual([null]);
  });
  it("sends no result about other code", async () => {
    const page = start();
    await page.report([]);
    page.edit("two");
    await page.answer();
    expect(page.requests).toHaveLength(1);
    expect(page.failures).toEqual([null]);
    expect(page.rulesOf(phone)).toBeUndefined();
  });
  it("drops a result whose color scheme left the app", async () => {
    const page = start();
    page.add([]);
    page.color(["dark"]);
    page.read();
    await vi.advanceTimersByTimeAsync(300);
    expect(page.requests).toEqual([]);
    expect(await page.queue.flush()).toBeNull();
    expect(page.again).toEqual([]);
  });
  it("lets an approval start when a color scheme left on the way", async () => {
    const page = start();
    await page.report([]);
    page.add([], "plain/phone/dark");
    // The page has not read the review again.
    page.color(["dark"]);
    await page.answer();
    await page.answer();
    expect(page.saved.has("plain/phone/dark")).toBe(true);
    expect(page.failures).toEqual([null]);
    expect(await page.queue.flush()).toBeNull();
  });
  it("says why, and repeats nothing, when a page gives no answer", async () => {
    const page = start();
    page.refuse("Storybook did not say which files the preview has loaded.");
    await page.report([]);
    await page.answer();
    page.read();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(page.requests).toHaveLength(1);
    expect(page.again).toEqual([]);
    expect(page.failures).toEqual([
      "Storybook did not say which files the preview has loaded.",
    ]);
  });
  it("runs a check again when Storybook ended while the result waited", async () => {
    const page = start();
    await page.report([]);
    page.restart(true);
    await page.answer();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(page.again).toEqual([phone]);
    expect(page.failures.every((failure) => failure === null)).toBe(true);
  });
  it("runs a check again when the command that held it up has ended", async () => {
    const page = start();
    page.refuse("Another command is changing the files.");
    await page.report([]);
    await page.report([contrast], desktop);
    await page.answer();
    await page.answer();
    page.read();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.again).toEqual([]);
    expect(page.failures.at(-1)).toBe("Another command is changing the files.");
    // Another studio saves a newer failure as soon as the command has ended.
    page.refuse(null);
    page.saved.set(phone, [contrast]);
    page.change();
    page.read();
    expect(page.again).toEqual([phone, desktop]);
    expect(page.failures.at(-1)).toBeNull();
    page.change();
    page.read();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.again).toHaveLength(2);
    expect(page.requests).toHaveLength(2);
    expect(page.rulesOf(phone)).toEqual(["contrast"]);
  });
  it("runs a check again a little later when the server gave no answer", async () => {
    const page = start();
    page.connect(false);
    await page.report([contrast]);
    await page.answer();
    expect(page.failures).toEqual(["No answer."]);
    expect(page.again).toEqual([]);
    page.connect(true);
    await vi.advanceTimersByTimeAsync(6000);
    expect(page.again).toEqual([phone]);
    expect(page.requests).toHaveLength(1);
  });
  it("lets no approval start before such a check has a new result", async () => {
    const page = start();
    const approve = async () => {
      const done = page.queue.flush();
      await page.answer();
      return (await done)?.error ?? null;
    };
    page.refuse("Another command is changing the files.");
    await page.report([contrast]);
    await page.answer();
    expect(await approve()).toBe("Another command is changing the files.");
    page.refuse(null);
    page.change();
    page.read();
    expect(await approve()).toContain("result of tag could not be saved");
    page.add([], desktop);
    expect(await approve()).toContain("runs again");
    page.add([]);
    expect(await approve()).toBeNull();
    expect(page.requests).toHaveLength(3);
    // The new code has no results at all, so the server refuses the approval.
    page.decide("b");
    page.add([]);
    expect(await approve()).toContain("runs again");
    page.edit("two");
    page.read();
    expect(await approve()).toBeNull();
  });
  it("says before an approval whether everything is saved", async () => {
    const page = start();
    const done = vi.fn();
    page.add([contrast]);
    void page.queue.flush().then(done);
    await vi.advanceTimersByTimeAsync(0);
    // A result that comes now must be saved first too.
    page.add([], desktop);
    await page.answer();
    expect(done).not.toHaveBeenCalled();
    await page.answer();
    expect(done).toHaveBeenCalledExactlyOnceWith(null);
    expect(page.rulesOf(phone)).toEqual(["contrast"]);
    page.connect(false);
    page.add([]);
    void page.queue.flush().then(done);
    await page.answer();
    expect(done).toHaveBeenLastCalledWith(
      expect.objectContaining({ error: "No answer." }),
    );
  });
  it("asks for the checks again that an approval interrupted", async () => {
    const page = start();
    // The approval starts while this one is on its way.
    await page.report([]);
    page.approve(true);
    await page.answer();
    await page.report([], desktop);
    expect(page.requests).toHaveLength(1);
    expect(page.again).toEqual([]);
    expect(page.failures.every((failure) => failure === null)).toBe(true);
    // A draft has other code, and perhaps another id.
    page.edit("two");
    page.approve(false);
    page.read();
    expect(page.again).toEqual([phone, desktop]);
    page.read();
    expect(page.again).toHaveLength(2);
  });
  it("waits for a new Storybook run when a check is stale", async () => {
    const page = start();
    page.stale(true);
    await page.report([]);
    await page.answer();
    expect(page.failures).toEqual([null]);
    page.change();
    page.read();
    await page.report([]);
    expect(page.requests).toHaveLength(1);
    expect(page.again).toEqual([]);
    page.stale(false);
    page.queue.updateRun(1);
    expect(page.again).toEqual([phone]);
  });
  it("sends a check again when the refusal is for the moment (B6)", async () => {
    const page = start();
    page.staleForNow(true);
    await page.report([contrast]);
    await page.answer();
    page.staleForNow(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(page.requests).toHaveLength(2);
    await page.answer();
    expect(page.rulesOf(phone)).toEqual(["contrast"]);
    expect(page.again).toEqual([]);
    expect(page.failures.every((error) => error === null)).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.requests).toHaveLength(2);
  });
  it.each(["for the moment", "until a restart that never comes"])(
    "says after 30 seconds that a check is not saved, refused %s (B6)",
    async (name) => {
      const page = start();
      if (name === "for the moment") page.staleForNow(true);
      else page.stale(true);
      await page.report([]);
      for (let second = 0; second < 29; second += 1) {
        await page.answer();
        await vi.advanceTimersByTimeAsync(1000);
      }
      expect(page.failures.every((error) => error === null)).toBe(true);
      for (let second = 0; second < 3; second += 1) {
        await page.answer();
        await vi.advanceTimersByTimeAsync(1000);
      }
      expect(page.failures.at(-1)).toContain("not saved after 30 seconds");
      expect(page.failures.at(-1)).toContain("tag.tsx changed.");
      const { length } = page.requests;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(page.requests).toHaveLength(length);
      // "Run checks" works again.
      page.staleForNow(false);
      page.rerun([]);
      await vi.advanceTimersByTimeAsync(300);
      await page.answer();
      expect(page.rulesOf(phone)).toEqual([]);
      expect(page.failures.at(-1)).toBeNull();
    },
  );
  it("runs a check again when the restart comes after that text (B6)", async () => {
    const page = start();
    page.queue.updateRun(0);
    page.stale(true);
    await page.report([]);
    await page.answer();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(page.failures.at(-1)).toContain("not saved after 30 seconds");
    page.queue.updateRun(1);
    expect(page.again).toEqual([phone]);
    expect(page.failures.at(-1)).toBeNull();
  });
  it("says nothing when a check came from a preview before a restart", async () => {
    const page = start();
    page.restart(true);
    await page.report([]);
    await page.answer();
    expect(page.failures).toEqual([null]);
    // No approval can count on this check.
    expect((await page.queue.flush())?.error).toContain("runs again");
    page.restart(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(page.again).toEqual([phone]);
    page.openNext();
    await page.report([]);
    await page.answer();
    expect(page.rulesOf(phone)).toEqual([]);
    expect(page.failures.every((error) => error === null)).toBe(true);
  });
  it("sends each result with the run of its own preview", async () => {
    const page = start();
    await page.report([]);
    await page.report([], desktop);
    page.openNext();
    page.add([], "plain/tablet/light");
    // Storybook has started again before the first answer.
    await page.answer();
    await page.answer();
    await page.answer();
    expect(page.requests.map(({ run }) => run)).toEqual([0, 0, 1]);
  });
  it("runs such a check again when the page saw the restart before", async () => {
    const page = start();
    page.restart(true);
    page.openNext();
    page.queue.updateRun(1);
    await page.report([]);
    await page.answer();
    page.restart(false);
    await vi.advanceTimersByTimeAsync(6000);
    expect(page.again).toEqual([phone]);
    expect(page.failures.every((error) => error === null)).toBe(true);
  });
});

describe("a run of checks when Storybook starts again", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const tablet = "plain/tablet/light";
  const item = { id: "tag", file: "tag.stories.tsx" };
  const all: VariationKey[] = [phone, desktop, tablet];
  function open() {
    const page = start();
    // The studio says this when it opens.
    page.queue.updateRun(0);
    page.queue.begin(item, all);
    return page;
  }
  /** The first two results are saved, and the last one waits for its answer. */
  async function startRun() {
    const page = open();
    page.add([]);
    await page.report([], desktop);
    await page.answer();
    await page.report([], tablet);
    return page;
  }

  it.each(["the change of a file", "the restart"])(
    "repeats all of it when %s holds up its last result",
    async (cause) => {
      const page = await startRun();
      if (cause === "the restart") page.restart(true);
      else page.stale(true);
      await page.answer();
      page.queue.updateRun(1);
      // The change can have taken back the two results that were saved.
      expect([...new Set(page.again)].sort()).toEqual([...all].sort());
      const { length } = page.again;
      await vi.advanceTimersByTimeAsync(6000);
      expect(page.again).toHaveLength(length);
    },
  );
  it("repeats all of it when a preview has no result yet", async () => {
    const page = open();
    await page.report([]);
    await page.answer();
    page.queue.updateRun(1);
    expect(page.again).toEqual(all);
    // Storybook can start twice after one edit.
    page.queue.updateRun(2);
    expect(page.again).toEqual([...all, ...all]);
  });
  it("also repeats what was checked before the run", async () => {
    const page = open();
    page.list([...all, "strong/phone/light"]);
    page.read();
    await page.report([]);
    page.stale(true);
    await page.answer();
    // The change took back the result of the other story too.
    page.queue.updateRun(1);
    expect([...new Set(page.again)].sort()).toEqual(
      [...all, "strong/phone/light"].sort(),
    );
    expect(page.asked).not.toContain("strong/phone/light");
  });
  it("counts no answer about the run before", async () => {
    const page = await startRun();
    page.queue.updateRun(1);
    page.again.length = 0;
    await page.answer();
    page.openNext();
    page.add([]);
    await page.report([], desktop);
    await page.answer();
    page.queue.updateRun(2);
    expect(page.again).toEqual(all);
  });
  it("repeats nothing of a run whose results are all saved", async () => {
    const page = await startRun();
    await page.answer();
    page.queue.updateRun(1);
    expect(page.again).toEqual([]);
  });
  it("does not wait for a variation that gave no result", async () => {
    const page = open();
    page.add([]);
    await page.report([], desktop);
    await page.answer();
    page.queue.skip(item, tablet);
    page.queue.updateRun(1);
    expect(page.again).toEqual([]);
  });
});

describe("what a finished story says about its checks", () => {
  const finished = {
    report: null,
    failures: [],
    isDocs: false,
    isAxeOff: false,
    isAxeInstalled: true,
  };
  const error = { rule: "error", text: "No such component" };
  it.each([
    ["a report without a finding", { report: [] }, []],
    ["a report with a finding", { report: [contrast] }, ["contrast"]],
    ["no report, with the addon", {}, [UNCHECKED]],
    ["no report, without the addon", { isAxeInstalled: false }, []],
    ["no report, because axe is off", { isAxeOff: true }, []],
    ["a docs page", { isDocs: true }, []],
    // A waiver of "play" must not close the check that axe left open.
    ["a failed play function", { failures: [play] }, ["play", UNCHECKED]],
    [
      "a failed play function and a report",
      { failures: [play], report: [] },
      ["play"],
    ],
    // Nothing can waive it, so the story runs again anyway.
    ["a story that did not render", { failures: [error] }, ["error"]],
  ])("%s", (_, story, rules) => {
    const issues = issuesOf({ ...finished, ...story });
    expect(issues.map(({ rule }) => rule)).toEqual(rules);
  });
});
