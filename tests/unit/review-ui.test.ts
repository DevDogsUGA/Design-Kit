import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Comment } from "../../src/review/comments";
import type {
  ApprovalState,
  ItemReview,
  ItemStatus,
  ReviewState,
  Variation,
  StudioAction,
  VariationKey,
} from "../../src/review/contract";
import type { ReviewItem } from "../../src/review/items";
import { mergeDevices } from "../../src/review/project";
import { createReview, EMPTY_REVIEW } from "../../src/review/rules";
import {
  ApprovalNote,
  ApproveButton,
  refusedApproval,
  ApproveStep,
  PromotionNote,
  WithdrawalNote,
} from "../../src/review/ui/approve";
import { StudioContext, type Studio } from "../../src/review/ui/context";
import { createActionQueue } from "../../src/review/ui/data";
import { ReviewPanel } from "../../src/review/ui/review-panel";
import { mcpSettings } from "../../src/review/ui/feedback";
import {
  evenSplit,
  keepDesigns,
  toggleDesign,
  withShare,
} from "../../src/review/ui/choice";
import { layoutGraph, NODE } from "../../src/review/ui/graph";
import { nextGroup, rowsOf, variationsIn } from "../../src/review/ui/groups";
import {
  type Command,
  filterFor,
  nameOf,
  searchCommands,
} from "../../src/review/ui/palette-search";
import {
  previewsOf,
  settlePicks,
  type ShownPreview,
  sightOf,
} from "../../src/review/ui/previews";
import { describeReopened } from "../../src/review/ui/settings";
import {
  countOpen,
  emphasisOf,
  findAfterMove,
  firstOpenStep,
  firstToReview,
  isCovered,
  isStepDone,
  isWithAgents,
  nextDependency,
  nothingOpenText,
  otherChanges,
  reopenedBy,
  reviewSections,
  SHOWN_STATUSES,
  shownStatus,
  storyTagText,
  waitsForComment,
} from "../../src/review/ui/status";

const designs = [{ id: "orbit" }, { id: "field" }, { id: "broad" }];
const total = (split: Record<string, number>) =>
  Object.values(split).reduce((sum, value) => sum + value, 0);

describe("a design choice", () => {
  it("keeps designs in their order, and opens again without any", () => {
    const one = toggleDesign(null, "field", designs);
    expect(one).toEqual({ keep: ["field"], as: null, split: {} });
    const two = toggleDesign(one, "orbit", designs);
    expect(two).toEqual({ keep: ["orbit", "field"], as: null, split: {} });
    expect(toggleDesign(one, "field", designs)).toBeNull();
  });
  it("splits a test evenly, and again when a design joins or leaves", () => {
    const test = keepDesigns(["orbit", "field", "broad"], "test", designs);
    expect(test?.split).toEqual({ orbit: 34, field: 33, broad: 33 });
    expect(toggleDesign(test, "broad", designs)).toEqual({
      keep: ["orbit", "field"],
      as: "test",
      split: { orbit: 50, field: 50 },
    });
    expect(keepDesigns(["orbit"], "test", designs)?.as).toBeNull();
  });
  it.each([1, 20, 50, 77, 98, 100, -4])("adds up to 100 with %d", (percent) => {
    const split = withShare(
      evenSplit(["orbit", "field", "broad"]),
      "field",
      percent,
    );
    expect(total(split)).toBe(100);
    expect(Object.keys(split)).toEqual(["orbit", "field", "broad"]);
    expect(Math.min(...Object.values(split))).toBeGreaterThanOrEqual(1);
    expect(split.field).toBe(Math.max(1, Math.min(98, percent)));
  });
  it("keeps the proportions of the others", () => {
    expect(withShare({ a: 60, b: 30, c: 10 }, "c", 40)).toEqual({
      a: 40,
      b: 20,
      c: 40,
    });
  });
});

