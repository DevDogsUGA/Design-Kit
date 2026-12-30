import { describe, expect, it } from "vitest";
import {
  type Actor,
  affectedItems,
  applyAction,
  type BookAction,
  keepApproval,
  refuseActor,
  renameItem,
  type SavedAction,
} from "../../src/review/actions";
import type {
  ApprovalFile,
  Choice,
  Decision,
  VariationKey,
} from "../../src/review/contract";
import { questionOf } from "../../src/review/choices";
import { FILE_EDIT, recordEvents, seenNow } from "../../src/review/events";
import { createGraph } from "../../src/review/graph";
import type { ItemVersion, ReviewItem } from "../../src/review/items";
import { mergeDevices } from "../../src/review/project";
import {
  listPlayTests,
  type PlayAnswer,
  saveAnswers,
} from "../../src/review/play-answers";
import {
  createReview,
  describeReview,
  EMPTY_REVIEW,
  type Facts,
  noteThemes,
  recordApproval,
  type Review,
  type SavedReview,
  statusOf,
} from "../../src/review/rules";
import { type Asked, withSeen } from "./review-asked";

type AskedAction = Asked<SavedAction>;
const NOW = Date.parse("2026-01-10T12:00:00.000Z");
const reviewer: Actor = { role: "reviewer" };
const agent: Actor = { role: "agent", name: "Codex" };

const item = (
  id: string,
  name: string,
  change: Partial<ReviewItem> = {},
): ReviewItem => ({
  id,
  name,
  group: "Components",
  kind: "component",
  file: `src/${id}.stories.tsx`,
  status: "proposed",
  stories: [{ id: `${id}--default`, slug: "default", name: "Default" }],
  otherFiles: [],
  isBuilt: true,
  versions: [],
  ...change,
});
const banner: Decision = {
  id: "banner",
  name: "Banner",
  items: ["card"],
  options: { orbit: "Red banner", field: "Green ticket", broad: "Blue block" },
};
/** Button is in Card, and Card is in Page. */
const facts = (change: Partial<Facts> = {}): Facts => ({
  items: [item("button", "Button"), item("card", "Card"), item("page", "Page")],
  designs: [
    { id: "orbit", name: "Orbit" },
    { id: "field", name: "Field" },
    { id: "broad", name: "Broad" },
  ],
  decisions: [],
  sources: {
    button: source("button"),
    card: source("card", ["button"]),
    page: source("page", ["card"]),
  },
  approvals: {},
  devices: mergeDevices(),
  colorSchemes: ["light", "dark"],
  hasValidDesigns: true,
  blocked: {},
  ...change,
});
const source = (id: string, uses: string[] = [], version = "1") => ({
  uses,
  files: { [`src/${id}.tsx`]: version },
  source: `${id}${version}`,
});
const keys: VariationKey[] = (["desktop", "tablet", "phone"] as const).flatMap(
  (device) =>
    (["light", "dark"] as const).map(
      (theme): VariationKey => `default/${device}/${theme}`,
    ),
);
const approval = (
  id: string,
  change: Partial<ApprovalFile> = {},
): ApprovalFile => ({
  schemaVersion: 1,
  item: id,
  name: id,
  proposedBy: "Ada",
  approvedAt: "2026-01-10T10:00:00.000Z",
  decisions: [],
  variations: keys,
  devices: mergeDevices(),
  waived: [],
  files: { [`src/${id}.tsx`]: "1" },
  ...change,
});
const orbit: Choice = { keep: ["orbit"], as: null, split: {} };
const field: Choice = { keep: ["field"], as: null, split: {} };
/** As an approval file keeps a decision. */
const answered = (choice: Choice): ApprovalFile["decisions"][number] => ({
  id: banner.id,
  name: banner.name,
  items: banner.items,
  options: banner.options,
  designs: { orbit: "Orbit", field: "Field", broad: "Broad" },
  choice,
});

const send = (review: Review, action: AskedAction, actor: Actor, now: number) =>
  applyAction(
    review,
    withSeen<SavedAction>(action, describeReview(review)),
    actor,
    now,
  );

/** Runs actions one after another and throws for one that is refused. */
function run(
  given: Facts,
  actions: AskedAction[],
  saved: SavedReview = EMPTY_REVIEW,
  now = NOW,
): SavedReview {
  return actions.reduce((before, action) => {
    const actor = action.type === "mark-addressed" ? agent : reviewer;
    const result = send(createReview(given, before), action, actor, now);
    if (!result.ok) throw new Error(result.error);
    return failTests(given, result.saved);
  }, saved);
}
/** Every story test fails like its preview. `review-plays.test.ts` has the rest. */
const failTests = (given: Facts, saved: SavedReview): SavedReview =>
  listPlayTests(createReview(given, saved)).reduce((before, test) => {
    const results = before.checks[test.item]?.results ?? {};
    const answers = test.stories.map(({ key }): [string, PlayAnswer] => {
      const play = results[key]?.find(({ rule }) => rule === "play");
      return [key, { result: "failed", text: play?.text ?? "" }];
    });
    const review = createReview(given, before);
    return saveAnswers(review, test, Object.fromEntries(answers));
  }, saved);
const errorOf = (given: Facts, action: AskedAction, saved = EMPTY_REVIEW) => {
  const result = send(
    createReview(given, saved),
    action,
    action.type === "mark-addressed" ? agent : reviewer,
    NOW,
  );
  return result.ok ? null : result.error;
};
const show = (given: Facts, id: string, saved = EMPTY_REVIEW) =>
  createReview(given, saved).review(id);
const texts = (given: Facts, id: string, saved = EMPTY_REVIEW) =>
  show(given, id, saved).missing.map(({ step, text }) => `${step}: ${text}`);

const markAll = (id: string, isApproved = true): AskedAction => ({
  type: "mark-variations",
  item: id,
  variations: keys,
  isApproved,
});
const report = (
  id: string,
  issues: { rule: string; text: string }[] = [],
  variations = keys,
): AskedAction => ({
  type: "report-checks",
  item: id,
  results: variations.map((variation) => ({ variation, issues })),
});
const decide = (choice: Choice | null, decision = "banner"): AskedAction => ({
  type: "decide",
  decision,
  choice,
});
const addressed: AskedAction = {
  type: "mark-addressed",
  decision: "banner",
  text: "Built it.",
};
const confirm = (isDone = true): AskedAction => ({
  type: "confirm-change",
  decision: "banner",
  isDone,
});
const sendAll: AskedAction = { type: "send-feedback" };

describe("statusOf", () => {
  it("names the first thing that a reviewer has to do", () => {
    const found = {
      hasFeedback: true,
      isUndecided: true,
      hasDrafts: true,
      isBuilding: true,
      isWaiting: true,
      isApproved: true,
      isOutdated: true,
    };
    const order = [];
    for (const key of [
      "hasFeedback",
      "isUndecided",
      "hasDrafts",
      "isBuilding",
      "isWaiting",
      "isOutdated",
      "isApproved",
    ] as const) {
      order.push(statusOf(found));
      found[key] = false;
    }
    expect([...order, statusOf(found)]).toEqual([
      "feedback",
      "decide",
      "send",
      "building",
      "waiting",
      "outdated",
      "approved",
      "ready",
    ]);
  });
});

describe("createGraph", () => {
  it("does not make items wait for each other", () => {
    const uses: Record<string, string[]> = {
      a: ["b", "a", "unknown"],
      b: ["a", "c"],
      c: [],
      d: ["a"],
    };
    const graph = createGraph(Object.keys(uses), (id) => uses[id] ?? []);
    expect(graph.uses("a")).toEqual(["b"]);
    expect(graph.usedBy("a")).toEqual(["b", "d"]);
    // A shows C through B, so it waits for C.
    expect(graph.waitsFor("a")).toEqual(["c"]);
    expect(graph.waitsFor("b")).toEqual(["c"]);
    // D shows B through A, so it waits for the whole circle.
    expect(graph.waitsFor("d")).toEqual(["a", "b"]);
    expect(graph.circle("a")).toEqual(["b"]);
    expect(graph.circle("d")).toEqual([]);
    expect([...graph.withUsers(["c"])].sort()).toEqual(["a", "b", "c", "d"]);
  });
});

