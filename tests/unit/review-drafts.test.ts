import { afterEach, describe, expect, it } from "vitest";
import type { Comment } from "../../src/review/comments";
import type { ReviewItem } from "../../src/review/items";
import type { SitePlace } from "../../src/review/places";
import { mergeDevices } from "../../src/review/project";
import {
  draftAfterSave,
  draftOf,
  lostDrafts,
  lostPageDrafts,
  readDrafts,
  setDraft,
  takeOver,
  typedSince,
  watchDrafts,
} from "../../src/review/ui/drafts";

const comment = (values: Partial<Comment> = {}): Comment => ({
  ...{ id: "c1", number: 1, item: "card", place: null, element: null },
  ...{ text: "First", severity: "suggestion", at: 1, isSent: false },
  ...{ by: { role: "human", name: "Ada" }, replies: [], addressed: null },
  ...{
    isResolved: false,
    version: "v1",
    isAboutOldCode: false,
    earlierMoves: [],
  },
  ...values,
});

describe("text typed while a save is on its way", () => {
  it.each([
    ["First", "First", ""],
    ["First", "First ", ""],
    ["First", "First and second", "and second"],
    ["First", "First\nSecond", "Second"],
    // The end of a word is not a text of its own.
    ["First", "Firstly", "Firstly"],
    ["First", "The first", "The first"],
    ["First", "", ""],
  ])("after %j, %j leaves %j", (sent, now, left) => {
    expect(typedSince(sent, now)).toBe(left);
  });
  it("starts the next reply", () => {
    const before = draftOf(comment(), "First and second");
    const sent = { text: "First", severity: "suggestion" } as const;
    const saved = comment({ version: "v2" });
    expect(draftAfterSave(sent, before, saved, false)).toEqual(
      draftOf(saved, "and second"),
    );
    const same = draftOf(comment(), "First ");
    expect(draftAfterSave(sent, same, saved, false)).toBeNull();
  });
  it("stays whole in an edit, which can be saved again", () => {
    const sent = { text: "One", severity: "suggestion" } as const;
    const saved = comment({ text: "One", version: "v2" });
    const now = draftOf(comment(), "One two");
    expect(draftAfterSave(sent, now, saved, true)).toEqual({
      ...{ text: "One two", severity: "suggestion", comment: saved },
      base: { severity: "suggestion", version: "v2", isSent: false },
    });
    const same = draftOf(comment(), "One");
    expect(draftAfterSave(sent, same, saved, true)).toBeNull();
    const blocking = { ...same, severity: "blocking" } as const;
    expect(draftAfterSave(sent, blocking, saved, true)?.severity).toBe(
      "blocking",
    );
  });
});

describe("a refused edit", () => {
  const blocked = comment({ severity: "blocking", version: "v2" });
  it("keeps the text and takes the severity that someone else changed", () => {
    const next = takeOver(draftOf(comment(), "New text"), blocked);
    expect(next.text).toBe("New text");
    expect(next.severity).toBe("blocking");
    expect(next.base).toMatchObject({ severity: "blocking", version: "v2" });
    // The editor compares with it, to say what changed.
    expect(next.comment.severity).toBe("suggestion");
  });
  it("takes a second change too", () => {
    const once = takeOver(draftOf(comment(), "New text"), blocked);
    const twice = takeOver(once, comment({ version: "v3" }));
    expect(twice.severity).toBe("suggestion");
  });
  it("keeps a severity that the reviewer chose", () => {
    const chosen = {
      ...draftOf(comment(), "New text"),
      severity: "blocking",
    } as const;
    const other = comment({ text: "Other", version: "v2" });
    expect(takeOver(chosen, other).severity).toBe("blocking");
  });
});

describe("a reply that began while the comment was private", () => {
  it("says so until the reviewer has seen that agents can read it", () => {
    const draft = draftOf(comment(), "Only for me");
    expect(draft.base.isSent).toBe(false);
    const next = takeOver(draft, comment({ isSent: true }));
    expect(next).toMatchObject({ text: "Only for me", base: { isSent: true } });
  });
});

describe("a draft whose comment is gone", () => {
  const card: ReviewItem = {
    ...{ id: "card", name: "Card", file: "src/card.stories.tsx" },
    ...{ group: "Components", kind: "component", otherFiles: [] },
    ...{ status: null, isBuilt: true, versions: [] },
    stories: [{ id: "card--plain", slug: "plain", name: "Plain" }],
  };
  const state = (comments: Comment[], items = [card]) => ({
    comments,
    project: {
      ...{ items, devices: mergeDevices() },
      colorSchemes: ["light" as const],
    },
  });
  const drafts = new Map([
    ["reply c1", draftOf(comment(), "My reply")],
    ["edit c1", draftOf(comment(), "First")],
    ["edit c2", draftOf(comment({ id: "c2" }), "My edit")],
  ] as const);
  const keys = (...given: [ReturnType<typeof state>, string | null]) =>
    lostDrafts(drafts, ...given).map(([key]) => key);

  it("shows in the panel that had the comment", () => {
    expect(keys(state([comment(), comment({ id: "c2" })]), "card")).toEqual([]);
    // The edit of c1 has no text of its own.
    expect(keys(state([]), "card")).toEqual(["reply c1", "edit c2"]);
    expect(keys(state([]), "badge")).toEqual([]);
    expect(keys(state([]), null)).toEqual([]);
  });
  it("shows with the comments on pages when it was one", () => {
    const place: SitePlace = {
      ...{ view: "site", path: "/about", device: "phone", theme: "dark" },
    };
    const onPage = comment({ item: null, place });
    const written = new Map([
      ["reply c1", draftOf(onPage, "My reply")],
    ] as const);
    expect(lostPageDrafts(written, state([])).map(([key]) => key)).toEqual([
      "reply c1",
    ]);
    expect(lostPageDrafts(written, state([onPage]))).toEqual([]);
    expect(lostPageDrafts(drafts, state([]))).toEqual([]);
    expect(lostDrafts(written, state([]), null)).toEqual([]);
  });
  it("shows with the stray comments when its item is gone too", () => {
    expect(keys(state([], []), null)).toEqual(["reply c1", "edit c2"]);
  });
});

describe("the drafts of the page", () => {
  afterEach(() => setDraft("reply c1", null));
  it("tells its listeners about each change", () => {
    let calls = 0;
    const stop = watchDrafts(() => (calls += 1));
    const draft = draftOf(comment(), "Text");
    const before = readDrafts();
    setDraft("reply c1", draft);
    expect(readDrafts().get("reply c1")).toBe(draft);
    expect(before.size).toBe(0);
    stop();
    setDraft("reply c1", null);
    expect(calls).toBe(1);
  });
});