describe("the next group of variations", () => {
  const devices = ["desktop", "phone"] as const;
  const themes = ["light", "dark"] as const;
  function list(approved: string[] = []): Variation[] {
    return ["one", "two", "three"].flatMap((story) =>
      devices.flatMap((device) =>
        themes.map((theme) => {
          const key = `${story}/${device}/${theme}` as const;
          const isApproved = approved.some((start) => key.startsWith(start));
          return { key, story, device, theme, isApproved, issues: null };
        }),
      ),
    );
  }
  const group = (stories: string[]) => ({
    stories,
    devices: [...devices] as ["desktop", "phone"],
    themes: [...themes] as ["light", "dark"],
  });
  const whole = { stories: 1, devices, themes };
  const next = (
    variations: Variation[],
    from: Parameters<typeof variationsIn>[1] | null,
    size: Parameters<typeof nextGroup>[2] = whole,
  ) =>
    nextGroup(variations, from ? variationsIn({ variations }, from) : [], size);

  it("shows one story with all its devices and themes", () => {
    expect(next(list(), null)).toEqual(group(["one"]));
    expect(next(list(["one"]), group(["one"]))).toEqual(group(["two"]));
  });
  it("starts again at the top, and ends when all is approved", () => {
    expect(next(list(["three"]), group(["three"]))).toEqual(group(["one"]));
    expect(next(list(["o", "t"]), group(["three"]))).toBeNull();
  });
  it("shows a whole story again when one of its variations is left", () => {
    const left = list(["one", "two/desktop", "two/phone/light", "three"]);
    expect(next(left, group(["one"]))).toEqual(group(["two"]));
  });
  it("keeps the selected device, then goes on with the others", () => {
    const phone = {
      stories: ["one"],
      devices: ["phone"] as ["phone"],
      themes: [...themes] as ["light", "dark"],
    };
    const size = { stories: 1, devices: phone.devices, themes };
    expect(next(list(["one/phone"]), phone, size)).toEqual({
      ...phone,
      stories: ["two"],
    });
    const rest = list(["one/phone", "two/phone", "three/phone"]);
    expect(next(rest, { ...phone, stories: ["three"] }, size)).toEqual({
      ...phone,
      devices: ["desktop"],
    });
  });
  it("skips a variation that waits for a comment", () => {
    const one = {
      stories: ["one"],
      devices: ["desktop"] as ["desktop"],
      themes: ["light"] as ["light"],
    };
    const size = { stories: 1, devices: one.devices, themes: one.themes };
    const first = variationsIn({ variations: list() }, one);
    const skipped = new Set(["one/desktop/dark"] as const);
    expect(nextGroup(list(), first, size, skipped)).toEqual({
      ...one,
      devices: ["phone"],
    });
    const rest = list(["one/desktop/light", "one/phone", "two", "three"]);
    expect(nextGroup(rest, first, size, skipped)).toBeNull();
  });
  it("keeps the number of stories", () => {
    const size = { ...whole, stories: 2 };
    expect(next(list(), null, size)).toEqual(group(["one", "two"]));
    expect(next(list(["one", "two"]), group(["one", "two"]), size)).toEqual(
      group(["three"]),
    );
  });
  it("moves one variation along its row", () => {
    const one = {
      stories: ["one"],
      devices: ["desktop"] as ["desktop"],
      themes: ["light"] as ["light"],
    };
    const size = { stories: 1, devices: one.devices, themes: one.themes };
    expect(next(list(["one/desktop/light"]), one, size)).toEqual({
      ...one,
      themes: ["dark"],
    });
  });
  it("makes one row for each story", () => {
    expect(
      rowsOf(list()).map(({ story, cells }) => [story, cells.length]),
    ).toEqual([
      ["one", 4],
      ["two", 4],
      ["three", 4],
    ]);
  });
});

const review = (
  status: ItemStatus,
  more: Partial<ItemReview> = {},
): ItemReview => ({
  status,
  source: "now",
  code: "now",
  earlierMoves: [],
  uses: [],
  usedBy: [],
  decisions: [],
  changes: [],
  variations: [],
  missing: [],
  approval: null,
  promoted: null,
  ...more,
});
const approvalOf = (standing: ApprovalState["standing"]): ApprovalState => ({
  ...{ by: "Ada", at: "2026-12-25T10:00:00Z", standing },
  ...{ outdated: [], reasons: [] },
});
const state = (items: Record<string, ItemReview>): ReviewState => ({
  revision: 1,
  reviewer: null,
  project: { items: [], devices: mergeDevices(), colorSchemes: ["light"] },
  designs: [],
  decisions: [],
  changes: [],
  items,
  comments: [],
  hasAgent: false,
  approving: null,
  problems: [],
});

