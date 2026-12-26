import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type CheckIssue,
  type ItemReview,
  type ReviewAction,
  type ReviewState,
  UNCHECKED,
  type VariationKey,
} from "../../src/review/contract";
import { mergeDevices } from "../../src/review/project";
import type { Outcome } from "../../src/review/ui/data";
import { createReportQueue, issuesOf } from "../../src/review/ui/reports";

const phone = "plain/phone/light";
const desktop = "plain/desktop/light";
const contrast: CheckIssue = { rule: "contrast", text: "Too pale" };

/** A server that answers only when the test says so, and a page that reads it. */
function start() {
  let source = "one";
  let revision = 0;
  let approving: ReviewState["approving"] = null;
  const saved = new Map<VariationKey, CheckIssue[]>();
  const state = (): ReviewState => ({
    revision,
    reviewer: null,
    project: { items: [], devices: mergeDevices(), colorSchemes: ["light"] },
    designs: [],
    decisions: [],
    changes: [],
    items: {
      tag: {
        status: "ready",
        source,
        code: source,
        uses: [],
        usedBy: [],
        decisions: [],
        changes: [],
        variations: ([desktop, phone] as const).map((key) => ({
          key,
          story: "plain",
          device: key === phone ? "phone" : "desktop",
          theme: "light",
          isApproved: false,
          issues:
            saved.get(key)?.map((issue) => ({ ...issue, isWaived: false })) ??
            null,
        })),
        missing: [],
        approval: null,
      } satisfies ItemReview,
    },
    approving,
    problems: [],
  });
  const requests: { results: [VariationKey, number][]; answer: () => void }[] =
    [];
  const failures: (string | null)[] = [];
  let refusal: string | null = null;
  function act(action: ReviewAction): Promise<Outcome> {
    if (action.type !== "report-checks") throw new Error(action.type);
    return new Promise((done) => {
      requests.push({
        results: action.results.map(({ variation, issues }) => [
          variation,
          issues.length,
        ]),
        answer() {
          revision += 1;
          const error =
            refusal ?? (action.source === source ? null : "Tag changed.");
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
  const queue = createReportQueue(act, (failure) =>
    failures.push(failure && failure.error),
  );
  const again = vi.fn();
  const read = () => queue.update(state());
  read();
  return {
    requests,
    failures,
    again,
    read,
    async report(issues: CheckIssue[], variation: VariationKey = phone) {
      queue.add({ item: "tag", variation, result: { source, issues }, again });
      await vi.advanceTimersByTimeAsync(300);
    },
    async answer() {
      requests.at(-1)?.answer();
      await vi.advanceTimersByTimeAsync(0);
    },
    issuesOf: (key: VariationKey) => saved.get(key)?.length,
    edit(next: string) {
      source = next;
      saved.clear();
    },
    approve: (isRunning: boolean) =>
      (approving = isRunning ? { item: "chip", step: "Running" } : null),
    refuse: (error: string | null) => (refusal = error),
  };
}

describe("the queue of check results", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("sends a failure that repeats while a pass is on its way", async () => {
    const page = start();
    await page.report([contrast]);
    await page.answer();
    page.read();
    await page.report([]);
    await page.report([contrast]);
    expect(page.requests).toHaveLength(2);
    // The page has not read the new state when the next request starts.
    await page.answer();
    await page.answer();
    expect(page.requests.map(({ results }) => results)).toEqual([
      [[phone, 1]],
      [[phone, 0]],
      [[phone, 1]],
    ]);
    expect(page.issuesOf(phone)).toBe(1);
  });
  it("sends one request at a time, with what came in between", async () => {
    const page = start();
    await page.report([]);
    await page.report([contrast]);
    await page.report([], desktop);
    expect(page.requests).toHaveLength(1);
    await page.answer();
    expect(page.requests[1]?.results).toEqual([
      [phone, 1],
      [desktop, 0],
    ]);
  });
  it("sends nothing that the server has", async () => {
    const page = start();
    await page.report([contrast]);
    await page.answer();
    page.read();
    await page.report([contrast]);
    expect(page.requests).toHaveLength(1);
  });
  it("sends a result again when the server lost it", async () => {
    const page = start();
    await page.report([]);
    await page.answer();
    page.edit("two");
    page.read();
    page.edit("one");
    page.read();
    await page.report([]);
    expect(page.requests).toHaveLength(2);
  });
  it("sends a result again after a request that failed", async () => {
    const page = start();
    page.refuse("The review file is locked.");
    await page.report([]);
    await page.answer();
    expect(page.failures).toEqual(["The review file is locked."]);
    page.refuse(null);
    await page.report([]);
    await page.answer();
    expect(page.issuesOf(phone)).toBe(0);
    expect(page.failures.at(-1)).toBeNull();
  });
  it("loads a preview again when the item changed on the way", async () => {
    const page = start();
    await page.report([]);
    page.edit("two");
    await page.answer();
    expect(page.again).toHaveBeenCalledOnce();
    expect(page.failures).toEqual([]);
  });
  it("keeps the reports of an approval until it ends", async () => {
    const page = start();
    page.approve(true);
    page.read();
    await page.report([]);
    expect(page.requests).toHaveLength(0);
    expect(page.again).not.toHaveBeenCalled();
    page.approve(false);
    page.read();
    expect(page.again).toHaveBeenCalledOnce();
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
  const play = { rule: "play", text: "Expected 1" };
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
