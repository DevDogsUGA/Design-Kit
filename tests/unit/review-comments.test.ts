import { describe, expect, it } from "vitest";
import {
  type Actor,
  affectedItems,
  applyAction,
  parseAction,
  renameItem,
  type SavedAction,
} from "../../src/review/actions";
import type { Comment, CommentPlace } from "../../src/review/comments";
import type { ApprovalFile, VariationKey } from "../../src/review/contract";
import type { ReviewItem } from "../../src/review/items";
import { mergeDevices } from "../../src/review/project";
import {
  createReview,
  describeReview,
  EMPTY_REVIEW,
  type Facts,
  type SavedReview,
} from "../../src/review/rules";
import { parseSaved } from "../../src/review/store";
import { askedIn } from "../../src/review/threads";
import { type Asked, withSeen } from "./review-asked";

type AskedAction = Asked<SavedAction>;
const NOW = Date.parse("2026-01-10T12:00:00.000Z");
const reviewer: Actor = { role: "reviewer", name: "Ada" };

const item = (id: string, name: string): ReviewItem => ({
  ...{ id, name, group: "Components", kind: "component", status: "proposed" },
  file: `src/${id}.stories.tsx`,
  stories: [
    { id: `${id}--default`, slug: "default", name: "Default" },
    { id: `${id}--wide`, slug: "wide", name: "Wide" },
  ],
  otherFiles: [],
  isBuilt: true,
  versions: [],
});
const keysOf = (...stories: string[]): VariationKey[] =>
  stories.flatMap((story) =>
    (["desktop", "tablet", "phone"] as const).map(
      (device): VariationKey => `${story}/${device}/light`,
    ),
  );
const keys = keysOf("default", "wide");
const source = (id: string, uses: string[] = [], version = "1") => ({
  uses,
  files: { [`src/${id}.tsx`]: version },
  source: `${id}${version}`,
});
const approval = (id: string): ApprovalFile => ({
  ...{ schemaVersion: 1, item: id, name: id, proposedBy: "Ada" },
  approvedAt: "2026-01-10T10:00:00.000Z",
  decisions: [],
  variations: keys,
  devices: mergeDevices(),
  waived: [],
  files: { [`src/${id}.tsx`]: "1" },
});
/** A Card shows a Button. */
const facts = (change: Partial<Facts> = {}): Facts => ({
  items: [item("button", "Button"), item("card", "Card")],
  designs: [{ id: "orbit", name: "Orbit" }],
  decisions: [],
  sources: { button: source("button"), card: source("card", ["button"]) },
  approvals: {},
  devices: mergeDevices(),
  colorSchemes: ["light"],
  hasValidDesigns: true,
  blocked: {},
  ...change,
});
const approved = facts({
  approvals: { button: approval("button"), card: approval("card") },
});

const send = (
  given: Facts,
  saved: SavedReview,
  action: AskedAction,
  actor: Actor = reviewer,
) => {
  const review = createReview(given, saved);
  return applyAction(
    review,
    withSeen<SavedAction>(action, describeReview(review)),
    actor,
    NOW,
  );
};
const run = (
  given: Facts,
  actions: AskedAction[],
  saved: SavedReview = EMPTY_REVIEW,
): SavedReview =>
  actions.reduce((before, action) => {
    const result = send(given, before, action);
    if (!result.ok) throw new Error(result.error);
    return result.saved;
  }, saved);
const errorOf = (given: Facts, saved: SavedReview, action: AskedAction) => {
  const result = send(given, saved, action);
  return result.ok ? null : result.error;
};
const stateOf = (given: Facts, saved: SavedReview) =>
  describeReview(createReview(given, saved));
const show = (given: Facts, saved: SavedReview, id: string) =>
  createReview(given, saved).review(id);
const texts = (given: Facts, saved: SavedReview, id: string) =>
  show(given, saved, id).missing.map(({ step, text }) => `${step}: ${text}`);