describe("what the previews show", () => {
  const key = "plain/phone/light";
  const preview = (more: Partial<ShownPreview> = {}): ShownPreview => ({
    item: "tag",
    variation: key,
    storyId: "tag--plain",
    code: "now",
    hasRendered: true,
    run: 0,
    ...more,
  });
  const sight = (...found: ShownPreview[]) =>
    sightOf(
      new Map(found.map((one, index) => [String(index), one])),
      "tag",
      review("ready"),
      { key },
    );
  it("counts a preview only when its page opened for the current code", () => {
    expect(sight(preview())).toBe("seen");
    expect(sight()).toBe("loading");
    // Another phone width gives the item another code.
    expect(sight(preview({ code: "before" }))).toBe("loading");
    expect(sight(preview({ code: null }))).toBe("loading");
  });
  it("counts no preview of an earlier Storybook", () => {
    const previews = new Map([
      ["old", preview()],
      ["new", preview({ run: 1 })],
    ]);
    expect([...previewsOf(previews, 1).keys()]).toEqual(["new"]);
  });
  it("does not mix up items or variations", () => {
    expect(sight(preview({ item: "chip" }))).toBe("loading");
    expect(sight(preview({ variation: "plain/desktop/light" }))).toBe(
      "loading",
    );
  });
  it("knows a preview that shows an error", () => {
    expect(sight(preview({ hasRendered: false }))).toBe("failed");
  });

  const variation: Variation = {
    ...{ key, story: "plain", device: "phone", theme: "light" },
    isApproved: false,
    issues: null,
  };
  function settle({
    code = "now",
    source = "later",
    isShown = true,
    isApproved = false,
    found = [preview()],
    pickedRun = 0,
    run = 0,
  }) {
    const mine = { ...variation, isApproved };
    const picked = { item: "tag", key, code, source, run: pickedRun };
    const args = {
      picks: [picked],
      run,
      item: { id: "tag", name: "Tag" },
      review: review("ready", { source: "later", variations: [mine] }),
      shown: isShown ? [mine] : [],
      previews: new Map(found.map((one, index) => [String(index), one])),
    };
    const { waiting, ready, reason } = settlePicks(args);
    return [waiting.length, ready.length, reason];
  }
  it("sends a click after its preview has rendered", () => {
    expect(settle({ found: [] })).toEqual([1, 0, null]);
    expect(settle({})).toEqual([0, 1, null]);
    expect(settle({ isApproved: true })).toEqual([0, 0, null]);
  });
  it("drops a click on something that the reviewer never saw", () => {
    const dropped = (text: string) => [0, 0, expect.stringContaining(text)];
    expect(settle({ found: [preview({ hasRendered: false })] })).toEqual(
      dropped("did not render"),
    );
    expect(settle({ code: "before", source: "before" })).toEqual(
      dropped("Tag changed"),
    );
    expect(settle({ isShown: false })).toEqual(dropped("left the screen"));
  });
  it("drops a variation click when Storybook starts again", () => {
    const dropped = [0, 0, expect.stringContaining("click again")];
    expect(settle({ run: 1, found: [] })).toEqual(dropped);
    expect(settle({ run: 1, found: [preview({ run: 1 })] })).toEqual(dropped);
    expect(
      settle({ run: 1, pickedRun: 1, found: [preview({ run: 1 })] }),
    ).toEqual([0, 1, null]);
  });
  it("drops a click when a decision changed after it", () => {
    // The decision gives the item another source and the same code.
    const dropped = [0, 0, expect.stringContaining("A decision about Tag")];
    expect(settle({ source: "before" })).toEqual(dropped);
    expect(settle({ source: "before", found: [] })).toEqual(dropped);
  });
});

