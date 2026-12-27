import { describe, expect, it } from "vitest";
import { createPicks } from "../../src/review/ui/picks";

/** The first click is in a slow preview, and the second one in another. */
const now = Date.now();
const slow = { pick: "slow", at: now };
const fast = { pick: "fast", at: now + 1 };

describe("two clicks while the key of Inspect is down", () => {
  it("pick the last element, whichever preview answers first", () => {
    for (const answers of [
      ["fast", "slow"],
      ["slow", "fast"],
    ]) {
      const picks = createPicks();
      picks.start("many");
      expect(picks.accept(slow)).toBe(true);
      expect(picks.accept(fast)).toBe(true);
      expect(answers.filter(picks.take)).toEqual(["fast"]);
    }
  });
  it("count in the order of the clicks when the first report is late", () => {
    const picks = createPicks();
    picks.start("many");
    expect(picks.accept(fast)).toBe(true);
    expect(picks.accept(slow)).toBe(false);
    expect(["slow", "fast"].filter(picks.take)).toEqual(["fast"]);
  });
  it("pick one after the other when each answer comes before the next", () => {
    const picks = createPicks();
    picks.start("many");
    picks.accept(slow);
    expect(picks.take("slow")).toBe(true);
    picks.accept(fast);
    expect(picks.take("fast")).toBe(true);
  });
});

describe("one click on Inspect", () => {
  it("picks one element when two previews report a click", () => {
    const picks = createPicks();
    picks.start("once");
    expect(picks.accept(slow)).toBe(true);
    expect(picks.accept(fast)).toBe(false);
    expect(["fast", "slow"].filter(picks.take)).toEqual(["slow"]);
  });
  it("picks again after the next click on Inspect", () => {
    const picks = createPicks();
    picks.start("once");
    picks.accept(slow);
    picks.start("once");
    expect(picks.accept(fast)).toBe(true);
    expect(["slow", "fast"].filter(picks.take)).toEqual(["fast"]);
  });
});

it("says whether the one click of Inspect got no element", () => {
  const picks = createPicks();
  picks.start("many");
  picks.accept(slow);
  expect(picks.drop()).toBe(false);
  picks.start("once");
  expect(picks.drop()).toBe(false);
  picks.accept(slow);
  picks.take("slow");
  expect(picks.drop()).toBe(false);
});

it("goes on after the one click whose element is gone", () => {
  const picks = createPicks();
  picks.start("once");
  picks.accept(fast);
  expect(picks.isWaitingFor("slow")).toBe(false);
  expect(picks.isWaitingFor("fast")).toBe(true);
  expect(picks.drop()).toBe(true);
  expect(picks.take("fast")).toBe(false);
  // The page of this click is gone, and never said so.
  picks.start("once");
  picks.accept({ pick: "old", at: now - 60_000 });
  expect(picks.drop()).toBe(false);
});

it("does not turn Inspect on again after the reviewer used it", () => {
  const picks = createPicks();
  picks.start("once");
  picks.accept(slow);
  // They turned it on and off while the element was still loading.
  picks.start("once");
  expect(picks.isWaitingFor("slow")).toBe(true);
  expect(picks.drop()).toBe(false);
});

it("picks nothing before Inspect is on, or after another page opened", () => {
  const picks = createPicks();
  expect(picks.accept(slow)).toBe(false);
  expect(picks.take("slow")).toBe(false);
  picks.start("once");
  picks.accept(slow);
  expect(picks.drop()).toBe(true);
  expect(picks.take("slow")).toBe(false);
});
