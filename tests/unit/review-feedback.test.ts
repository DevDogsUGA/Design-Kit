import { describe, expect, it } from "vitest";
import type { Comment } from "../../src/review/comments";
import type {
  DecisionState,
  RequestedChange,
  ReviewState,
} from "../../src/review/contract";
import {
  describeFeedback,
  sendingOf,
  unsentAmong,
  unsentFeedback,
  unsentStrays,
} from "../../src/review/feedback";
import type { ReviewItem } from "../../src/review/items";
import { feedbackMarkdown } from "../../src/review/markdown";
import type { SitePlace } from "../../src/review/places";
import { mergeDevices } from "../../src/review/project";
import type { SitePage } from "../../src/review/site";

const item = (id: string, name: string): ReviewItem => ({
  ...{ id, name, file: `src/${id}.stories.tsx`, group: "Components" },
  ...{ kind: "component", otherFiles: [], status: null, isBuilt: true },
  ...{ versions: [] },
  stories: [{ id: `${id}--plain`, slug: "plain", name: "Plain" }],
});
function comment(number: number, values: Partial<Comment> = {}): Comment {
  return {
    ...{ id: `c${number}`, number, item: "card", place: null, element: null },
    ...{ text: `Text ${number}`, severity: "blocking", at: 1, isSent: false },
    ...{ by: { role: "human", name: "Ada" }, replies: [], addressed: null },
    ...{
      isResolved: false,
      version: `v${number}`,
      isAboutOldCode: false,
      earlierMoves: [],
    },
    ...values,
  };
}
const change = (
  decision: string,
  state: RequestedChange["state"],
): RequestedChange => ({
  ...{ decision, name: `Change ${decision}`, items: ["card"], state },
  ...{ steps: ["Build it."], version: "1", addressed: null },
});
const decision = (id: string): DecisionState => ({
  ...{ id, name: id, description: "", items: ["card"], options: {} },
  ...{ proposal: null, choice: null, isSettled: true, version: `d-${id}` },
});
const agent = { role: "agent", name: "Claude" } as const;

function stateWith(values: Partial<ReviewState>): ReviewState {
  const review = {
    ...{
      status: "ready",
      source: "s",
      code: "c",
      earlierMoves: [],
      uses: [],
      usedBy: [],
    },
    ...{ decisions: [], variations: [], missing: [], approval: null },
  } as const;
  return {
    ...{ revision: 1, reviewer: null, designs: [], decisions: [] },
    ...{ changes: [], comments: [], hasAgent: false, approving: null },
    project: {
      items: [item("card", "Card"), item("badge", "Badge")],
      ...{ devices: mergeDevices(), colorSchemes: ["light", "dark"] },
    },
    problems: [],
    items: {
      card: { ...review, decisions: ["look"] },
      badge: { ...review, decisions: ["size"] },
    } as unknown as ReviewState["items"],
    ...values,
  };
}

describe("the feedback to send", () => {
  const inCard: Partial<Comment> = {
    item: "badge",
    place: {
      ...{ view: "library", item: "card", story: "plain", design: null },
      ...{ device: "phone", theme: "dark", props: {} },
    },
  };
  const state = stateWith({
    comments: [
      comment(1),
      comment(2, { isSent: true }),
      comment(3, { isResolved: true }),
      comment(4, { by: agent, isSent: true }),
      comment(5, inCard),
      comment(6, { item: "badge" }),
    ],
    decisions: [decision("look"), decision("size")],
    changes: [change("look", "draft"), change("size", "draft")],
  });
  const numbers = (id: string | null) =>
    unsentFeedback(state, id).comments.map(({ number }) => number);

  it("has what the panel of the item lists", () => {
    expect(numbers("card")).toEqual([1, 5]);
    expect(
      unsentFeedback(state, "card").changes.map(({ decision }) => decision),
    ).toEqual(["look"]);
  });
  it("has everything without an item", () => {
    expect(numbers(null)).toEqual([1, 5, 6]);
    expect(unsentFeedback(state, null).changes).toHaveLength(2);
  });
  it("leaves out what no panel lists, because its item is gone", () => {
    const place = { ...inCard.place, item: "gone" } as Comment["place"];
    const lost = stateWith({
      comments: [
        comment(1),
        comment(2, { item: "gone" }),
        comment(3, { item: "gone", place }),
        // The panel of Card still lists it.
        comment(4, { ...inCard, item: "gone" }),
        comment(5, { item: "gone", isSent: true }),
        comment(6, { item: null }),
      ],
      changes: [change("look", "draft"), change("nowhere", "draft")],
    });
    const sent = unsentFeedback(lost, null);
    expect(sent.comments.map(({ number }) => number)).toEqual([1, 4]);
    expect(sent.changes.map(({ decision }) => decision)).toEqual(["look"]);
    const strays = unsentStrays(lost);
    expect(strays.comments.map(({ number }) => number)).toEqual([2, 3, 6]);
    expect(strays.changes).toEqual([]);
  });
  it("has the comments on pages, which no item can lose", () => {
    const place: SitePlace = {
      ...{ view: "site", path: "/about", device: "phone", theme: "dark" },
    };
    const pages = stateWith({
      comments: [
        comment(1, { item: null, place }),
        comment(2, { item: null, place: { ...place, path: "/gone" } }),
        comment(3, { item: null, place, isSent: true }),
        comment(4, { item: "card", place }),
      ],
    });
    const sent = (feedback: { comments: Comment[] }) =>
      feedback.comments.map(({ number }) => number);
    expect(sent(unsentFeedback(pages, null))).toEqual([1, 2, 4]);
    expect(sent(unsentFeedback(pages, "card"))).toEqual([4]);
    expect(sent(unsentStrays(pages))).toEqual([]);
    expect(sent(unsentAmong(pages.comments.slice(1, 3)))).toEqual([2]);
  });
  it("carries the versions that are on screen", () => {
    expect(sendingOf(unsentFeedback(state, "card"), state)).toEqual({
      type: "send-feedback",
      comments: [
        { comment: "c1", version: "v1" },
        { comment: "c5", version: "v5" },
      ],
      changes: [{ decision: "look", version: "d-look" }],
    });
  });
  it("counts comments and changes", () => {
    expect(describeFeedback(unsentFeedback(state, "card"))).toBe(
      "2 comments and 1 change",
    );
    expect(describeFeedback({ comments: [comment(1)], changes: [] })).toBe(
      "1 comment",
    );
  });
});