const on = (
  shown: string,
  story = "default",
  design: string | null = null,
): CommentPlace => ({
  ...{ view: "library", item: shown, story, design },
  ...{ device: "phone", theme: "light", props: {} },
});
const comment = (
  about: string | null = "button",
  change: Partial<Extract<AskedAction, { type: "add-comment" }>> = {},
): AskedAction => ({
  type: "add-comment",
  item: about,
  place: on(about ?? "button"),
  element: null,
  text: "Too small.",
  severity: "blocking",
  ...change,
});
const first = (saved: SavedReview, index = 0) => {
  const found = saved.comments[index];
  if (!found) throw new Error("There is no comment.");
  return found.id;
};
const resolve = (saved: SavedReview, isResolved = true): AskedAction => ({
  type: "resolve-comment",
  comment: first(saved),
  isResolved,
});
const shown = (saved: SavedReview, index = 0): Comment => {
  const found = stateOf(facts(), saved).comments[index];
  if (!found) throw new Error("There is no comment.");
  return found;
};
const mark = (
  id: string,
  variations = keys,
  isApproved = true,
): AskedAction => ({
  type: "mark-variations",
  item: id,
  variations,
  isApproved,
});
const check = (id: string): AskedAction => ({
  type: "report-checks",
  item: id,
  results: keys.map((variation) => ({ variation, issues: [] })),
});

describe("a comment", () => {
  it("gets its id, number, author and time from the server", () => {
    const saved = run(facts(), [comment(), comment("card")]);
    expect(stateOf(facts(), saved).comments).toMatchObject([
      {
        number: 1,
        item: "button",
        by: { role: "human", name: "Ada" },
        at: NOW,
        isSent: false,
        isResolved: false,
        isAboutOldCode: false,
      },
      { number: 2, item: "card" },
    ]);
    expect(first(saved)).not.toBe(first(saved, 1));
  });
  it("never takes the number of a deleted one", () => {
    const one = run(facts(), [comment()]);
    const next = run(
      facts(),
      [{ type: "delete-comment", comment: first(one) }, comment()],
      one,
    );
    expect(next.comments.map(({ number }) => number)).toEqual([2]);
  });
  it("is saved for an item that changed or is gone since the click", () => {
    for (const about of ["button", "gone"]) {
      const saved = run(facts(), [comment(about, { source: "old" })]);
      expect(shown(saved)).toMatchObject({ item: about, isAboutOldCode: true });
    }
    const site = comment(null, {
      place: { view: "site", path: "/", device: "phone", theme: "light" },
    });
    expect(shown(run(facts(), [site])).isAboutOldCode).toBe(false);
  });
});

describe("an open comment", () => {
  it("blocks the variations of its story and names the step", () => {
    const done = run(facts(), [mark("button"), check("button")]);
    expect(show(facts(), done, "button").status).toBe("ready");
    const saved = run(facts(), [comment()], done);
    const found = show(facts(), saved, "button");
    expect(found.status).toBe("feedback");
    expect(texts(facts(), saved, "button")).toEqual([
      "comments: Resolve comment 1.",
    ]);
    expect(
      found.variations.filter(({ isApproved }) => isApproved).map((v) => v.key),
    ).toEqual(keysOf("wide"));
    // The marks come back.
    const resolved = run(facts(), [resolve(saved)], saved);
    expect(show(facts(), resolved, "button")).toMatchObject({
      status: "ready",
      missing: [],
    });
  });
  it("stops the mark of its own story only", () => {
    const saved = run(facts(), [comment()]);
    expect(errorOf(facts(), saved, mark("button", keysOf("default")))).toBe(
      "Resolve comment 1 first.",
    );
    const marked = run(facts(), [mark("button")], saved);
    const resolved = run(facts(), [resolve(saved)], marked);
    expect(
      show(facts(), resolved, "button")
        .variations.filter(({ isApproved }) => isApproved)
        .map(({ key }) => key),
    ).toEqual(keysOf("wide"));
    // Someone can still take a mark back.
    expect(
      errorOf(facts(), saved, mark("button", keysOf("default"), false)),
    ).toBeNull();
  });
  it("opens an approved item until it is resolved", () => {
    const saved = run(approved, [comment()]);
    expect(show(approved, saved, "button")).toMatchObject({
      status: "feedback",
      approval: { outdated: [], reasons: [] },
      missing: [{ step: "comments" }],
    });
    expect(show(approved, saved, "card").status).toBe("waiting");
    expect(texts(approved, saved, "card")).toEqual([
      "dependencies: Button has an open comment.",
    ]);
    expect(errorOf(approved, saved, mark("button", keysOf("default")))).toBe(
      "Resolve comment 1 first.",
    );
    const resolved = run(approved, [resolve(saved)], saved);
    expect(show(approved, resolved, "button").status).toBe("approved");
    expect(show(approved, resolved, "card").status).toBe("approved");
    // The approval does not count again after another change.
    const changed = facts({
      ...approved,
      sources: { ...approved.sources, button: source("button", [], "2") },
    });
    expect(show(changed, resolved, "button").status).toBe("outdated");
  });
  it("holds up the inner component that it is about", () => {
    const saved = run(approved, [comment("button", { place: on("card") })]);
    const button = show(approved, saved, "button");
    expect(button.status).toBe("feedback");
    // The story belongs to the Card.
    expect(button.variations.every(({ isApproved }) => isApproved)).toBe(true);
    expect(show(approved, saved, "card").status).toBe("waiting");
  });
  it("on a design blocks no variation of the built item", () => {
    const place = on("button", "default", "orbit");
    const saved = run(approved, [comment("button", { place })]);
    const { status, variations } = show(approved, saved, "button");
    expect(status).toBe("feedback");
    expect(variations.every(({ isApproved }) => isApproved)).toBe(true);
  });
  it("does nothing as a suggestion, or without an item", () => {
    const saved = run(approved, [
      comment("button", { severity: "suggestion" }),
      comment(null),
    ]);
    expect(show(approved, saved, "button").status).toBe("approved");
    const blocking = run(
      approved,
      [
        {
          type: "edit-comment",
          comment: first(saved),
          text: "Too small.",
          severity: "blocking",
        },
      ],
      saved,
    );
    expect(show(approved, blocking, "button").status).toBe("feedback");
  });
  it("lists every number, and the ones with a fix apart", () => {
    const saved = run(facts(), [comment(), comment(), comment(), comment()]);
    const { comments } = saved;
    const fixed = {
      ...saved,
      comments: comments.map((each) =>
        each.number === 4
          ? { ...each, addressed: { by: "Codex", text: "Done.", at: 1 } }
          : each,
      ),
    };
    expect(
      texts(facts(), fixed, "button").filter((t) => t.startsWith("comments")),
    ).toEqual([
      "comments: Resolve comments 1, 2, and 3.",
      "comments: Check the fix for comment 4, then resolve it.",
    ]);
  });
});