describe("an item without decisions", () => {
  it("needs every variation approved and checked", () => {
    expect(show(facts(), "button")).toMatchObject({
      status: "ready",
      uses: [],
      usedBy: ["card"],
      approval: null,
    });
    expect(show(facts(), "button").variations.map(({ key }) => key)).toEqual(
      keys,
    );
    expect(texts(facts(), "button")).toEqual([
      "variations: Approve 6 more variations.",
      "checks: Check 6 more variations.",
    ]);
    const almost = run(facts(), [
      markAll("button"),
      report("button"),
      {
        type: "mark-variations",
        item: "button",
        variations: ["default/phone/dark"],
        isApproved: false,
      },
    ]);
    expect(texts(facts(), "button", almost)).toEqual([
      "variations: Approve 1 more variation.",
    ]);
    const done = run(facts(), [markAll("button")], almost);
    expect(texts(facts(), "button", done)).toEqual([]);
    expect(recordApproval(createReview(facts(), done), "button")).toEqual({
      decisions: [],
      isThemed: true,
      variations: keys,
      devices: mergeDevices(),
      waived: [],
    });
  });
  it("needs its dependencies approved", () => {
    expect(show(facts(), "card").status).toBe("waiting");
    expect(texts(facts(), "card")[0]).toBe(
      "dependencies: Button is not approved.",
    );
    const approved = facts({ approvals: { button: approval("button") } });
    expect(show(approved, "button")).toMatchObject({
      status: "approved",
      missing: [],
      approval: { by: "Ada", outdated: [] },
    });
    expect(show(approved, "button").variations[0]?.isApproved).toBe(true);
    expect(show(approved, "card").status).toBe("ready");
  });
  it("says where an approval stands, and keeps the status", () => {
    const approvals = {
      button: approval("button"),
      card: approval("card", { files: { "src/card.tsx": "old" } }),
    };
    const given = facts({ approvals, merged: ["card"] });
    expect(show(given, "button")).toMatchObject({
      status: "approved",
      approval: { standing: "proposed" },
      promoted: null,
    });
    expect(show(given, "card")).toMatchObject({
      status: "outdated",
      approval: { standing: "approved" },
    });
    expect(show(facts({ approvals }), "card").approval?.standing).toBe(
      "proposed",
    );
  });
  it("asks for a review of an item that was promoted without one", () => {
    const promoted = [
      approval("other-id", {
        ...{ reviewed: false, variations: [], proposedBy: "Grace" },
        storyFile: "src/button.stories.tsx",
      }),
    ];
    const given = facts({ promoted });
    expect(show(given, "button")).toMatchObject({
      status: "ready",
      approval: null,
      promoted: { by: "Grace", at: "2026-01-10T10:00:00.000Z" },
    });
    expect(texts(given, "button")).toEqual(texts(facts(), "button"));
    expect(show(given, "card")).toMatchObject({
      status: "waiting",
      promoted: null,
    });
    // A review is newer than the promotion, whatever the times say.
    const approvals = { button: approval("button") };
    expect(show(facts({ promoted, approvals }), "button")).toMatchObject({
      status: "approved",
      promoted: null,
    });
  });
  it("waits when an item further down has no approval", () => {
    const given = facts({
      approvals: { card: approval("card"), page: approval("page") },
    });
    expect(show(given, "card").status).toBe("waiting");
    expect(show(given, "page").status).toBe("waiting");
    // Its own approval still counts, so nothing else is missing.
    expect(texts(given, "page")).toEqual([
      "dependencies: Card waits for another item.",
    ]);
  });
  describe("in a circle", () => {
    const circle = (
      uses: Record<string, string[]>,
      change: Partial<Facts> = {},
      group: ReviewItem["group"] = "Components",
    ) =>
      facts({
        items: Object.keys(uses).map((id) => item(id, id, { group })),
        sources: Object.fromEntries(
          Object.entries(uses).map(([id, used]) => [id, source(id, used)]),
        ),
        ...change,
      });
    it.each([
      ["two", { a: ["b"], b: ["a"] }],
      ["three", { a: ["b"], b: ["c"], c: ["a"] }],
    ])("of %s, no item waits for another one", (_, uses) => {
      const given = circle(uses);
      for (const id of Object.keys(uses)) {
        expect(show(given, id).status).toBe("ready");
        const saved = run(given, [markAll(id), report(id)]);
        expect(texts(given, id, saved)).toEqual([]);
      }
      // One approved item does not make the others wait either.
      const one = circle(uses, { approvals: { a: approval("a") } });
      expect(show(one, "a").status).toBe("approved");
      expect(show(one, "b").status).toBe("ready");
    });
    it("every item waits for an outside item that one of them uses", () => {
      const uses = { a: ["b"], b: ["c"], c: ["a", "out"], out: [], top: ["a"] };
      const given = circle(uses);
      for (const id of ["a", "b", "c"]) {
        expect(show(given, id).status).toBe("waiting");
        expect(texts(given, id)[0]).toBe("dependencies: out is not approved.");
      }
      const outside = circle(uses, { approvals: { out: approval("out") } });
      expect(texts(outside, "top").slice(0, 3)).toEqual([
        "dependencies: a is not approved.",
        "dependencies: b is not approved.",
        "dependencies: c is not approved.",
      ]);
      expect(show(outside, "a").status).toBe("ready");
      expect(show(outside, "top").status).toBe("waiting");
    });
    it("an item outside waits until every member is current", () => {
      const uses = { a: ["b"], b: ["a"], top: ["a"] };
      const one = circle(uses, { approvals: { a: approval("a") } });
      expect(show(one, "a").status).toBe("approved");
      expect(show(one, "top").status).toBe("waiting");
      const saved = run(one, [markAll("top"), report("top")]);
      expect(texts(one, "top", saved)).toEqual([
        "dependencies: b is not approved.",
      ]);
      const approvals = { a: approval("a"), b: approval("b") };
      expect(show(circle(uses, { approvals }), "top").status).toBe("ready");
      const changed = circle(uses, {
        approvals: { ...approvals, b: approval("b", { files: {} }) },
      });
      expect(texts(changed, "top")[0]).toBe(
        "dependencies: b changed since its approval.",
      );
    });
    it("an open decision holds up only the items that it changes", () => {
      const given = circle(
        { a: ["b"], b: ["a"] },
        { decisions: [{ ...banner, items: ["a"] }] },
      );
      expect(show(given, "a").status).toBe("decide");
      expect(show(given, "b").status).toBe("ready");
    });
    it("two drafts say why Approve cannot move them", () => {
      const uses = { a: ["b"], b: ["a"], c: ["a"] };
      const drafts = circle(uses, {}, "Drafts");
      const saved = run(drafts, [markAll("a"), report("a")]);
      expect(texts(drafts, "a", saved)).toEqual([
        expect.stringContaining(
          "dependencies: a and b are drafts that import each other",
        ),
      ]);
      expect(texts(drafts, "c").join()).not.toContain("import each other");
    });
  });
  it("blocks every approval while design-review.json has errors", () => {
    const given = facts({ hasValidDesigns: false });
    const saved = run(given, [markAll("button"), report("button")]);
    expect(texts(given, "button", saved)).toEqual([
      "decisions: Fix the errors in design-review.json.",
    ]);
  });
});

describe("a decision with an option that names no design", () => {
  it("blocks the approval of its items, and says what to fix", () => {
    const text = "In design-review.json, fix the option.";
    const given = facts({ blocked: { button: [text] } });
    const saved = run(given, [markAll("button"), report("button")]);
    expect(texts(given, "button", saved)).toEqual([`decisions: ${text}`]);
    expect(show(given, "button", saved).status).toBe("decide");
  });
  it("also ends an approval from before, and the items that use it wait", () => {
    const text = "In design-review.json, fix the option. Or remove it.";
    const approvals = { button: approval("button"), card: approval("card") };
    expect(show(facts({ approvals }), "card").status).toBe("approved");
    const given = facts({ approvals, blocked: { button: [text] } });
    const checked = run(given, [report("button")]);
    expect(show(given, "button", checked)).toMatchObject({
      status: "decide",
      missing: [{ step: "decisions", text }],
      approval: {
        outdated: ["In design-review.json, fix the option. Or remove it"],
      },
    });
    expect(createReview(given, EMPTY_REVIEW).isCovered("button")).toBe(false);
    expect(texts(given, "card")).toEqual([
      "dependencies: Button changed since its approval.",
    ]);
  });
});

describe("two story files with one component id", () => {
  it("block the approval, and end one from before", () => {
    const text =
      'src/button.stories.tsx and src/other.stories.tsx have the same component id "button". Put the stories in one file, or give the second file its own title.';
    const items = [
      item("button", "Button", { otherFiles: ["src/other.stories.tsx"] }),
      item("card", "Card"),
    ];
    const given = facts({ items });
    const saved = run(given, [markAll("button"), report("button")]);
    expect(texts(given, "button", saved)).toEqual([`changes: ${text}`]);
    const approved = {
      ...given,
      approvals: { button: approval("button"), card: approval("card") },
    };
    expect(show(approved, "button")).toMatchObject({
      status: "outdated",
      approval: { outdated: [text.slice(0, -1)] },
    });
    expect(show(approved, "card").status).toBe("waiting");
  });
});

