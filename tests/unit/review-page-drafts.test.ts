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

const PHONE = "plain/phone/dark";
const DESKTOP = "plain/desktop/light";
const HEADING = { path: "main > h2", name: "h2", text: "Hello" };
const picked = pickElement(null, HEADING, PHONE);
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
    expect(later && commentOf(later)).toEqual({
      text: 'On the element h2 with the text "Hello": Too large!',
      variation: PHONE,
      pin: { path: "main > h2", name: "h2" },
    });
  });

  it("moves to the screen only when the person says so", () => {
    expect(moveDraft(written, DESKTOP)).toEqual({
      ...{ text: "Too large.", variation: DESKTOP, element: null },
    });
    // A picked element is in the preview on the screen.
    expect(pickElement(written, HEADING, DESKTOP)).toEqual({
      ...{ text: "Too large.", variation: DESKTOP, element: HEADING },
    });
    // Without a text nothing is left to move.
    expect(moveDraft(picked, DESKTOP)).toBeNull();
  });

  it("can lose its element and keep its text", () => {
    expect(forgetElement(written)).toMatchObject({
      ...{ text: "Too large.", variation: PHONE, element: null },
    });
    expect(forgetElement(picked)).toBeNull();
  });

  it("is no comment without a text", () => {
    expect(commentOf(picked)).toBeNull();
    expect(commentOf({ text: " Hm ", variation: null, element: null })).toEqual(
      { text: "Hm" },
    );
  });

  it("comes back from the storage of the tab", () => {
    const drafts = new Map<string, Draft>([
      ["a.tsx", written],
      ["b.tsx", { text: "Hm", variation: null, element: null }],
    ]);
    const version = () => "1";
    expect(readDrafts(formatDrafts(drafts, version), version)).toEqual(drafts);
  });

  it("keeps its text and loses its element when the previews are other ones", () => {
    const drafts = new Map<string, Draft>([
      ["a.tsx", written],
      ["b.tsx", { text: "Hm", variation: PHONE, element: null }],
      ["c.tsx", picked],
    ]);
    const old = formatDrafts(drafts, () => "1");
    for (const now of ["2", null]) {
      const read = readDrafts(old, () => now);
      // Without a text and an element there is no draft.
      expect([...read.keys()]).toEqual(["a.tsx", "b.tsx"]);
      expect(read.get("b.tsx")).toEqual(drafts.get("b.tsx"));
      const lost = read.get("a.tsx");
      if (!lost) throw new Error("There is no draft.");
      expect(lost).toEqual({
        ...{ text: "Too large.", variation: PHONE, element: null },
        lost: 'On the element h2 with the text "Hello"',
      });
      expect(commentOf(lost)).toEqual({ text: "Too large.", variation: PHONE });
      // It says so until the person answers, also after one more reload.
      const later = writeDraft(lost, "Too large!", PHONE);
      if (!later) throw new Error("There is no draft.");
      const again = formatDrafts(new Map([["a.tsx", later]]), () => now);
      expect(readDrafts(again, () => now).get("a.tsx")).toEqual({
        ...{ ...lost, text: "Too large!" },
      });
      expect(pickElement(later, HEADING, PHONE).lost).toBeUndefined();
      expect(forgetElement(later)?.lost).toBeUndefined();
    }
  });

  it("does not come back when the page would not have written it", () => {
    for (const text of [null, "{", "{}", '["a.tsx"]']) {
      expect(readDrafts(text, () => null).size).toBe(0);
    }
    for (const draft of [
      null,
      { text: 1, variation: null, element: null },
      { text: "", variation: PHONE, element: null },
      { text: "x".repeat(5001), variation: null, element: null },
      { text: "Hm", variation: 1, element: null },
    ])
      expect(
        readDrafts(JSON.stringify([["a.tsx", draft, null]]), () => null).size,
      ).toBe(0);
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