describe("a comment that changed on another screen", () => {
  it("is not edited, deleted, resolved or sent", () => {
    const saved = run(facts(), [comment(), comment()]);
    const old = shown(saved).version;
    const id = first(saved);
    const next = run(
      facts(),
      [{ type: "reply", comment: id, text: "And too dark." }],
      saved,
    );
    expect(shown(next).version).not.toBe(old);
    const actions: AskedAction[] = [
      {
        ...{ type: "edit-comment", comment: id, version: old },
        ...{ text: "x", severity: "blocking" },
      },
      { type: "delete-comment", comment: id, version: old },
      {
        ...{ type: "resolve-comment", comment: id, version: old },
        isResolved: true,
      },
      {
        type: "send-feedback",
        comments: [
          { comment: first(saved, 1), version: shown(saved, 1).version },
          { comment: id, version: old },
        ],
      },
    ];
    for (const action of actions)
      expect(errorOf(facts(), next, action)).toBe(
        "Comment 1 changed after you opened it. Look at it again.",
      );
    expect(
      errorOf(facts(), next, { type: "reply", comment: "no", text: "x" }),
    ).toBe("There is no comment with this id.");
  });
  it("takes no private text after it was sent", () => {
    const saved = run(facts(), [comment()]);
    const old = shown(saved).version;
    const id = first(saved);
    const sent = run(facts(), [{ type: "send-feedback" }], saved);
    expect(first(sent)).toBe(id);
    expect(
      errorOf(facts(), sent, {
        ...{ type: "edit-comment", comment: id, version: old },
        ...{ text: "Only for me.", severity: "blocking" },
      }),
    ).toBe("Comment 1 changed after you opened it. Look at it again.");
  });
  it("gets a version for each thing that a reader sees", () => {
    const saved = run(facts(), [comment()]);
    const id = first(saved);
    const versions = new Set([shown(saved).version]);
    let last = saved;
    const actions: AskedAction[] = [
      {
        ...{ type: "edit-comment", comment: id },
        ...{ text: "Smaller.", severity: "blocking" },
      },
      {
        ...{ type: "edit-comment", comment: id },
        ...{ text: "Smaller.", severity: "suggestion" },
      },
      { type: "reply", comment: id, text: "x" },
      { type: "resolve-comment", comment: id, isResolved: true },
    ];
    for (const action of actions) {
      last = run(facts(), [action], last);
      versions.add(shown(last).version);
    }
    expect(versions.size).toBe(5);
    expect(stateOf(facts(), last).comments).toEqual(
      stateOf(facts(), last).comments,
    );
  });
});