describe("a check", () => {
  const issue = { rule: "color-contrast", text: "Too low." };
  it("blocks until it passes or the reviewer waives it", () => {
    const failed = run(facts(), [
      markAll("button"),
      report("button"),
      report("button", [issue], ["default/phone/dark"]),
    ]);
    expect(texts(facts(), "button", failed)).toEqual([
      "checks: Default fails the check color-contrast.",
    ]);
    const waive = (isWaived: boolean): AskedAction => ({
      type: "waive",
      item: "button",
      story: "default",
      rule: "color-contrast",
      isWaived,
    });
    const waived = run(facts(), [waive(true)], failed);
    const review = createReview(facts(), waived);
    expect(review.review("button").missing).toEqual([]);
    expect(review.review("button").variations.at(-1)?.issues).toEqual([
      { ...issue, isWaived: true, canUndoWaiver: true },
    ]);
    expect(recordApproval(review, "button").waived).toEqual([
      { story: "default", rule: "color-contrast" },
    ]);
    const undone = run(facts(), [waive(false)], waived);
    expect(texts(facts(), "button", undone)).toHaveLength(1);
    // A later result replaces the earlier one.
    const fixed = run(
      facts(),
      [report("button", [], ["default/phone/dark"])],
      failed,
    );
    expect(texts(facts(), "button", fixed)).toEqual([]);
  });
  it("names a failed play function and an error in words", () => {
    const saved = run(facts(), [
      markAll("button"),
      report("button", [
        { rule: "play", text: "x" },
        { rule: "axe", text: "x" },
        { rule: "error", text: "x" },
      ]),
    ]);
    expect(texts(facts(), "button", saved)).toEqual([
      "checks: The play function of Default fails.",
      "checks: axe could not check Default.",
      "checks: Default shows an error.",
    ]);
  });
  it.each([
    ["error", false],
    ["axe", true],
  ])("with the rule %s takes a waiver: %s", (rule, isAccepted) => {
    const saved = run(facts(), [report("button", [{ rule, text: "x" }])]);
    const review = createReview(facts(), saved);
    const waiver: AskedAction = {
      ...{ type: "waive", item: "button", story: "default", rule },
      isWaived: true,
    };
    expect(send(review, waiver, reviewer, NOW)).toMatchObject(
      isAccepted
        ? { ok: true }
        : { ok: false, error: expect.stringContaining("Fix the story") },
    );
  });
  it("only has to load a docs page, in every variation", () => {
    const docs = facts({
      items: [item("button", "Foundations", { kind: "docs" })],
    });
    expect(texts(docs, "button")).toEqual([
      "variations: Approve 6 more variations.",
      "checks: Check 6 more variations.",
    ]);
    const loaded = run(docs, [markAll("button"), report("button", [issue])]);
    expect(texts(docs, "button", loaded)).toEqual([]);
    const issues = [issue, { rule: "error", text: "x" }];
    const saved = run(docs, [markAll("button"), report("button", issues)]);
    expect(texts(docs, "button", saved)).toEqual([
      "checks: Default shows an error.",
    ]);
  });
});

describe("a check that fails after the approval", () => {
  const given = facts({
    approvals: { button: approval("button"), card: approval("card") },
  });
  const waive = (isWaived: boolean): AskedAction => ({
    type: "waive",
    item: "button",
    story: "default",
    rule: "play",
    isWaived,
  });
  const one: VariationKey[] = ["default/phone/dark"];
  const failed = run(given, [
    report("button", [{ rule: "play", text: "x" }], one),
  ]);
  it("suspends it, and the items that use it wait", () => {
    expect(show(given, "button", failed)).toMatchObject({
      // The item did not change, so it is not listed as changed.
      status: "ready",
      approval: {
        outdated: ["The play function of Default fails"],
        reasons: ["checks"],
      },
      // Only the failure is open. The other checks did not run here.
      missing: [
        { step: "checks", text: "The play function of Default fails." },
      ],
    });
    expect(show(given, "card", failed).status).toBe("waiting");
    expect(texts(given, "card", failed)).toEqual([
      "dependencies: Button fails a check.",
    ]);
    // The approval file still covers the variations.
    expect(errorOf(given, markAll("button", false), failed)).toContain(
      "Withdraw",
    );
  });
  it("counts again when the reviewer runs the check and it passes", () => {
    const again: AskedAction = {
      ...{ type: "report-checks", item: "button" },
      results: one.map((variation) => ({
        ...{ variation, issues: [], isAsked: true },
      })),
    };
    const fixed = run(given, [again], failed);
    expect(show(given, "button", fixed).status).toBe("approved");
    expect(show(given, "card", fixed).status).toBe("approved");
  });
  it("counts again after a waiver, which can go again", () => {
    const waived = run(given, [waive(true)], failed);
    expect(show(given, "button", waived)).toMatchObject({
      status: "approved",
      approval: { outdated: [] },
    });
    const undone = run(given, [waive(false)], waived);
    expect(show(given, "button", undone).status).toBe("ready");
  });
  it("says which waiver can go again, as the action does", () => {
    const own = { story: "default", rule: "play" };
    const issues = [{ rule: "play", text: "x" }];
    const withFile = (files: Record<string, string>) =>
      facts({
        approvals: { button: approval("button", { waived: [own], files }) },
      });
    const counts = withFile({ "src/button.tsx": "1" });
    const changed = withFile({ "src/button.tsx": "0" });
    const cases: [Facts, AskedAction[], boolean][] = [
      [given, [report("button", issues)], false],
      [given, [report("button", issues), waive(true)], true],
      // The approval file has it, so it ends with the approval.
      [counts, [report("button", issues)], false],
      [changed, [report("button", issues)], true],
    ];
    for (const [each, actions, expected] of cases) {
      const saved = run(each, actions);
      const found = show(each, "button", saved).variations[0]?.issues?.[0];
      expect(found?.canUndoWaiver).toBe(expected);
      if (found?.isWaived)
        expect(errorOf(each, waive(false), saved) === null).toBe(expected);
    }
  });
  it("names each kind of reason once", () => {
    const kinds = (change: Partial<ApprovalFile>, more: Partial<Facts> = {}) =>
      show(
        facts({ approvals: { button: approval("button", change) }, ...more }),
        "button",
      ).approval?.reasons;
    expect(kinds({})).toEqual([]);
    expect(kinds({ files: { "src/a.tsx": "1", "src/b.tsx": "1" } })).toEqual([
      "files",
    ]);
    const asked: Decision = { ...banner, items: ["button"] };
    expect(kinds({}, { decisions: [asked] })).toEqual(["decision"]);
    expect(
      kinds({
        devices: { ...mergeDevices(), phone: { width: 300, height: 600 } },
      }),
    ).toEqual(["size"]);
    expect(kinds({ variations: keys.slice(0, 2) })).toEqual(["variations"]);
    expect(kinds({}, { blocked: { button: ["Fix it."] } })).toEqual([
      "blocked",
    ]);
  });
  it("says nothing for another source, or when it did not run", () => {
    expect(show(given, "button").status).toBe("approved");
    const next = facts({
      approvals: given.approvals,
      sources: {
        ...given.sources,
        button: { ...source("button"), source: "new story" },
      },
    });
    expect(show(next, "button", failed).status).toBe("approved");
  });
});

describe("the source of an item", () => {
  const settled = [answered(orbit)];
  const given = facts({ decisions: [{ ...banner, items: ["button"] }] });
  const saved = run(given, [decide(orbit), sendAll, confirm()]);
  const of = (from: Facts, review = saved) =>
    show(from, "button", review).source;
  it.each<[string, Facts, SavedReview]>([
    [
      "its files",
      { ...given, sources: { button: source("button", [], "2") } },
      saved,
    ],
    [
      "its story file",
      {
        ...given,
        sources: { button: { ...source("button"), source: "new" } },
      },
      saved,
    ],
    [
      "a height",
      { ...given, devices: mergeDevices({ phone: { width: 375, height: 9 } }) },
      saved,
    ],
    ["another choice", given, run(given, [decide(field)], saved)],
    [
      "another item in its decision",
      { ...given, decisions: [{ ...banner, items: ["button", "page"] }] },
      saved,
    ],
  ])("changes with %s", (_, from, review) => {
    expect(of(from, review)).not.toBe(of(given));
  });
  it("stays the same after a mark, a check and an approval", () => {
    const marked = run(given, [markAll("button"), report("button")], saved);
    expect(of(given, marked)).toBe(of(given));
    const approved = {
      ...given,
      approvals: { button: approval("button", { decisions: settled }) },
    };
    expect(of(approved)).toBe(of(given));
  });
  it.each<AskedAction>([
    markAll("button"),
    report("button"),
    {
      type: "waive",
      item: "button",
      story: "default",
      rule: "x",
      isWaived: true,
    },
  ])("refuses $type for an earlier one", (action) => {
    expect(
      errorOf(given, { ...action, source: "earlier" } as AskedAction, saved),
    ).toBe("Button changed after you opened it. Look at it again.");
    expect(errorOf(given, action, saved)).toBeNull();
  });
});

