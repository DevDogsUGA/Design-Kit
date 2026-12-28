import { describe, expect, it } from "vitest";
import {
  commentOf,
  type Draft,
  forgetElement,
  formatDrafts,
  moveDraft,
  pickElement,
  placeElsewhere,
  readDrafts,
  writeDraft,
} from "../../src/review/page/drafts";
import {
  NOTHING_SEEN,
  type PreviewState,
  reasonToWait,
  renderOf,
  see,
} from "../../src/review/page/seen";
import type { PreviewVersion } from "../../src/review/page/version";

const PHONE = "plain/phone/dark";
const DESKTOP = "plain/desktop/light";
const NOW: PreviewVersion = { id: "1", isKnown: true };
const LATER: PreviewVersion = { id: "2", isKnown: true };
const HEADING = { path: "main > h2", name: "h2", text: "Hello", version: "1" };
const picked = pickElement(null, HEADING, PHONE, NOW);
const written = writeDraft(picked, "Too large.", PHONE);
if (!written) throw new Error("There is no draft.");

describe("a draft", () => {
  it("is about the variation on the screen when the person starts it", () => {
    expect(writeDraft(null, "Hm", PHONE)).toEqual({
      ...{ text: "Hm", variation: PHONE, element: null },
    });
    expect(writeDraft(null, "", PHONE)).toBeNull();
  });

  it("keeps its element and its variation when another one is on the screen", () => {
    const later = writeDraft(written, "Too large!", DESKTOP);
    expect(later).toEqual({
      ...{ text: "Too large!", variation: PHONE, element: HEADING },
    });
    expect(placeElsewhere(later, DESKTOP)).toBe(PHONE);
    expect(placeElsewhere(later, PHONE)).toBeNull();
    expect(placeElsewhere(null, PHONE)).toBeNull();
    expect(later && commentOf(later, NOW)).toEqual({
      text: 'On the element h2 with the text "Hello": Too large!',
      variation: PHONE,
      pin: { path: "main > h2", name: "h2", version: "1" },
    });
  });

  it("moves to the screen only when the person says so", () => {
    expect(moveDraft(written, DESKTOP, NOW)).toEqual({
      ...{ text: "Too large.", variation: DESKTOP, element: null },
    });
    // A picked element is in the preview on the screen.
    expect(pickElement(written, HEADING, DESKTOP, NOW)).toEqual({
      ...{ text: "Too large.", variation: DESKTOP, element: HEADING },
    });
    // Without a text nothing is left to move.
    expect(moveDraft(picked, DESKTOP, NOW)).toBeNull();
  });

  it("can lose its element and keep its text", () => {
    expect(forgetElement(written)).toMatchObject({
      ...{ text: "Too large.", variation: PHONE, element: null },
    });
    expect(forgetElement(picked)).toBeNull();
  });

  it("is no comment without a text", () => {
    expect(commentOf(picked, NOW)).toBeNull();
    expect(
      commentOf({ text: " Hm ", variation: null, element: null }, NOW),
    ).toEqual({ text: "Hm" });
  });

  it("comes back from the storage of the tab", () => {
    const drafts = new Map<string, Draft>([
      ["a.tsx", written],
      ["b.tsx", { text: "Hm", variation: null, element: null }],
      ["c.tsx", picked],
    ]);
    expect(readDrafts(formatDrafts(drafts))).toEqual(drafts);
  });

  it("keeps its text and loses its element when the previews are other ones", () => {
    expect(commentOf(written, NOW)).not.toBeNull();
    // Nobody can add it before the person says what it is about.
    for (const now of [LATER, { id: "unknown", isKnown: false }])
      expect(commentOf(written, now)).toBeNull();
    // It says so until the person answers, also after a reload.
    const later = writeDraft(written, "Too large!", PHONE);
    if (!later) throw new Error("There is no draft.");
    const read = readDrafts(formatDrafts(new Map([["a.tsx", later]])));
    const lost = read.get("a.tsx");
    if (!lost) throw new Error("There is no draft.");
    expect(lost).toEqual({ ...written, text: "Too large!" });
    expect(commentOf(lost, LATER)).toBeNull();
    const again = pickElement(lost, HEADING, PHONE, LATER);
    expect(commentOf(again, LATER)).toMatchObject({
      pin: { path: "main > h2", version: "2" },
    });
    const without = forgetElement(lost);
    expect(without && commentOf(without, LATER)).toEqual({
      ...{ text: "Too large!", variation: PHONE },
    });
    // A draft without an element is about the same variation as before.
    const plain = { text: "Hm", variation: PHONE, element: null };
    expect(commentOf(plain, LATER)).toEqual({ text: "Hm", variation: PHONE });
  });

  it("can name an element of previews that nobody knows, until a reload", () => {
    const unknown = { id: "unknown a", isKnown: false };
    const draft = pickElement(written, HEADING, PHONE, unknown);
    expect(commentOf(draft, unknown)?.text).toContain("On the element h2");
    expect(commentOf(draft, { id: "unknown b", isKnown: false })).toBeNull();
  });

  it("waits for an answer about its lost element, whatever else the person does", () => {
    // To write the whole text again is no answer.
    const empty = writeDraft(written, "", PHONE);
    expect(empty).toEqual({ ...written, text: "" });
    const rewritten = writeDraft(empty, "Too small.", PHONE);
    expect(rewritten && commentOf(rewritten, LATER)).toBeNull();
    // To move it to another variation is none either.
    const moved = moveDraft(written, DESKTOP, LATER);
    if (!moved) throw new Error("There is no draft.");
    expect(moved).toMatchObject({ text: "Too large.", variation: DESKTOP });
    // The element was never in that variation, so no version has it there.
    for (const version of [NOW, LATER])
      expect(commentOf(moved, version)).toBeNull();
    const stored = new Map<string, Draft>([["b.tsx", moved]]);
    expect(readDrafts(formatDrafts(stored))).toEqual(stored);
  });

  it("does not come back when the page would not have written it", () => {
    for (const text of [null, "{", "{}", '["a.tsx"]']) {
      expect(readDrafts(text).size).toBe(0);
    }
    const old = { path: "main > h2", name: "h2", text: "Hello" };
    const read = readDrafts(
      JSON.stringify([["a.tsx", { ...written, element: old }]]),
    ).get("a.tsx");
    expect(read && commentOf(read, NOW)).toBeNull();
    for (const draft of [
      null,
      { text: 1, variation: null, element: null },
      { text: "", variation: PHONE, element: null },
      { text: "x".repeat(5001), variation: null, element: null },
      { text: "Hm", variation: 1, element: null },
    ])
      expect(readDrafts(JSON.stringify([["a.tsx", draft]])).size).toBe(0);
  });
});

describe("what the previews have said", () => {
  const after = (...states: PreviewState[]) =>
    reasonToWait(states.reduce(see, NOTHING_SEEN));

  it("opens Approve only after a story has rendered", () => {
    expect(after()).toContain("is loading");
    expect(after("silent")).toContain("did not start");
    expect(after("failed")).toContain("reported an error");
    expect(after("rendered")).toBeNull();
    // A slow preview can still render.
    expect(after("silent", "rendered")).toBeNull();
  });

  it("counts only the story that the page asked for", () => {
    expect(renderOf("tile--plain", "tile--plain")).toBe("rendered");
    // The code of a preview can open another story, or name none.
    for (const reported of ["panel--plain", null]) {
      const state = renderOf(reported, "tile--plain");
      expect(after(state)).toContain("shows another story");
      expect(after(state, "rendered")).toBeNull();
      expect(after("rendered", state)).toBeNull();
    }
  });

  it("needs one story, and not each one", () => {
    expect(after("failed", "loading")).toContain("is loading");
    expect(after("failed", "loading", "rendered")).toBeNull();
    expect(after("rendered", "loading", "failed")).toBeNull();
  });
});