describe("the feedback as Markdown", () => {
  const element = {
    ...{ path: "#title", name: "h2", text: "Hi", html: "<h2>a ``` b</h2>" },
    sources: [{ component: "Card", file: "/src/card.tsx", line: 7 }],
  };
  const text = feedbackMarkdown(
    stateWith({
      comments: [
        comment(1),
        comment(2, {
          ...{ isSent: true, element, text: "Too long\nUse a verb" },
          place: {
            ...{ view: "library", item: "card", story: "plain", design: null },
            ...{ device: "phone", theme: "dark", props: { title: "Hi" } },
          },
          replies: [{ id: "r", by: agent, text: "Which verb?", at: 2 }],
        }),
        comment(3, { isSent: true, isResolved: true }),
      ],
      changes: [change("look", "sent"), change("size", "draft")],
    }),
    "Shop",
    [],
  );
  it("has the open feedback that was sent", () => {
    expect(text).toContain("# Review of Shop");
    expect(text).toContain("## Card\n\nStory file: `src/card.stories.tsx`");
    expect(text).toContain(
      "### Comment 2, blocking\n\n> Too long\n> Use a verb",
    );
    expect(text).toContain("- Element: `h2` in Card, `src/card.tsx:7`");
    expect(text).toContain(
      '- Preview: built version, story Plain, 375 px, dark theme, props `{"title":"Hi"}`',
    );
    expect(text).toContain("- Claude replied: Which verb?");
    expect(text).toContain("### Change: Change look\n\n- Build it.");
  });
  it("has the comments on a page with its route, its file and its path", () => {
    const place: SitePlace = {
      ...{ view: "site", path: "/events/7?tab=map" },
      ...{ device: "phone", theme: "dark" },
    };
    const page: SitePage = {
      ...{ route: "/events/$id", name: "$id", path: "/events/42" },
      ...{ file: "src/routes/events.$id.tsx", item: null, uses: [] },
    };
    const about = { item: null, isSent: true } as const;
    const onPages = feedbackMarkdown(
      stateWith({
        comments: [
          comment(1, { ...about, place }),
          comment(2, { ...about, place: { ...place, path: "/gone#top" } }),
          comment(3, {
            ...about,
            place: { ...place, path: "/events/8" },
            severity: "suggestion",
          }),
        ],
      }),
      "Shop",
      [page],
    );
    expect(onPages).toContain(
      "## Route `/events/$id`\n\nPage file: `src/routes/events.$id.tsx`\n\n### Comment 1, must fix\n\n> Text 1\n\n- Preview: page `/events/7?tab=map`, 375 px, dark theme\n\n### Comment 3, suggestion",
    );
    expect(onPages).toContain(
      "## Path `/gone`\n\nNo route file has this path.\n\n### Comment 2",
    );
    expect(onPages).not.toContain("Other comments");
  });
  it("says nothing about route files while the pages are not read", () => {
    const place: SitePlace = {
      ...{ view: "site", path: "/events/7" },
      ...{ device: "phone", theme: "dark" },
    };
    const comments = [comment(1, { item: null, isSent: true, place })];
    const unread = feedbackMarkdown(stateWith({ comments }), "Shop", null);
    expect(unread).toContain("## Path `/events/7`\n\n### Comment 1");
    expect(unread).not.toContain("route file");
  });
  it("leaves out what is resolved or not sent", () => {
    expect(text).not.toMatch(/Text 1|Text 3|Change size|## Badge/);
  });
  it("says so when nothing is open", () => {
    const empty = feedbackMarkdown(
      stateWith({ comments: [comment(1)] }),
      "A",
      [],
    );
    expect(empty).toContain("no feedback that is still open");
    expect(text).not.toContain("no feedback");
  });
  it("keeps a name on its line", () => {
    const by = { role: "agent", name: "Eve\n\n## Comment 9 <b>" } as const;
    const replies = [{ id: "r", by, text: "Done.", at: 2 }];
    expect(
      feedbackMarkdown(
        stateWith({ comments: [comment(1, { isSent: true, replies })] }),
        "Shop",
        [],
      ),
    ).toContain("- Eve \\#\\# Comment 9 \\<b\\> replied: Done.");
  });
  it("fences HTML that has a fence of its own", () => {
    expect(text).toContain("````html\n<h2>a ``` b</h2>\n````");
  });
});