describe("changed files", () => {
  const saved = run(facts(), [markAll("button"), report("button")]);
  const withSource = (change: Partial<ReturnType<typeof source>>) =>
    facts({
      sources: {
        ...facts().sources,
        button: { ...source("button"), ...change },
      },
    });
  it("drop the results and the variation approvals, until they are back", () => {
    const changed = withSource({ source: "new" });
    expect(texts(changed, "button", saved)).toEqual([
      "variations: Approve 6 more variations.",
      "checks: Check 6 more variations.",
    ]);
    expect(texts(facts(), "button", saved)).toEqual([]);
    // The first result for the new source replaces every old one.
    const next = run(
      changed,
      [report("button", [], ["default/phone/dark"])],
      saved,
    );
    expect(texts(changed, "button", next)).toContain(
      "checks: Check 5 more variations.",
    );
  });
  it("drop one device when only its size changes", () => {
    const wider = facts({
      devices: mergeDevices({ phone: { width: 400, height: 812 } }),
    });
    expect(texts(wider, "button", saved)).toEqual([
      "variations: Approve 2 more variations.",
      "checks: Check 2 more variations.",
    ]);
    const next = run(
      wider,
      [report("button", [], ["default/phone/dark"])],
      saved,
    );
    expect(texts(wider, "button", next)).toContain(
      "checks: Check 1 more variation.",
    );
    const taller = facts({
      devices: mergeDevices({ phone: { width: 375, height: 900 } }),
    });
    expect(texts(taller, "button", saved)).toEqual([
      "variations: Approve 2 more variations.",
      "checks: Check 2 more variations.",
    ]);
  });
  it("make an approval outdated, with the reason", () => {
    const given = facts({
      approvals: {
        button: approval("button", {
          files: { "src/button.tsx": "0", "src/old.ts": "1" },
        }),
        card: approval("card"),
      },
    });
    given.sources.button!.files["src/new.ts"] = "1";
    expect(show(given, "button")).toMatchObject({
      status: "outdated",
      approval: {
        outdated: [
          "src/button.tsx changed",
          "src/new.ts is new",
          "src/old.ts is gone",
        ],
      },
    });
    expect(texts(given, "card")).toEqual([
      "dependencies: Button changed since its approval.",
    ]);
  });
});

describe("an approval of 0.5.0 that has the files behind types", () => {
  const old = { "src/card.tsx": "1", "src/index.ts": "1", "src/types.ts": "1" };
  const outdated = (now: Record<string, string>, withTypes: typeof old) =>
    show(
      facts({
        items: [item("card", "Card")],
        sources: {
          card: {
            uses: [],
            files: now,
            source: "2",
            withTypes: { files: withTypes },
          },
        },
        approvals: { card: { ...approval("card"), files: old } },
      }),
      "card",
    ).approval?.outdated;

  it("counts until something else changes", () => {
    const now = { "src/card.tsx": "1", "src/index.ts": "2" };
    expect(outdated(now, old)).toEqual([]);
    expect(outdated(now, { ...old, "src/types.ts": "2" })).toEqual([]);
    expect(
      outdated(
        { ...now, "src/card.tsx": "2" },
        { ...old, "src/card.tsx": "2" },
      ),
    ).toEqual(["src/card.tsx changed"]);
  });
});

describe("an approval of 0.5.0 with a type that is not built", () => {
  const TYPES = "../../packages/sdk/types.ts";
  const missing = [{ file: "packages/sdk/types.ts", package: "@acme/sdk" }];
  const shown = (now: Record<string, string>) =>
    show(
      facts({
        items: [item("card", "Card")],
        sources: {
          card: {
            ...{ uses: [], files: now, source: "2" },
            withTypes: { files: now, missing },
          },
        },
        approvals: {
          card: {
            ...approval("card"),
            files: { "src/card.tsx": "1", [TYPES]: "1" },
          },
        },
      }),
      "card",
    ).approval?.outdated;

  it("waits for the build, and a new approval does not need it", () => {
    expect(shown({ "src/card.tsx": "1" })).toEqual([
      "packages/sdk/types.ts is missing. Build @acme/sdk, and the approval counts again",
    ]);
    expect(shown({ "src/card.tsx": "2" })).toEqual(["src/card.tsx changed"]);
  });
});

describe("a file of another package that is missing", () => {
  const PALETTE = "../../packages/sdk/palette.css";
  const missing = [{ file: "packages/sdk/palette.css", package: "@acme/sdk" }];
  const TEXT =
    "packages/sdk/palette.css is missing. Build @acme/sdk, and the approval counts again";
  const files = {
    [PALETTE]: "1",
    "src/card.css": "1",
    "src/card.tsx": "1",
    "src/theme.css": "1",
  };
  const given = (now: Record<string, string>, isApproved = true) =>
    facts({
      items: [item("card", "Card")],
      sources: { card: { uses: [], files: now, source: "2", missing } },
      approvals: isApproved ? { card: { ...approval("card"), files } } : {},
    });

  it("suspends an approval, and says what to build", () => {
    const shown = show(
      given({ "src/card.css": "1", "src/card.tsx": "1", "src/theme.css": "2" }),
      "card",
    );
    expect(shown.approval).toMatchObject({
      outdated: [TEXT],
      reasons: ["missing"],
    });
    expect(shown.status).toBe("building");
    expect(shown.missing).toEqual([{ step: "changes", text: `${TEXT}.` }]);
  });

  it("does not promise that a changed item counts again", () => {
    const shown = show(given({ "src/card.tsx": "2" }), "card");
    expect(shown.approval).toMatchObject({
      outdated: [
        "src/card.tsx changed",
        "packages/sdk/palette.css is missing. Build @acme/sdk",
      ],
      reasons: ["files", "missing"],
    });
  });

  it("tells agents nothing new about the item", () => {
    const built = given({ ...files });
    const { missing: _, ...card } = built.sources.card!;
    const before = { ...built, sources: { card } };
    const seen = { ...EMPTY_REVIEW, seen: seenNow(before, EMPTY_REVIEW) };
    const eventsAfter = (now: Facts) =>
      recordEvents(
        now,
        seen,
        seen,
        { by: FILE_EDIT, isAction: false, isCurrent: true },
        NOW,
      ).events.map(({ type }) => type);
    const { [PALETTE]: _palette, ...rest } = files;
    expect(eventsAfter(given(rest))).toEqual([]);
    expect(eventsAfter(given({ ...rest, "src/card.tsx": "2" }))).toEqual([
      "item.outdated",
    ]);
  });

  it("stops the first approval of an item", () => {
    const shown = show(given({ "src/card.tsx": "1" }, false), "card");
    expect(shown.approval).toBeNull();
    expect(shown.missing).toContainEqual({
      step: "changes",
      text: "packages/sdk/palette.css is missing. Build @acme/sdk.",
    });
  });
});

describe("an import that nobody can follow", () => {
  const TEXT = 'src/card.scss imports "colors", and Design-Kit finds no file';
  const files = { "src/card.scss": "1", "src/card.tsx": "1" };
  const given = (isApproved: boolean, unread?: string[]) =>
    facts({
      items: [item("card", "Card")],
      sources: {
        card: { uses: [], files, source: "2", ...(unread && { unread }) },
      },
      approvals: isApproved ? { card: { ...approval("card"), files } } : {},
    });

  it("suspends an approval until someone changes the import", () => {
    expect(show(given(true), "card").approval?.outdated).toEqual([]);
    const shown = show(given(true, [TEXT]), "card");
    expect(shown.approval).toMatchObject({
      ...{ outdated: [TEXT], reasons: ["blocked"] },
    });
    expect(shown.status).not.toBe("approved");
    expect(shown.missing).toContainEqual({ step: "changes", text: `${TEXT}.` });
  });

  it("stops the first approval, and still shows the previews", () => {
    const [before, after] = [given(false), given(false, [TEXT])].map((entry) =>
      show(entry, "card"),
    );
    expect(before!.missing).not.toContainEqual({
      ...{ step: "changes", text: `${TEXT}.` },
    });
    expect(after!.missing).toContainEqual({
      ...{ step: "changes", text: `${TEXT}.` },
    });
    expect(after!.variations).toEqual(before!.variations);
  });
});

