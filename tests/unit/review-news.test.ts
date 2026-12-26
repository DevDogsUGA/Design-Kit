import { describe, expect, it } from "vitest";
import type { Comment } from "../../src/review/comments";
import type { RequestedChange } from "../../src/review/contract";
import { newsIn } from "../../src/review/news";

const agent = { role: "agent", name: "Claude" } as const;
const human = { role: "human", name: "Ada" } as const;
function comment(number: number, values: Partial<Comment> = {}): Comment {
  return {
    ...{ id: `c${number}`, number, item: "card", place: null, element: null },
    ...{ text: "Too wide", severity: "blocking", at: 1, isSent: true },
    ...{ by: human, replies: [], addressed: null, isResolved: false },
    ...{ version: "1", isAboutOldCode: false, earlierMoves: [] },
    ...values,
  };
}
const change = (values: Partial<RequestedChange> = {}): RequestedChange => ({
  ...{ decision: "look", name: "Orbit", items: ["card"], steps: [] },
  ...{ version: "1", state: "sent", addressed: null },
  ...values,
});
const review = (
  comments: Comment[],
  changes: RequestedChange[] = [],
): Parameters<typeof newsIn>[0] => ({ comments, changes });
const reply = (id: string, by: Comment["by"] = agent) => ({
  ...{ id, by, text: "Done?", at: 2 },
});
const report = { by: "Claude", text: "It is in the code.", at: 3 };

describe("news from agents", () => {
  const before = review([comment(1), comment(2)], [change()]);
  it("is empty when only the reviewer did something", () => {
    const after = review(
      [comment(1, { replies: [reply("a", human)] }), comment(3)],
      [change({ state: "done" })],
    );
    expect(newsIn(before, before)).toEqual([]);
    expect(newsIn(before, after)).toEqual([]);
  });
  it("names the agent and the comment of a reply", () => {
    const after = review([comment(1, { replies: [reply("a")] }), comment(2)]);
    expect(newsIn(before, after)).toEqual([
      { text: "Claude replied to comment 1.", item: "card", comment: "c1" },
    ]);
  });
  it("tells once that a comment is addressed", () => {
    const after = review([
      comment(1),
      comment(2, { addressed: report, replies: [reply("a")] }),
    ]);
    expect(newsIn(before, after)).toEqual([
      { text: "Claude addressed comment 2.", item: "card", comment: "c2" },
    ]);
    expect(newsIn(after, after)).toEqual([]);
  });
  it("tells when an agent addresses the same comment again", () => {
    const first = review([comment(1, { addressed: report })]);
    const again = review([comment(1, { addressed: { ...report, at: 9 } })]);
    expect(newsIn(first, again)).toHaveLength(1);
  });
  it("has the comments that an agent wrote", () => {
    const after = review([comment(1), comment(2), comment(3, { by: agent })]);
    expect(newsIn(before, after)).toEqual([
      { text: "Claude wrote comment 3.", item: "card", comment: "c3" },
    ]);
  });
  it("has the changes that an agent reports as done", () => {
    const after = review(
      [comment(1), comment(2)],
      [change({ state: "addressed", addressed: report })],
    );
    expect(newsIn(before, after)).toEqual([
      { text: "Claude reports Orbit done.", item: "card", comment: null },
    ]);
  });
});