describe("a fix that an agent reported", () => {
  const saved = run(facts(), [comment()]);
  const fixed: SavedReview = {
    ...saved,
    comments: saved.comments.map((each) => ({
      ...each,
      addressed: { by: "Codex", text: "Larger.", at: 1 },
    })),
  };
  const after = (...actions: AskedAction[]) =>
    shown(run(facts(), actions, fixed)).addressed;
  it("stays when the reviewer agrees", () => {
    expect(after(resolve(fixed))).not.toBeNull();
  });
  it("goes with a reply, another text, or a comment that opens again", () => {
    const id = first(fixed);
    expect(after({ type: "reply", comment: id, text: "Not yet." })).toBeNull();
    expect(
      after({
        ...{ type: "edit-comment", comment: id },
        ...{ text: "Larger, please.", severity: "blocking" },
      }),
    ).toBeNull();
    expect(after(resolve(fixed), resolve(fixed, false))).toBeNull();
  });
});

describe("send-feedback", () => {
  const banner = {
    ...{ id: "banner", name: "Banner", options: { orbit: "Red" } },
    items: ["button"] as [string],
  };
  const given = facts({ decisions: [banner] });
  const drafts = run(given, [
    comment(),
    comment(null),
    {
      type: "decide",
      decision: "banner",
      choice: { keep: ["orbit"], as: null, split: {} },
    },
  ]);
  it("sends comments and changes together", () => {
    const sent = run(given, [{ type: "send-feedback" }], drafts);
    const state = stateOf(given, sent);
    expect(state.comments.map(({ isSent }) => isSent)).toEqual([true, true]);
    expect(state.changes.map((change) => change.state)).toEqual(["sent"]);
  });
  it("sends all of them, or none", () => {
    const { comments } = stateOf(given, drafts);
    const seen = comments.map(({ id, version }) => ({ comment: id, version }));
    const old = [{ decision: "banner", version: "old" }];
    expect(
      errorOf(given, drafts, {
        ...{ type: "send-feedback", comments: seen, changes: old },
      }),
    ).toContain("Banner changed after you opened it");
    expect(
      errorOf(given, drafts, {
        type: "send-feedback",
        comments: [...seen, { comment: "gone", version: "x" }],
      }),
    ).toBe("There is no comment with this id.");
  });
});

describe("a comment and its item", () => {
  it("move together", () => {
    const saved = run(facts(), [
      comment("button", { place: on("card") }),
      comment("card", { place: on("button") }),
    ]);
    const moved = renameItem(saved, "button", "ui-button");
    expect(
      moved.comments.map(({ item: about, place }) => [
        about,
        place?.view === "library" ? place.item : null,
      ]),
    ).toEqual([
      ["ui-button", "card"],
      ["card", "ui-button"],
    ]);
  });
  it("stays when the item is gone, and everything still works", () => {
    const saved = run(facts(), [comment(), comment("card")]);
    const left = facts({ items: [item("card", "Card")] });
    expect(stateOf(left, saved).comments).toHaveLength(2);
    expect(show(left, saved, "card").status).toBe("feedback");
    const next = run(
      left,
      [
        { type: "reply", comment: first(saved), text: "Why?" },
        resolve(saved),
        resolve(saved, false),
        { type: "send-feedback" },
      ],
      saved,
    );
    expect(stateOf(left, next).comments[0]).toMatchObject({
      item: "button",
      isSent: true,
      isResolved: false,
    });
    // It comes back with its comments.
    expect(show(facts(), next, "button").status).toBe("feedback");
  });
  it("does not wait for a running approval", () => {
    const saved = run(facts(), [comment()]);
    const review = createReview(facts(), saved);
    const seen = (action: AskedAction) =>
      withSeen<SavedAction>(action, describeReview(review));
    for (const action of [comment(), resolve(saved)])
      expect(affectedItems(review, seen(action)).size).toBe(0);
  });
});