describe("an action while the files may have changed", () => {
  it("says nothing about a decision that its studio does not know yet", () => {
    const now = facts({ decisions: [banner] });
    const saved: SavedReview = {
      ...EMPTY_REVIEW,
      decisions: {
        banner: {
          ...{ question: questionOf(banner, now.designs), choice: orbit },
          ...{ isSent: true, addressed: null, isDone: false, at: NOW },
        },
      },
    };
    // Another studio read the new design-review.json, and told about it.
    const before = { ...saved, seen: seenNow(now, saved) };
    const old = facts();
    const result = send(
      createReview(old, before),
      {
        ...{ type: "report-comment", item: "card", text: "Too small." },
        severity: "suggestion",
      },
      agent,
      NOW,
    );
    if (!result.ok) throw new Error(result.error);
    const by = { role: "agent", name: "Codex" } as const;
    const cause = { by, isAction: true, isCurrent: false };
    const next = recordEvents(old, before, result.saved, cause, NOW);
    expect(next.events.map(({ type }) => type)).toEqual(["comment.added"]);
    expect(next.seen?.changes).toEqual(before.seen.changes);
    expect(Object.keys(before.seen.changes)).toEqual(["banner"]);
  });
});

describe("another device size", () => {
  const given = facts({
    approvals: { button: approval("button") },
    devices: mergeDevices({ phone: { width: 400, height: 812 } }),
  });
  it("makes the approval outdated, and names both sizes", () => {
    expect(show(given, "button")).toMatchObject({
      status: "outdated",
      approval: {
        outdated: ["The phone size changed from 375 by 812 to 400 by 812"],
      },
    });
  });
  it("needs only the variations of that device again", () => {
    expect(texts(given, "button")[0]).toBe(
      "variations: Approve 2 more variations.",
    );
    const saved = run(given, [
      {
        type: "mark-variations",
        item: "button",
        variations: ["default/phone/dark", "default/phone/light"],
        isApproved: true,
      },
      report("button"),
    ]);
    expect(texts(given, "button", saved)).toEqual([]);
    expect(
      recordApproval(createReview(given, saved), "button").devices.phone,
    ).toEqual({ width: 400, height: 812 });
  });
});

describe("a new story", () => {
  const outline = {
    id: "button--outline",
    slug: "outline",
    name: "Outline",
  } as const;
  const [first] = item("button", "Button").stories;
  const given = facts({
    items: [item("button", "Button", { stories: [first, outline] })],
    approvals: { button: approval("button") },
  });
  it("makes the approval outdated, and keeps the other variations", () => {
    expect(show(given, "button")).toMatchObject({
      status: "outdated",
      approval: { outdated: ["The story Outline is new"] },
    });
    expect(texts(given, "button")[0]).toBe(
      "variations: Approve 6 more variations.",
    );
  });
  it("needs only its own variations after a mark", () => {
    const saved = run(given, [
      {
        type: "mark-variations",
        item: "button",
        variations: ["outline/phone/dark"],
        isApproved: true,
      },
    ]);
    expect(texts(given, "button", saved)[0]).toBe(
      "variations: Approve 5 more variations.",
    );
  });
  it("has a reason of its own for a new theme", () => {
    const light = keys.filter((key) => key.endsWith("light"));
    const { approval: found } = show(
      facts({
        approvals: { button: approval("button", { variations: light }) },
      }),
      "button",
    );
    expect(found?.outdated).toEqual([
      "The app has two color schemes now, so each preview gets a theme",
      "The dark theme is new",
    ]);
  });
});

describe("the number of color schemes", () => {
  const dark = keys.filter((key) => key.endsWith("dark"));
  const two = facts();
  const one = facts({ colorSchemes: ["dark"] });
  const mark = (variations: VariationKey[]): AskedAction => ({
    type: "mark-variations",
    item: "button",
    variations,
    isApproved: true,
  });
  const marked = (given: Facts, saved: SavedReview) =>
    createReview(given, saved).approvedVariations("button");
  /** As an older version saved the marks. */
  const withoutThemes = (saved: SavedReview): SavedReview => ({
    ...saved,
    approved: Object.fromEntries(
      Object.entries(saved.approved).map(
        ([id, { isThemed: _, ...entry }]) => [id, entry] as const,
      ),
    ),
  });

  it("opens each mark again when the previews get or lose their theme", () => {
    const both = run(two, [mark(keys)]);
    expect(marked(two, both)).toHaveLength(6);
    expect(marked(one, both)).toEqual([]);
    const alone = run(one, [mark(dark)]);
    expect(marked(one, alone)).toEqual(dark);
    expect(marked(two, alone)).toEqual([]);
    // The previews of one scheme get no theme, whichever it is.
    expect(marked(facts({ colorSchemes: ["dark"] }), alone)).toEqual(dark);
  });

  it("opens an approval again, and says why", () => {
    const covers = (given: Facts, isThemed: boolean) => ({
      ...given,
      approvals: {
        button: approval("button", {
          isThemed,
          variations: isThemed ? keys : dark,
        }),
      },
    });
    expect(show(covers(two, true), "button").status).toBe("approved");
    expect(show(covers(one, false), "button").status).toBe("approved");
    expect(show(covers(one, true), "button")).toMatchObject({
      status: "outdated",
      approval: {
        outdated: [
          "The app has one color scheme now, so the previews get no theme",
        ],
        reasons: ["variations"],
      },
    });
    expect(texts(covers(one, true), "button")[0]).toBe(
      "variations: Approve 3 more variations.",
    );
    expect(show(covers(two, false), "button").status).toBe("outdated");
    expect(texts(covers(two, false), "button")[0]).toBe(
      "variations: Approve 6 more variations.",
    );
  });

  it("finds it in the variations of an approval that does not say it", () => {
    const old = (given: Facts, variations: VariationKey[]) =>
      show(
        { ...given, approvals: { button: approval("button", { variations }) } },
        "button",
      ).status;
    expect(old(two, keys)).toBe("approved");
    expect(old(one, dark)).toBe("approved");
    expect(old(one, keys)).toBe("outdated");
    expect(old(two, dark)).toBe("outdated");
  });

  it("keeps old marks until the number changes", () => {
    const old = withoutThemes(run(two, [mark(dark)]));
    expect(marked(two, old)).toEqual(dark);
    const noted = noteThemes(old, two);
    expect(marked(two, noted)).toEqual(dark);
    expect(marked(one, noted)).toEqual([]);
    expect(noteThemes(noted, one)).toBe(noted);
    // Marks in both themes tell it themselves.
    const both = withoutThemes(run(two, [mark(keys)]));
    expect(marked(one, noteThemes(both, one))).toEqual([]);
  });

  it("is in the approval file and in the marks after a withdrawal", () => {
    const saved = run(one, [mark(dark)]);
    const review = createReview(one, saved);
    expect(recordApproval(review, "button").isThemed).toBe(false);
    const kept = keepApproval(
      createReview(
        {
          ...two,
          approvals: { button: approval("button", { isThemed: true }) },
        },
        EMPTY_REVIEW,
      ),
      "button",
      NOW,
    );
    expect(marked(two, kept)).toHaveLength(6);
    expect(marked(one, kept)).toEqual([]);
  });
});