describe("the review list", () => {
  const item = (id: string): ReviewItem => ({
    id,
    name: id,
    group: "Components",
    kind: "component",
    file: `${id}.stories.tsx`,
    status: null,
    stories: [{ id: `${id}--a`, slug: "a", name: "A" }],
    otherFiles: [],
    isBuilt: true,
    versions: [],
  });
  const items = ["a", "b", "c", "d", "new"].map(item);
  const current = state({
    a: review("waiting"),
    b: review("approved"),
    c: review("ready"),
    d: review("decide"),
  });
  it("puts what the reviewer can do first, and leaves out the approved", () => {
    expect(
      reviewSections(items, current).map(({ title, items }) => [
        title,
        ...items.map(({ id }) => id),
      ]),
    ).toEqual([
      ["Ready to review", "c"],
      ["Needs design decisions", "d"],
      ["Waiting on dependencies", "a"],
    ]);
    expect(firstToReview(items, current)?.id).toBe("c");
    expect(firstToReview(items, state({ a: review("approved") }))).toBeNull();
    // Open feedback is the reviewer's own, so it comes before all else.
    const feedback = state({ ...current.items, new: review("feedback") });
    expect(reviewSections(items, feedback)[0]?.title).toBe("With feedback");
    expect(firstToReview(items, feedback)?.id).toBe("new");
  });
  it("opens the first step that misses something, and then Approve", () => {
    expect(
      firstOpenStep(
        review("ready", {
          missing: [
            { step: "checks", text: "Run the checks." },
            { step: "variations", text: "Approve 2 more variations." },
          ],
        }),
      ),
    ).toBe("variations");
    expect(firstOpenStep(review("ready"))).toBe("approve");
  });
  it("keeps the changes open until every decision is settled", () => {
    const undecided = review("decide", {
      missing: [{ step: "decisions", text: "Decide Layout." }],
    });
    expect(isStepDone(undecided, "changes")).toBe(false);
    expect(isStepDone(undecided, "dependencies")).toBe(true);
    expect(isStepDone(review("ready"), "changes")).toBe(true);
    expect(isStepDone(review("ready"), "approve")).toBe(false);
  });
  it("keeps the variations open while a comment suspends them", () => {
    const variation = (story: string, isApproved: boolean) => ({
      ...{ key: `${story}/phone/dark` as const, story, isApproved },
      ...{ device: "phone" as const, theme: "dark" as const, issues: [] },
    });
    const suspended = review("feedback", {
      variations: [variation("default", false), variation("wide", true)],
      missing: [{ step: "comments", text: "Resolve comment 1." }],
    });
    expect(isStepDone(suspended, "variations")).toBe(false);
    expect(firstOpenStep(suspended)).toBe("comments");
  });
  it("lets the reviewer change what an outdated approval no longer covers", () => {
    const approval = approvalOf("proposed");
    expect(isCovered(review("ready"))).toBe(false);
    expect(isCovered(review("approved", { approval }))).toBe(true);
    expect(isCovered(review("waiting", { approval }))).toBe(true);
    const changed: ApprovalState = {
      ...approval,
      outdated: ["src/ui/tag.tsx changed", "a check failed"],
      reasons: ["files", "checks"],
    };
    expect(isCovered(review("outdated", { approval: changed }))).toBe(false);

    const comment: Comment = {
      ...{ id: "c", number: 1, item: "tag", place: null, element: null },
      ...{ text: "Wrong", severity: "blocking", at: 1, isSent: true },
      ...{ by: { role: "agent", name: "Claude" }, replies: [], version: "v" },
      ...{
        addressed: null,
        isResolved: false,
        isAboutOldCode: false,
        earlierMoves: [],
      },
    };
    const covered = review("feedback", { approval });
    const waits = (values: Partial<Comment>, of = covered) =>
      waitsForComment("tag", of, [{ ...comment, ...values }]);
    // It is about the whole item, so no variation has a flag.
    expect(waits({})).toBe(true);
    expect(waits({ isResolved: true })).toBe(false);
    expect(waits({ severity: "suggestion" })).toBe(false);
    expect(waits({ item: "card" })).toBe(false);
    expect(waits({}, review("feedback"))).toBe(false);
  });
  it("marks only changes together that agents know", () => {
    const states = ["draft", "sent", "addressed", "done"] as const;
    expect(states.filter((state) => isWithAgents({ state }))).toEqual([
      "sent",
      "addressed",
    ]);
  });
  it("knows an approval that only waits for a waiver", () => {
    const tag: ReviewItem = {
      ...item("ui-tag"),
      stories: [{ id: "ui-tag--default", slug: "default", name: "Default" }],
    };
    const devices = mergeDevices();
    const variations = (["desktop", "tablet", "phone"] as const).map(
      (device): VariationKey => `default/${device}/light`,
    );
    const issues = [{ rule: "play", text: "The menu did not open." }];
    /** The server's own rules, because the page reads their reasons. */
    const reviewAt = (hash: string) =>
      createReview(
        {
          items: [tag],
          designs: [],
          decisions: [],
          sources: {
            "ui-tag": {
              uses: [],
              files: { "src/ui/tag.tsx": hash },
              source: hash,
            },
          },
          approvals: {
            "ui-tag": {
              schemaVersion: 1,
              item: "ui-tag",
              name: "ui-tag",
              proposedBy: "Ada",
              approvedAt: "2026-12-25T10:00:00Z",
              decisions: [],
              ...{ variations, devices },
              waived: [],
              files: { "src/ui/tag.tsx": "1" },
            },
          },
          devices,
          colorSchemes: ["light"],
          hasValidDesigns: true,
          blocked: {},
        },
        {
          ...EMPTY_REVIEW,
          checks: {
            "ui-tag": {
              ...{ source: hash, devices, isThemed: false },
              results: { "default/phone/light": issues },
              plays: {
                "default/phone/light": { result: "failed", text: "Closed." },
              },
            },
          },
        },
      ).review("ui-tag");
    expect(reviewAt("1")).toMatchObject({ status: "ready" });
    expect(isCovered(reviewAt("1"))).toBe(true);
    expect(isCovered(reviewAt("2"))).toBe(false);
  });
  it("finds what the code needs without a decision", () => {
    const tag = { ...item("tag"), otherFiles: ["other.stories.tsx"] };
    const question = {
      name: "Layout",
      items: ["tag"],
      options: { field: "Above" },
      designs: { field: "Field" },
    };
    /** The server's own rules, because the page relies on their order. */
    const { missing } = createReview(
      {
        items: [tag],
        designs: [{ id: "field", name: "Field" }],
        decisions: [{ id: "layout", ...question, items: ["tag"] }],
        sources: {},
        approvals: {},
        devices: mergeDevices(),
        colorSchemes: ["light"],
        hasValidDesigns: true,
        blocked: {},
      },
      {
        ...EMPTY_REVIEW,
        decisions: {
          layout: {
            question,
            choice: { keep: ["field"], as: null, split: {} },
            ...{ isSent: true, addressed: null, isDone: false, at: 1 },
          },
        },
      },
    ).review("tag");
    expect(missing.filter(({ step }) => step === "changes")).toHaveLength(2);
    expect(otherChanges({ missing }, 1)).toEqual([
      expect.stringContaining('have the same component id "tag"'),
    ]);
  });
  it("finds a draft again after its approval moved it", () => {
    const draft = { id: "ui-draft-tag", file: "src/ui-draft/tag.stories.tsx" };
    const moved: ReviewItem = {
      ...item("ui-tag"),
      group: "UI components",
      file: "src/ui/tag.stories.tsx",
    };
    const other: ReviewItem = { ...moved, id: "old-tag" };
    expect(findAfterMove(draft, [...items, moved])).toBe(moved);
    expect(findAfterMove({ ...draft, id: "a" }, items)?.id).toBe("a");
    expect(findAfterMove(draft, [moved, other])).toBeNull();
    expect(findAfterMove(draft, [{ ...moved, group: "Drafts" }])).toBeNull();
  });
  it("finds the approved items that a change reaches", () => {
    const linked = state({
      a: review("ready", { usedBy: ["b"] }),
      b: review("approved", { usedBy: ["c", "a"] }),
      c: review("approved"),
      d: review("approved"),
    });
    expect(reopenedBy(["a"], linked).toSorted()).toEqual(["b", "c"]);
  });
  it("opens a dependency that waits for nothing itself", () => {
    const linked = state({
      page: review("waiting", { uses: ["done", "card"] }),
      done: review("approved"),
      card: review("waiting", { uses: ["button", "page"] }),
      button: review("ready"),
    });
    expect(nextDependency("page", linked)).toBe("button");
    expect(nextDependency("done", linked)).toBeNull();
  });
});