describe("the text of an agent's comment", () => {
  it("stays, and the reviewer can change its severity", () => {
    const saved = run(facts(), [comment()]);
    const theirs: SavedReview = {
      ...saved,
      comments: saved.comments.map((each) => ({
        ...each,
        by: { role: "agent", name: "Codex" },
      })),
    };
    const edit = (text: string): AskedAction => ({
      ...{ type: "edit-comment", comment: first(theirs), text },
      severity: "suggestion",
    });
    expect(errorOf(facts(), theirs, edit("Fine."))).toContain("Codex wrote");
    expect(errorOf(facts(), theirs, edit("Too small."))).toBeNull();
  });
});

describe("an agent", () => {
  const agent: Actor = { role: "agent", name: "Codex" };
  const unsent = run(facts(), [comment()]);
  const sent = run(facts(), [{ type: "send-feedback" }], unsent);
  const id = first(sent);
  const fix: AskedAction = {
    ...{ type: "address-comment", comment: id, text: "Larger." },
  };
  it("replies to a sent comment, and says that it is fixed", () => {
    const actions: AskedAction[] = [
      { type: "reply", comment: id, text: "How large?" },
      fix,
      { type: "reply", comment: id, text: "Look at the phone." },
    ];
    let saved = sent;
    for (const action of actions) {
      const result = send(facts(), saved, action, agent);
      if (!result.ok) throw new Error(result.error);
      saved = result.saved;
    }
    expect(shown(saved)).toMatchObject({
      isResolved: false,
      replies: [{ by: { role: "agent", name: "Codex" } }, {}],
      // Its own reply does not take the fix back.
      addressed: { by: "Codex", text: "Larger.", at: NOW },
    });
    expect(show(facts(), saved, "button").status).toBe("feedback");
  });
  it("gets the same answer for an unsent comment and a wrong id", () => {
    const errors = [id, "no"].flatMap((each) =>
      (["reply", "address-comment"] as const).map((type) => {
        const action = { type, comment: each, text: "x" };
        const result = send(facts(), unsent, action, agent);
        return result.ok ? null : result.error;
      }),
    );
    expect(new Set(errors)).toEqual(
      new Set(["There is no comment with this id."]),
    );
  });
  it("does not get a reply to a comment that was private", () => {
    const reply = { type: "reply", comment: id, text: "Private." } as const;
    const answer = (saved: SavedReview, isSent: boolean) =>
      send(facts(), saved, { ...reply, isSent });
    expect(answer(unsent, false).ok).toBe(true);
    expect(answer(sent, true).ok).toBe(true);
    expect(answer(sent, false)).toMatchObject({
      error: expect.stringContaining("changed after you opened it"),
    });
  });
  it("cannot fix what the reviewer asked before", () => {
    const comments = (saved: SavedReview) => saved.comments[0]!;
    const version = askedIn(comments(sent));
    const answer = (saved: SavedReview) =>
      send(facts(), saved, { ...fix, version }, agent);
    expect(answer(sent).ok).toBe(true);
    // Its own reply asks for nothing.
    const asked = send(
      facts(),
      sent,
      { type: "reply", comment: id, text: "How large?" },
      agent,
    );
    if (!asked.ok) throw new Error(asked.error);
    expect(answer(asked.saved).ok).toBe(true);
    const edited = run(
      facts(),
      [
        {
          ...{ type: "edit-comment", comment: id, text: "Too dark." },
          severity: "blocking",
        },
      ],
      sent,
    );
    expect(answer(edited)).toMatchObject({
      error: expect.stringContaining("changed after you read it"),
    });
  });
  it("cannot fix a resolved comment", () => {
    const resolved = run(facts(), [resolve(sent)], sent);
    expect(send(facts(), resolved, fix, agent)).toMatchObject({
      error: "The reviewer already resolved comment 1.",
    });
  });
  it("comments on an item, and the comment counts at once", () => {
    const report = (about: string): AskedAction => ({
      ...{ type: "report-comment", item: about, text: "No focus ring." },
      severity: "blocking",
    });
    const result = send(facts(), EMPTY_REVIEW, report("button"), agent);
    if (!result.ok) throw new Error(result.error);
    expect(shown(result.saved)).toMatchObject({
      ...{ item: "button", place: null, isSent: true },
      by: { role: "agent", name: "Codex" },
    });
    expect(show(facts(), result.saved, "button").status).toBe("feedback");
    expect(send(facts(), EMPTY_REVIEW, report("no"), agent).ok).toBe(false);
  });
});