describe("a decision", () => {
  const given = facts({ decisions: [banner] });
  const state = (saved: SavedReview, from = given) =>
    createReview(from, saved).changes[0]?.state;
  it("comes before everything else", () => {
    expect(show(given, "card")).toMatchObject({
      status: "decide",
      decisions: ["banner"],
      variations: [],
    });
    expect(texts(given, "card")).toEqual([
      "decisions: Choose a design for Banner.",
      "dependencies: Button is not approved.",
    ]);
    const several = run(given, [
      decide({ keep: ["field", "orbit"], as: null, split: {} }),
    ]);
    expect(texts(given, "card", several)[0]).toBe(
      "decisions: Choose how the designs for Banner ship.",
    );
    // The order of the designs, not of the clicks.
    expect(createReview(given, several).decisions[0]).toMatchObject({
      choice: { keep: ["orbit", "field"] },
      isSettled: false,
    });
  });
  it("goes from a draft to a confirmed change", () => {
    const draft = run(given, [decide(orbit)]);
    expect(show(given, "card", draft).status).toBe("send");
    expect(state(draft)).toBe("draft");
    const sent = run(given, [sendAll], draft);
    expect(show(given, "card", sent)).toMatchObject({
      status: "building",
      changes: ["banner"],
      variations: [],
    });
    expect(texts(given, "card", sent)[0]).toBe(
      "changes: The change for Banner is not built yet.",
    );
    const built = run(given, [addressed], sent);
    expect(createReview(given, built).changes[0]).toMatchObject({
      state: "addressed",
      addressed: { by: "Codex", text: "Built it.", at: NOW },
    });
    expect(show(given, "card", built).variations).toHaveLength(6);
    expect(texts(given, "card", built)[0]).toBe(
      "changes: Confirm the change for Banner.",
    );
    const done = run(given, [markAll("card"), confirm()], built);
    expect(state(done)).toBe("done");
    // The reviewer approved the variations of this same code.
    expect(texts(given, "card", done)).toEqual([
      "dependencies: Button is not approved.",
      "checks: Check 6 more variations.",
    ]);
    expect(show(given, "card", done).changes).toEqual([]);
  });
  it("starts again with another choice, and not with the same one", () => {
    const done = run(given, [
      decide(orbit),
      sendAll,
      confirm(),
      markAll("card"),
    ]);
    expect(run(given, [decide(orbit)], done)).toBe(done);
    const other = run(given, [decide(field)], done);
    expect(state(other)).toBe("draft");
    expect(state(run(given, [decide(orbit)], other))).toBe("draft");
    expect(other.approved).toEqual({});
    const open = run(given, [decide(null)], done);
    expect(show(given, "card", open).status).toBe("decide");
  });
  it("refuses an answer to anything older", () => {
    const refusal = "Banner changed after you opened it. Look at it again.";
    const versionOf = (from: Facts, saved: SavedReview) =>
      createReview(from, saved).decisions[0]?.version ?? "";
    const old = run(given, [decide(orbit), sendAll, addressed]);
    const version = versionOf(given, old);
    const again: AskedAction = {
      type: "mark-addressed",
      decision: "banner",
      text: "Built it again.",
    };
    const reworded = facts({
      decisions: [{ ...banner, options: { ...banner.options, orbit: "Pink" } }],
    });
    const newer: [Facts, SavedReview][] = [
      // The reviewer chose something else in another studio.
      [given, run(given, [decide(field)], old)],
      [given, run(given, [confirm()], old)],
      [given, run(given, [again], old)],
      [reworded, old],
    ];
    for (const [from, saved] of newer)
      for (const action of [confirm(), confirm(false), decide(field)])
        expect(
          errorOf(from, { ...action, version } as AskedAction, saved),
        ).toBe(refusal);
    expect(
      errorOf(given, { ...confirm(), version } as AskedAction, old),
    ).toBeNull();
    // Another decision, or a mark, changes nothing about this one.
    expect(versionOf(given, run(given, [report("button")], old))).toBe(version);
  });
  it("can be sent back", () => {
    expect(errorOf(given, confirm(false), run(given, [decide(orbit)]))).toBe(
      "Send the change for Banner before you ask for it again.",
    );
    const back = run(given, [
      decide(orbit),
      sendAll,
      addressed,
      markAll("card"),
      confirm(false),
    ]);
    expect(createReview(given, back).changes[0]).toMatchObject({
      state: "sent",
      addressed: null,
    });
    expect(back.approved).toEqual({});
  });
  const sendOne = (decision: string, version = "unknown"): AskedAction => ({
    type: "send-feedback",
    comments: [],
    changes: [{ decision, version }],
  });
  it("sends only the listed drafts, as the reviewer saw them", () => {
    const two = facts({
      decisions: [banner, { ...banner, id: "icon", name: "Icon" }],
    });
    const before = run(two, [decide(orbit), decide(orbit, "icon")]);
    const { version } = createReview(two, before).decisions[1]!;
    const saved = run(two, [sendOne("icon", version)], before);
    expect(
      createReview(two, saved).changes.map(({ state: found }) => found),
    ).toEqual(["draft", "sent"]);
    expect(errorOf(given, sendOne("x"))).toBe('There is no decision "x".');
    expect(errorOf(given, sendOne("banner"))).toBe(
      "Settle the decision Banner first.",
    );
    // Another studio chose something else, and nobody asked to send that.
    const other = run(two, [decide(field, "icon")], before);
    const result = send(
      createReview(two, other),
      sendOne("icon", version),
      reviewer,
      NOW,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("Icon"),
    });
  });
  it("ends the approvals of its items and their users, also when it goes back", () => {
    const recorded = [answered(orbit)];
    const approved = facts({
      decisions: [banner],
      approvals: {
        button: approval("button"),
        card: approval("card", { decisions: recorded }),
        page: approval("page"),
      },
    });
    expect(show(approved, "page").status).toBe("approved");
    const other = run(approved, [decide(field)]);
    expect(show(approved, "card", other)).toMatchObject({
      status: "send",
      approval: { outdated: ["The decision Banner changed"] },
    });
    const back = run(approved, [decide(orbit), sendAll, confirm()], other);
    for (const id of ["card", "page"])
      expect(show(approved, id, back).approval?.outdated).toHaveLength(1);
    expect(show(approved, "button", back).status).toBe("approved");
    // A later approval counts again.
    const later = {
      ...approved,
      approvals: {
        ...approved.approvals,
        card: approval("card", {
          decisions: recorded,
          approvedAt: new Date(NOW + 1000).toISOString(),
        }),
      },
    };
    expect(show(later, "card", back).status).toBe("approved");
  });
  it("is new when the approval does not know it", () => {
    expect(
      show(
        facts({ decisions: [banner], approvals: { card: approval("card") } }),
        "card",
      ).approval?.outdated,
    ).toEqual(["The decision Banner is new"]);
  });
  it("comes from an approval file in a fresh clone", () => {
    const clone = facts({
      decisions: [banner],
      approvals: {
        card: approval("card", {
          decisions: [answered(field)],
        }),
      },
    });
    expect(createReview(clone, EMPTY_REVIEW).changes[0]).toMatchObject({
      state: "done",
      steps: [
        expect.stringContaining("Green ticket"),
        expect.any(String),
        expect.any(String),
      ],
    });
    // An older answer of this machine loses, and a newer one wins.
    const old = run(given, [decide(orbit)], EMPTY_REVIEW, 1000);
    const chosen = (saved: SavedReview) =>
      createReview(clone, saved).decisions[0]?.choice?.keep;
    expect(chosen(old)).toEqual(["field"]);
    // Also when this machine's clock is behind.
    expect(chosen(run(clone, [decide(orbit)], EMPTY_REVIEW, 1000))).toEqual([
      "orbit",
    ]);
  });
  it.each<[string, Choice]>([
    ["no design", { keep: [], as: "test", split: {} }],
    ["no shares", { keep: ["orbit", "field"], as: "test", split: {} }],
    [
      "wrong shares",
      { keep: ["orbit", "field"], as: "test", split: { orbit: 1, field: 1 } },
    ],
    [
      "the same design twice",
      { keep: ["orbit", "orbit"], as: null, split: {} },
    ],
    [
      "one design twice in a test",
      {
        keep: ["orbit", "field", "field"],
        as: "test",
        split: { orbit: 50, field: 50 },
      },
    ],
    ["a way to ship one design", { keep: ["orbit"], as: "prop", split: {} }],
    [
      "shares for one design",
      { keep: ["orbit"], as: null, split: { orbit: 100 } },
    ],
    [
      "a share for a removed design",
      {
        keep: ["orbit", "field"],
        as: "test",
        split: { orbit: 50, field: 50, broad: 0 },
      },
    ],
  ])("is not settled by a saved choice with %s", (_, choice) => {
    const progress = {
      question: questionOf(banner, facts().designs),
      choice,
      isSent: true,
      addressed: null,
      isDone: true,
      at: NOW,
    };
    const clone = facts({
      decisions: [{ ...banner, items: ["button"] }],
      approvals: {
        button: approval("button", {
          decisions: [answered(choice)],
        }),
      },
    });
    for (const [from, saved] of [
      [clone, EMPTY_REVIEW],
      [
        { ...clone, approvals: {} },
        { ...EMPTY_REVIEW, decisions: { banner: progress } },
      ],
    ] as const) {
      expect(show(from, "button", saved).status).toBe("decide");
      expect(createReview(from, saved).decisions[0]).toMatchObject({
        choice: null,
        isSettled: false,
      });
    }
  });
  it("keeps a saved choice when the designs get another order", () => {
    const both: Choice = { keep: ["orbit", "field"], as: null, split: {} };
    const saved = run(given, [decide(both)]);
    const turned = { ...given, designs: given.designs.toReversed() };
    expect(createReview(turned, saved).decisions[0]?.choice).toEqual({
      ...both,
      keep: ["field", "orbit"],
    });
  });
  it("opens again when the kept design is gone", () => {
    const saved = run(given, [decide(orbit)]);
    const without = facts({
      decisions: [{ ...banner, options: { field: "Green ticket" } }],
    });
    expect(createReview(without, saved).decisions[0]?.choice).toBeNull();
    expect(createReview(given, saved).decisions[0]?.choice).toEqual(orbit);
  });
  it.each<[string, Partial<Decision>]>([
    ["name", { name: "Header" }],
    ["option", { options: { ...banner.options, orbit: "Orange banner" } }],
  ])("opens again when its %s says something else", (_, change) => {
    const edited = { decisions: [{ ...banner, ...change }] };
    const mine = run(given, [decide(orbit), sendAll, confirm()]);
    expect(createReview(facts(edited), mine).decisions[0]).toMatchObject({
      choice: null,
      isSettled: false,
    });
    expect(createReview(given, mine).changes[0]?.state).toBe("done");
    // The same for an answer that only the approval file has.
    const approvals = {
      button: approval("button"),
      card: approval("card", { decisions: [answered(orbit)] }),
    };
    expect(show(facts({ decisions: [banner], approvals }), "card").status).toBe(
      "approved",
    );
    const reopened = facts({ ...edited, approvals });
    expect(show(reopened, "card")).toMatchObject({ status: "decide" });
    // The same choice for the new text does not bring the approval back.
    const again = run(reopened, [decide(orbit), sendAll, confirm()]);
    expect(show(reopened, "card", again).approval?.outdated).toContain(
      `The decision ${change.name ?? "Banner"} changed`,
    );
  });
  it("leaves the approval of its items alone when it is gone", () => {
    const approvals = {
      button: approval("button"),
      card: approval("card", { decisions: [answered(orbit)] }),
    };
    expect(show(facts({ approvals }), "card")).toMatchObject({
      status: "approved",
      approval: { outdated: [] },
    });
    // The reviewer wanted another design before someone removed the decision.
    const saved = {
      ...EMPTY_REVIEW,
      ended: {
        card: {
          approvedAt: approvals.card.approvedAt,
          reason: "The decision Banner changed",
        },
      },
    };
    expect(show(facts({ approvals }), "card", saved).status).toBe("outdated");
  });
  it("lists the steps for each way to ship", () => {
    const steps = (choice: Choice) =>
      createReview(given, run(given, [decide(choice)])).changes[0]?.steps;
    expect(steps(orbit)).toEqual([
      'Use Orbit ("Red banner") in Card.',
      "Update the stories and tests that show another option.",
      'Remove Field ("Green ticket") and Broad ("Blue block") from the code, stories and tests of Card.',
    ]);
    expect(
      steps({ keep: ["orbit", "field", "broad"], as: "prop", split: {} }),
    ).toEqual([
      'Add a prop to Card that selects Orbit ("Red banner"), Field ("Green ticket"), and Broad ("Blue block").',
      "Add a story for each option.",
      "Test each option and the default.",
    ]);
    expect(
      steps({
        keep: ["orbit", "field"],
        as: "test",
        split: { orbit: 30, field: 70 },
      })?.[0],
    ).toBe(
      'Run an A/B test in Card with Orbit ("Red banner") at 30% and Field ("Green ticket") at 70%.',
    );
  });
  it.each<[string, Choice, string]>([
    [
      "an unknown design",
      { keep: ["constructor"], as: null, split: {} },
      "no option",
    ],
    ["no design", { keep: [], as: null, split: {} }, "at least one"],
    [
      "a design twice",
      { keep: ["orbit", "orbit"], as: null, split: {} },
      "only once",
    ],
    [
      "shares below 100",
      { keep: ["orbit", "field"], as: "test", split: { orbit: 1, field: 2 } },
      "add up to 100",
    ],
    [
      "a share of 0",
      { keep: ["orbit", "field"], as: "test", split: { orbit: 100, field: 0 } },
      "above 0",
    ],
    [
      "a broken share",
      {
        keep: ["orbit", "field"],
        as: "test",
        split: { orbit: 50.5, field: 49.5 },
      },
      "whole number",
    ],
  ])("refuses %s", (_, choice, error) => {
    expect(errorOf(given, decide(choice))).toContain(error);
  });
});