describe("where an approval stands", () => {
  const show = (
    status: ItemStatus,
    standing: ApprovalState["standing"],
    more: Partial<ApprovalState> = {},
  ) => {
    const approval = { ...approvalOf(standing), ...more };
    return renderToStaticMarkup(
      createElement(ApprovalNote, {
        review: review(status, { approval }),
        approval,
      }),
    )
      .replace(/<svg.*?<\/svg>/gs, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  };
  const standings = ["proposed", "approved"] as const;

  it("shows Approved only for what the default branch has", () => {
    const shown = standings.map((standing) =>
      shownStatus(review("approved", { approval: approvalOf(standing) })),
    );
    expect(shown).toEqual(["proposed", "approved"]);
    expect(shown.map((status) => SHOWN_STATUSES[status])).toEqual([
      ...["Proposed", "Approved"],
    ]);
    expect(shown.map(emphasisOf)).toEqual(["approved", "approved"]);
    // A change matters more than where the approval stands.
    expect(
      shownStatus(review("outdated", { approval: approvalOf("approved") })),
    ).toBe("outdated");
  });
  it("needs nothing more from the reviewer for a proposed item", () => {
    const proposed = review("approved", { approval: approvalOf("proposed") });
    const approved = review("approved", { approval: approvalOf("approved") });
    expect(countOpen(state({ a: proposed, b: approved }))).toBe(0);
    expect(nothingOpenText(state({ a: proposed, b: approved }))).toBe(
      "Every item is proposed or approved.",
    );
    expect(nothingOpenText(state({ b: approved }))).toBe(
      "Every item is approved.",
    );
  });
  it("says who proposed it and what is left", () => {
    expect(show("approved", "proposed")).toMatch(
      /^Proposed by Ada on Dec 25, 2026.*\. It is approved when this approval is on the default branch\.$/,
    );
    expect(show("approved", "approved")).toMatch(
      /^Approved by Ada on Dec 25, 2026[^.]*\.$/,
    );
  });
  it.each(standings)("keeps the word in the other notes: %s", (standing) => {
    const other = standing === "proposed" ? /\bapproved\b/i : /\bproposed\b/i;
    const notes = [
      show("waiting", standing),
      show("outdated", standing, { outdated: ["x"], reasons: ["missing"] }),
      show("feedback", standing, { outdated: ["x"], reasons: ["checks"] }),
      show("outdated", standing, { outdated: ["x"], reasons: ["files"] }),
    ];
    for (const note of notes) {
      expect(note).toContain(`Ada ${standing} `);
      expect(note).not.toMatch(other);
    }
  });
  it("says that nobody reviewed a promoted component", () => {
    const promoted = { by: "Grace", at: "2026-12-25T10:00:00Z" };
    expect(
      renderToStaticMarkup(createElement(PromotionNote, { promoted })),
    ).toMatch(
      /Promoted without a review on Dec 25, 2026.* by Grace\. Nobody has approved it yet\./,
    );
    expect(
      renderToStaticMarkup(createElement(PromotionNote, { promoted: null })),
    ).toBe("");
  });
  it("shows no agreed tag as an approval that nobody gave", () => {
    const promoted = { by: "Grace", at: "2026-12-25T10:00:00Z" };
    expect(storyTagText("agreed", promoted)).toBe(
      "Story tag: agreed, promoted without a review",
    );
    expect(storyTagText("agreed", null)).toBe("Story tag: agreed");
    expect(storyTagText("proposed", promoted)).toBe("Story tag: proposed");
  });
  it("says what a withdrawal changes, and what the default branch keeps", () => {
    const file = "src/ui/button.stories.tsx";
    const showPlan = (
      standing: ApprovalState["standing"],
      paths: string[],
      problem: string | null = null,
    ) =>
      renderToStaticMarkup(
        createElement(WithdrawalNote, {
          item: { name: "Button", file },
          standing,
          plan: {
            files: paths.map((path) => ({ path, change: "update" as const })),
            ...{ problem, version: "p" },
          },
        }),
      )
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ");
    const all = showPlan("proposed", [file, "design-kit.json"]);
    expect(all).toContain(`Changed ${file} Changed design-kit.json`);
    expect(all).toContain("Button stays in its folder");
    expect(all).toContain("The story gets the tag proposed again.");
    expect(all).toContain("design-kit.json lists it as not approved yet.");
    expect(all).not.toContain("default branch");

    const merged = showPlan("approved", ["design-approvals/button.json"]);
    expect(merged).toContain(
      "The default branch keeps the approval until this change is merged.",
    );
    expect(merged).not.toContain("the tag proposed");
    expect(merged).not.toContain("not approved yet");
    expect(showPlan("approved", [], "It failed.").trim()).toBe("It failed.");
  });
});

describe("the hierarchy graph", () => {
  const links = {
    icon: { uses: [], usedBy: ["button", "card"] },
    button: { uses: ["icon", "gone"], usedBy: ["card"] },
    card: { uses: ["button", "icon"], usedBy: ["page"] },
    page: { uses: ["card"], usedBy: [] },
  };
  const place = (item: string) => {
    const graph = layoutGraph(item, links);
    return {
      ...graph,
      top: (id: string) => graph.nodes.find((node) => node.id === id)!.y,
    };
  };
  it("puts what an item uses above it", () => {
    const { nodes, edges, top, captions } = place("card");
    expect(nodes).toHaveLength(4);
    expect(top("icon")).toBeLessThan(top("button"));
    expect(top("button")).toBeLessThan(top("card"));
    expect(top("card")).toBeLessThan(top("page"));
    expect(
      edges.map(({ from, to }) => `${from.id} ${to.id}`).toSorted(),
    ).toEqual(["button card", "card page", "icon button", "icon card"]);
    expect(captions.map(({ text }) => text)).toEqual(["Depends on", "Used by"]);
  });
  it("places an item alone", () => {
    expect(layoutGraph("x", {})).toMatchObject({
      nodes: [{ id: "x" }],
      ...NODE,
    });
  });
  it("ends when files import each other", () => {
    const loop = {
      a: { uses: ["b"], usedBy: ["b"] },
      b: { uses: ["a"], usedBy: ["a"] },
    };
    expect(
      layoutGraph("a", loop)
        .nodes.map(({ id }) => id)
        .toSorted(),
    ).toEqual(["a", "b"]);
  });
});

describe("the command palette", () => {
  const command = (
    id: string,
    kind: Command["kind"],
    name: string,
    rest: Partial<Command> = {},
  ): Command => ({
    ...{ id, kind, name },
    group: kind === "item" ? "Items" : "Commands",
    icon: null,
    run: () => {},
    ...rest,
  });
  const commands = [
    command("1", "item", "Button", { status: "ready", itemGroup: "Pages" }),
    command("2", "item", "Icon button", { status: "proposed" }),
    command("3", "command", "Show phone", { more: "device" }),
  ];
  const names = (
    query: string,
    filters: Parameters<typeof searchCommands>[2],
  ) => searchCommands(commands, query, filters).map(nameOf);

  it("puts a match at the start of the name first", () => {
    expect(names("button", [])).toEqual(["Button", "Icon button"]);
    expect(names("device", [])).toEqual(["Show phone"]);
    expect(names("nothing here", [])).toEqual([]);
  });
  it("offers filters as results, and applies each kind once", () => {
    expect(names("", [])).toEqual([
      ...["Ready for review", "Proposed", "Items", "Commands"],
      ...["Button", "Icon button", "Show phone"],
    ]);
    const items = filterFor("@");
    expect(items?.name).toBe("Items");
    expect(names("", items ? [items] : [])).toEqual([
      ...["Ready for review", "Proposed", "Button", "Icon button"],
    ]);
    // A group of the item list shows only when the text matches it.
    expect(names("pages", [])).toEqual(["Pages"]);
    expect(filterFor("b")).toBeUndefined();
  });
});

describe("the text about new preview sizes", () => {
  it("has a number only when the server gave one", () => {
    expect(describeReopened({ variations: 1, items: 0 }, "Some.")).toBe(
      "Saving opens 1 approved variation again.",
    );
    expect(describeReopened({ variations: 6, items: 2 }, "Some.")).toBe(
      "Saving opens 6 approved variations and 2 items again.",
    );
    expect(describeReopened({ variations: 0, items: 0 }, "Some.")).toBe(
      "Saving opens no approved variation again.",
    );
    expect(describeReopened(null, "Some.")).toBe("Some.");
  });
});

it("writes the MCP settings for the command of a package manager", () => {
  expect(JSON.parse(mcpSettings("npx --no -- design-kit mcp"))).toEqual({
    mcpServers: {
      "design-kit": {
        command: "npx",
        args: ["--no", "--", "design-kit", "mcp"],
      },
    },
  });
  expect(mcpSettings("pnpm exec design-kit mcp")).toContain(
    '"args": ["exec", "design-kit", "mcp"]',
  );
});

describe("Approve while Storybook starts again", () => {
  const item: ReviewItem = {
    id: "ui-button",
    name: "Button",
    kind: "component",
    group: "UI components",
    file: "src/components/ui/button.stories.tsx",
    otherFiles: [],
    status: "proposed",
    isBuilt: true,
    versions: [],
    stories: [{ id: "ui-button--default", name: "Default", slug: "default" }],
  };
  const review: ItemReview = {
    status: "ready",
    code: "c1",
    source: "s1",
    decisions: [],
    earlierMoves: [],
    uses: [],
    usedBy: [],
    changes: [],
    variations: [
      {
        key: "default/desktop/light" as VariationKey,
        story: "default",
        device: "desktop",
        theme: "light",
        isApproved: true,
        issues: [],
      },
    ],
    missing: [],
    approval: null,
    promoted: null,
  };
  const state: ReviewState = {
    revision: 1,
    hasAgent: false,
    reviewer: "Ada",
    project: {
      colorSchemes: ["light"],
      devices: mergeDevices(),
      items: [item],
    },
    items: { "ui-button": review },
    designs: [],
    decisions: [],
    changes: [],
    comments: [],
    approving: null,
    problems: [],
  };
  function makeStudio(isStarting: boolean): Studio {
    return {
      project: {
        name: "app",
        ...state.project,
        storybook: "http://127.0.0.1:6006",
        mcpCommand: "npx design-kit mcp",
      },
      storybook: { run: 1, isStarting },
      state,
      act: async () => ({ ok: true, state }),
      links: {
        library: () => "/library/ui-button",
        review: () => "/review/ui-button",
        site: () => "/site",
        siteStart: "/site",
      },
      site: { state: null, pages: [], error: null, start: () => {} },
    };
  }

  it("disables Approve and says why while Storybook starts again", () => {
    const startingHtml = renderToStaticMarkup(
      createElement(
        StudioContext,
        { value: makeStudio(true) },
        createElement(ReviewPanel, {
          item,
          step: "approve",
          review,
          state,
          variations: null,
          checks: { progress: null, missed: null, start: () => {} },
          reports: {
            report: () => {},
            takeBack: () => {},
            takeBackAll: () => {},
            flush: async () => null,
            failure: null,
            isAxeMissing: false,
          },
          approval: null,
          tool: {
            isInspecting: false,
            toggleInspect: () => {},
            isPaused: false,
            setPaused: () => {},
            picked: null,
            anchor: { current: null },
            click: () => {},
            lose: () => {},
            pick: () => {},
            chooseSubject: () => {},
            draft: { text: "", severity: "blocking" },
            setDraft: () => {},
            save: () => {},
            isSaving: false,
            failure: null,
            cancel: () => {},
            hasPins: false,
            setPins: () => {},
            revealing: { current: null },
            focused: null,
            opened: 0,
            takesFocus: { current: false },
            open: () => {},
            canShow: () => false,
            show: () => {},
            escape: () => {},
          },
          onSent: () => {},
          onApprove: () => {},
        }),
      ),
    );
    expect(startingHtml).toContain("Storybook is starting again.");
    expect(startingHtml).toMatch(
      /<button[^>]*disabled=""[^>]*>.*Approve<\/button>/,
    );

    const readyHtml = renderToStaticMarkup(
      createElement(
        StudioContext,
        { value: makeStudio(false) },
        createElement(ApproveButton, {
          item,
          review,
          approval: null,
          onApprove: () => {},
        }),
      ),
    );
    expect(readyHtml).not.toContain('disabled=""');
    const stepHtml = renderToStaticMarkup(
      createElement(
        StudioContext,
        { value: makeStudio(true) },
        createElement(ApproveStep, { item, review, approval: null }),
      ),
    );
    expect(stepHtml).toContain("Storybook is starting again.");
  });

  it("opens the dialog again only for the Storybook that the reviewer saw", () => {
    const failure = { error: "Approve would change more.", hasOtherPlan: true };
    expect(
      refusedApproval("ui-button", failure, { askedAt: 0, now: 0 }),
    ).toMatchObject({ hasOtherPlan: true, failure });
    const late = refusedApproval("ui-button", failure, { askedAt: 0, now: 1 });
    expect(late.hasOtherPlan).toBe(false);
    expect(late.failure?.error).toContain("Storybook started again after");
    // Another reason keeps its own text.
    const other = { error: "A check failed." };
    expect(
      refusedApproval("ui-button", other, { askedAt: 0, now: 1 }).failure,
    ).toEqual(other);
  });

  it("keeps the preview run of an approval sent after checks finish", async () => {
    const approve = {
      type: "approve",
      item: "ui-button",
      source: "s1",
      plan: "p1",
    } satisfies StudioAction;
    const queue = createActionQueue(
      () => 1,
      async (_, run) => run,
    );
    expect(await queue(approve, 0)).toBe(0);
  });

  it("stamps queued actions with the run at click time instead of when the previous action ends", async () => {
    let currentRun: number | null = 0;
    const sent: { type: string; run: number | null }[] = [];
    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const enqueue = createActionQueue(
      () => currentRun,
      async (action, run) => {
        sent.push({ type: action.type, run });
        if (sent.length === 1) await firstDone;
        return run;
      },
    );
    const first = enqueue({
      type: "mark-variations",
      item: "ui-button",
      source: "s1",
      variations: ["default/desktop/light" as VariationKey],
      isApproved: true,
    });
    const second = enqueue({
      type: "approve",
      item: "ui-button",
      source: "s1",
      plan: "p1",
    });
    // Storybook restarts while the first action is still in flight.
    currentRun = 1;
    releaseFirst();
    await Promise.all([first, second]);
    expect(sent).toEqual([
      { type: "mark-variations", run: 0 },
      { type: "approve", run: 0 },
    ]);
  });
});