describe("a saved review", () => {
  it("from before comments still counts", () => {
    const saved = run(facts(), [mark("button")]);
    const { decisions, checks, waived, ended } = saved;
    const old = { decisions, approved: saved.approved, checks, waived, ended };
    const text = JSON.stringify({ schemaVersion: 1, ...old });
    expect(parseSaved(text)).toEqual({ ...EMPTY_REVIEW, ...old });
  });
  it("is damaged when a comment is", () => {
    const saved = run(facts(), [comment()]);
    const text = (change: object) =>
      JSON.stringify({
        ...{ schemaVersion: 1, ...saved },
        comments: saved.comments.map((each) => ({ ...each, ...change })),
      });
    expect(parseSaved(text({}))).toEqual(saved);
    for (const change of [
      { place: { view: "moon" } },
      { by: "Ada" },
      { severity: "urgent" },
      { replies: [{}] },
      { item: 3 },
    ])
      expect(parseSaved(text(change))).toBeNull();
  });
});

describe("parseAction", () => {
  const element = {
    ...{ name: "button", path: "#root > button", text: "Save" },
    html: "x".repeat(9000),
    rect: { x: 0 },
    sources: [{ component: "Card", file: "/src/card.tsx", line: 7, extra: 1 }],
  };
  const add = {
    type: "add-comment",
    item: "button",
    place: on("button"),
    element,
    text: "  Too small.  ",
    severity: "blocking",
    source: "s",
    earlierMoves: ["chip 2026-01-01"],
  };
  it("reads a comment, and shortens a large element", () => {
    const result = parseAction({ ...add, by: "me", number: 9 });
    if (!result.ok || result.action.type !== "add-comment")
      throw new Error("It was refused.");
    const { element: found, ...rest } = result.action;
    expect(rest).toEqual({
      ...{ type: "add-comment", item: "button", place: on("button") },
      ...{ text: "Too small.", severity: "blocking", source: "s" },
      earlierMoves: ["chip 2026-01-01"],
    });
    expect(found?.html).toHaveLength(2000);
    expect(Object.keys(found ?? {})).not.toContain("rect");
    expect(found?.sources).toEqual([
      { component: "Card", file: "/src/card.tsx", line: 7 },
    ]);
  });
  it("reads a comment on a site page", () => {
    const place = {
      view: "site",
      path: "/a?b=1",
      device: "phone",
      theme: "dark",
    };
    const read = (given: object) =>
      parseAction({
        ...{ ...add, item: null, element: null, source: null },
        place: given,
      });
    expect(read(place)).toMatchObject({
      ok: true,
      action: { item: null, element: null, source: null, place },
    });
    // An older build saved no item.
    expect(read(place)).not.toHaveProperty("action.place.item");
    expect(read({ ...place, item: "events" })).toHaveProperty(
      "action.place.item",
      "events",
    );
    expect(read({ ...place, item: 7 })).not.toHaveProperty("action.place.item");
  });
  it.each([
    [{ text: "   " }, '"text"'],
    [{ text: "x".repeat(5001) }, '"text"'],
    [{ severity: "urgent" }, '"severity"'],
    [{ place: null }, '"place"'],
    [{ place: { ...on("button"), device: "tv" } }, '"place"'],
    [{ item: undefined }, '"item"'],
    [{ element: { name: "x" } }, '"element"'],
    [{ source: undefined }, '"source"'],
  ])("refuses %o", (change, name) => {
    expect(parseAction({ ...add, ...change })).toEqual({
      ok: false,
      error: expect.stringContaining(name),
    });
  });
  it("reads the other actions and needs a version", () => {
    const seen = { comment: "c", version: "v" };
    const actions = [
      { ...seen, type: "edit-comment", text: "x", severity: "suggestion" },
      { ...seen, type: "delete-comment" },
      { ...seen, type: "resolve-comment", isResolved: false },
      {
        type: "send-feedback",
        comments: [seen],
        changes: [{ decision: "d", version: "v" }],
      },
      { type: "reply", comment: "c", text: "x", isSent: true },
    ];
    for (const action of actions)
      expect(parseAction(action)).toEqual({ ok: true, action });
    for (const { version: _, ...action } of actions.slice(0, 3) as {
      version: string;
    }[])
      expect(parseAction(action)).toMatchObject({ ok: false });
    expect(
      parseAction({ type: "reply", comment: "c", text: "x" }),
    ).toMatchObject({ ok: false });
  });
});