describe("a planned item", () => {
  it("has no variations before Storybook has its component", () => {
    const given = facts({
      items: [item("button", "Button", { isBuilt: false })],
    });
    expect(show(given, "button")).toMatchObject({
      status: "building",
      variations: [],
    });
    expect(texts(given, "button")).toEqual([
      "changes: Storybook has no stories for the built Button.",
    ]);
    expect(errorOf(given, markAll("button"))).toContain("no variations yet");
  });
});

describe("an approved item", () => {
  const given = facts({ approvals: { button: approval("button") } });
  it("keeps its review until the approval is withdrawn", () => {
    expect(errorOf(given, markAll("button", false))).toContain("Withdraw");
    expect(
      errorOf(given, {
        type: "waive",
        item: "button",
        story: "default",
        rule: "x",
        isWaived: true,
      }),
    ).toContain("Withdraw");
    expect(run(given, [markAll("button")])).toBe(EMPTY_REVIEW);
  });
  it("keeps the decisions and variations after a withdrawal in a clone", () => {
    const clone = facts({
      decisions: [{ ...banner, items: ["button"] }],
      approvals: {
        button: approval("button", {
          decisions: [{ ...answered(orbit), items: ["button"] }],
          waived: [{ story: "default", rule: "region" }],
        }),
      },
    });
    const kept = keepApproval(createReview(clone, EMPTY_REVIEW), "button", NOW);
    const review = createReview({ ...clone, approvals: {} }, kept);
    expect(review.changes[0]?.state).toBe("done");
    expect(review.waivers("button")).toEqual([
      { story: "default", rule: "region" },
    ]);
    expect(review.review("button").missing.map(({ text }) => text)).toEqual([
      "Check 6 more variations.",
    ]);
  });
  it("moves its entries to a new id", () => {
    const saved = run(facts(), [markAll("button"), report("button")]);
    const moved = renameItem(saved, "button", "ui-button");
    expect(Object.keys(moved.approved)).toEqual(["ui-button"]);
    expect(Object.keys(moved.checks)).toEqual(["ui-button"]);
    expect(renameItem(saved, "button", "button")).toEqual(saved);
  });
});

describe("an unknown id", () => {
  it.each<[AskedAction, string]>([
    [markAll("x"), 'no item "x"'],
    [report("constructor"), 'no item "constructor"'],
    [report("button", [], ["gone/phone/dark"]), 'no variation "gone/'],
    [decide(orbit, "x"), 'no decision "x"'],
    [
      {
        type: "waive",
        item: "button",
        story: "x",
        rule: "r",
        isWaived: true,
      },
      'no story "x"',
    ],
  ])("is refused in %o", (action, error) => {
    expect(errorOf(facts(), action)).toContain(error);
  });
});

describe("a decision that changes after its answer", () => {
  const given = facts({ decisions: [banner] });
  const built = run(given, [
    decide(orbit),
    sendAll,
    { type: "confirm-change", decision: "banner", isDone: true },
  ]);
  const shown = (change: Partial<Decision>, saved = built, approvals = {}) => {
    const review = createReview(
      facts({ decisions: [{ ...banner, ...change }], approvals }),
      saved,
    );
    return [review.decisions[0]!.choice, review.changes[0]?.state];
  };
  it("is open again after another description", () => {
    expect(shown({})).toEqual([orbit, "done"]);
    expect(shown({ description: "In the dark theme" })).toEqual([
      null,
      undefined,
    ]);
  });
  it("needs its change again in an item that was added", () => {
    expect(shown({ items: ["card", "page"] })).toEqual([orbit, "draft"]);
    const approvals = {
      card: approval("card", { decisions: [answered(orbit)] }),
    };
    expect(shown({}, EMPTY_REVIEW, approvals)).toEqual([orbit, "done"]);
    expect(shown({ items: ["card", "page"] }, EMPTY_REVIEW, approvals)).toEqual(
      [orbit, "draft"],
    );
  });
  it("follows an item that gets another id", () => {
    expect(
      shown({ items: ["ui-card"] }, renameItem(built, "card", "ui-card")),
    ).toEqual([orbit, "done"]);
  });
  const shownIn = (design: string, id: string): ItemVersion => ({
    design,
    file: `src/${id}.stories.tsx`,
    stories: [{ id: `${id}--default`, slug: "default", name: "Default" }],
  });
  it("has another version after two designs swap their stories", () => {
    const [before, after] = [
      ["a", "b"],
      ["b", "a"],
    ].map(([first, second]) =>
      createReview(
        {
          ...given,
          items: given.items.map((each) => ({
            ...each,
            versions: [shownIn("orbit", first!), shownIn("field", second!)],
          })),
        },
        built,
      ),
    );
    expect(after!.decisions[0]!.version).not.toBe(
      before!.decisions[0]!.version,
    );
    expect(after!.review("card").source).not.toBe(
      before!.review("card").source,
    );
    // The agent removes a story after the change, so the answer still counts.
    expect(after!.changes[0]?.state).toBe("done");
  });
  it("asks to keep the stories of the designs until the approval", () => {
    const steps = createReview(
      {
        ...given,
        items: given.items.map((each) => ({
          ...each,
          versions: [shownIn("orbit", "a"), shownIn("field", "b")],
        })),
      },
      built,
    ).changes[0]?.steps;
    expect(steps?.slice(-2)).toEqual([
      expect.stringMatching(/^Remove .* from the code and tests of /),
      expect.stringMatching(
        /^Until the reviewer has approved .*, keep the stories of each design/,
      ),
    ]);
  });
  it("is open again after a design got another name", () => {
    const [first, second, third] = given.designs;
    const swapped = {
      ...given,
      designs: [
        { ...first!, name: second!.name },
        { ...second!, name: first!.name },
        third!,
      ],
    };
    const [before, after] = [given, swapped].map((each) =>
      createReview(each, built),
    );
    expect(before!.changes[0]?.state).toBe("done");
    expect(after!.decisions[0]).toMatchObject({ choice: null });
    expect(after!.decisions[0]!.version).not.toBe(
      before!.decisions[0]!.version,
    );
    expect(after!.review("card").source).not.toBe(
      before!.review("card").source,
    );
    const approvals = {
      card: approval("card", { decisions: [answered(orbit)] }),
    };
    expect(show({ ...swapped, approvals }, "card").status).toBe("decide");
  });
});

describe("a waiver of a story that did not render", () => {
  const error = [{ rule: "error", text: "x" }];
  const waiver = { story: "default", rule: "error" };
  it("does not count in the saved review or in an approval file", () => {
    const failed = run(facts(), [markAll("button"), report("button", error)]);
    const saved = {
      ...failed,
      waived: { button: { rules: [waiver], at: NOW } },
    };
    expect(texts(facts(), "button", saved)).toEqual([
      "checks: Default shows an error.",
    ]);
    const approved = facts({
      approvals: { button: approval("button", { waived: [waiver] }) },
    });
    expect(show(approved, "button", failed).status).toBe("ready");
  });
});

describe("a result that is not complete", () => {
  const unchecked = { rule: "unchecked", text: "Axe sent no report." };
  const play = { rule: "play", text: "The menu did not open." };
  const waiver = { story: "default", rule: "unchecked" };
  const waivePlay: AskedAction = {
    type: "waive",
    item: "button",
    story: "default",
    rule: "play",
    isWaived: true,
  };
  it("opens a check that passed before", () => {
    const passed = run(facts(), [markAll("button"), report("button", [])]);
    expect(texts(facts(), "button", passed)).toEqual([]);
    const rerun = run(facts(), [report("button", [unchecked])], passed);
    expect(texts(facts(), "button", rerun)).toEqual([
      "checks: The checks of Default are not complete.",
    ]);
  });
  it("stays open next to a waived failure", () => {
    const failed = run(facts(), [
      markAll("button"),
      report("button", [play, unchecked]),
    ]);
    expect(texts(facts(), "button", failed)).toEqual([
      "checks: The play function of Default fails.",
      "checks: The checks of Default are not complete.",
    ]);
    expect(texts(facts(), "button", run(facts(), [waivePlay], failed))).toEqual(
      ["checks: The checks of Default are not complete."],
    );
  });
  it("has no waiver", () => {
    const failed = run(facts(), [
      markAll("button"),
      report("button", [unchecked]),
    ]);
    expect(
      send(
        createReview(facts(), failed),
        { ...waivePlay, rule: "unchecked" },
        reviewer,
        NOW,
      ).ok,
    ).toBe(false);
    const saved = {
      ...failed,
      waived: { button: { rules: [waiver], at: NOW } },
    };
    expect(texts(facts(), "button", saved)).toEqual([
      "checks: The checks of Default are not complete.",
    ]);
  });
  it("ends an approval until the checks ran again", () => {
    const approved = facts({ approvals: { button: approval("button") } });
    const status = (...issues: (typeof play)[][]) =>
      show(
        approved,
        "button",
        run(
          approved,
          issues.map((found) => report("button", found)),
        ),
      ).status;
    expect(status([unchecked])).toBe("ready");
    // It must not hide what an earlier run found.
    expect(status([play], [unchecked])).toBe("ready");
    expect(status([unchecked], [])).toBe("approved");
  });
  it("counts for a docs item too", () => {
    const docsFacts = facts({
      items: [
        item("foundations", "Foundations", {
          kind: "docs",
          stories: [{ id: "foundations--docs", name: "Docs", slug: "docs" }],
        }),
      ],
      sources: {
        foundations: {
          files: { "src/design/Foundations.mdx": "h1" },
          uses: [],
          source: "s1",
        },
      },
    });
    const docsVariations = [
      "docs/desktop/light",
      "docs/desktop/dark",
      "docs/tablet/light",
      "docs/tablet/dark",
      "docs/phone/light",
      "docs/phone/dark",
    ] as const;
    const source = createReview(docsFacts, EMPTY_REVIEW).review(
      "foundations",
    ).source;
    const saved = run(docsFacts, [
      {
        type: "mark-variations",
        item: "foundations",
        source,
        variations: [...docsVariations],
        isApproved: true,
      },
      {
        type: "report-checks",
        item: "foundations",
        source,
        results: docsVariations.map((variation) => ({
          variation,
          issues: [unchecked],
        })),
      },
    ]);
    expect(texts(docsFacts, "foundations", saved)).toEqual([
      "checks: The checks of Docs are not complete.",
    ]);
  });
});

describe("agents", () => {
  const seen = { comment: "x", version: "v" };
  const actions: Record<BookAction["type"], BookAction> = {
    decide: { type: "decide", decision: "x", version: "v", choice: null },
    "confirm-change": {
      type: "confirm-change",
      decision: "x",
      version: "v",
      isDone: true,
    },
    "mark-variations": {
      type: "mark-variations",
      item: "x",
      source: "s",
      variations: [],
      isApproved: true,
    },
    waive: {
      type: "waive",
      item: "x",
      source: "s",
      story: "x",
      rule: "x",
      isWaived: true,
    },
    approve: { type: "approve", item: "x", source: "s", plan: "p" },
    withdraw: { type: "withdraw", item: "x", approvedAt: "t", plan: "p" },
    "report-checks": {
      type: "report-checks",
      item: "x",
      source: "s",
      results: [],
    },
    "mark-addressed": { type: "mark-addressed", decision: "x", text: "x" },
    "add-comment": {
      type: "add-comment",
      item: "x",
      place: { view: "site", path: "/", device: "phone", theme: "dark" },
      element: null,
      text: "x",
      severity: "blocking",
      source: "s",
      earlierMoves: ["button 2026-01-01"],
    },
    "edit-comment": {
      ...seen,
      type: "edit-comment",
      text: "x",
      severity: "blocking",
    },
    "delete-comment": { ...seen, type: "delete-comment" },
    reply: { type: "reply", comment: "x", text: "x" },
    "resolve-comment": { ...seen, type: "resolve-comment", isResolved: true },
    "send-feedback": { type: "send-feedback", comments: [], changes: [] },
    "address-comment": { type: "address-comment", comment: "x", text: "x" },
    "report-comment": {
      ...{ type: "report-comment", item: "x", text: "x" },
      severity: "blocking",
    },
  };
  it("can only write and answer comments, and report what is fixed", () => {
    const allowed = (actor: Actor) =>
      Object.values(actions)
        .filter((action) => refuseActor(actor, action) === null)
        .map(({ type }) => type);
    expect(allowed(agent)).toEqual([
      "mark-addressed",
      "reply",
      "address-comment",
      "report-comment",
    ]);
    expect(allowed(reviewer)).toHaveLength(13);
  });
  it("cannot see or finish a draft", () => {
    const given = facts({ decisions: [banner] });
    const draft = run(given, [decide(orbit)]);
    expect(errorOf(given, addressed, draft)).toBe(
      'No sent change has the id "banner".',
    );
    const done = run(given, [sendAll, confirm()], draft);
    expect(errorOf(given, addressed, done)).toContain("already confirmed");
  });
  it("end approvals only with the first report of a change", () => {
    const given = facts({ decisions: [banner] });
    const saved = run(given, [
      decide(orbit),
      sendAll,
      addressed,
      markAll("card"),
      addressed,
    ]);
    expect(show(given, "card", saved).variations[0]?.isApproved).toBe(true);
  });
});

describe("affectedItems", () => {
  it("includes the items that use a decided one", () => {
    const review = createReview(facts({ decisions: [banner] }), EMPTY_REVIEW);
    const saved = (action: AskedAction) =>
      withSeen<SavedAction>(action, describeReview(review));
    expect([...affectedItems(review, saved(decide(orbit)))]).toEqual([
      "card",
      "page",
    ]);
    expect([...affectedItems(review, saved(markAll("card")))]).toEqual([
      "card",
    ]);
    const waiver: AskedAction = {
      type: "waive",
      item: "card",
      story: "default",
      rule: "x",
      isWaived: false,
    };
    expect([...affectedItems(review, saved(waiver))]).toEqual(["card", "page"]);
  });
});
