/** The nine rules of the design review, in their order. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type DecideInput,
  type DecideItem,
  decide,
  listReviewers,
} from "../../src/gate/decide";
import { formatRecord, type RecordItem } from "../../src/gate/record";
import type {
  ChangeBelow,
  HostComment,
  Person,
  Role,
} from "../../src/host/types";

const NOW = "a".repeat(64);
const OLD = "b".repeat(64);
const BUTTON = "apps/web/src/ui/button.stories.tsx";
const CARD = "apps/web/src/ui/card.stories.tsx";

const person = (id: string, name: string): Person => ({
  id,
  name,
  isBot: false,
});
const ADA = person("1", "ada");
const BO = person("2", "bo");
const CY = person("3", "cy");

const changed = (story: string): DecideItem => ({
  story,
  state: "changed",
  hash: NOW,
});
const approve = (story: string, hash = NOW): RecordItem => ({
  story,
  verdict: "approved",
  hash,
});
const refuse = (story: string, text = "Too light."): RecordItem => ({
  story,
  verdict: "changes",
  comments: [{ text }],
});

/** Each comment is one second newer than the one before it. */
let clock = 0;
function comment(
  author: Person | null,
  content: RecordItem[] | string,
  more: Partial<HostComment> = {},
): HostComment {
  clock += 1;
  let body: string;
  if (typeof content === "string") body = content;
  else {
    const written = formatRecord({ head: "c".repeat(40), items: content });
    if (written.kind !== "text") throw new Error(written.kind);
    body = written.text;
  }
  return {
    id: String(clock),
    url: null,
    author,
    body,
    createdAt: new Date(Date.UTC(2026, 11, 27) + clock * 1000).toISOString(),
    isEdited: false,
    ...more,
  };
}

function run(comments: HostComment[], more: Partial<DecideInput> = {}) {
  const roles = new Map<string, Role>([
    [ADA.id, "write"],
    [BO.id, "admin"],
    [CY.id, "read"],
  ]);
  return decide({
    items: [changed(CARD)],
    comments,
    roles,
    author: null,
    settings: { authorCanApprove: false },
    ...more,
  });
}
const DAMAGED = '```json\n{"designKitReview": 1, "items": [}\n```';

describe("Rule 1: only people with write access count", () => {
  it("counts write and admin", () => {
    expect(run([comment(ADA, [approve(CARD)])]).state).toBe("passed");
    expect(run([comment(BO, [approve(CARD)])]).state).toBe("passed");
  });

  it("counts nobody with less, and nobody without a role", () => {
    for (const author of [CY, person("4", "ada")])
      expect(run([comment(author, [approve(CARD)])]).state).toBe("pending");
  });

  it("counts no bot and no deleted account", () => {
    const bot = { ...ADA, isBot: true };
    expect(run([comment(bot, [approve(CARD)])]).state).toBe("pending");
    expect(run([comment(null, [approve(CARD)])]).state).toBe("pending");
  });

  it("stops counting a person who lost write access", () => {
    const comments = [comment(ADA, [approve(CARD)])];
    const roles = new Map<string, Role>([[ADA.id, "none"]]);
    expect(run(comments, { roles }).state).toBe("pending");
  });

  it("lets nobody else hold the gate back", () => {
    const comments = [
      comment(ADA, [approve(CARD)]),
      comment(CY, [refuse(CARD)]),
      comment(CY, DAMAGED),
      comment({ ...BO, isBot: true }, [refuse(CARD)]),
      comment(null, DAMAGED),
    ];
    expect(run(comments).state).toBe("passed");
  });
});

describe("Rule 2: the newest record of a person replaces their older ones", () => {
  it("takes back an approval that the newer one does not have", () => {
    const comments = [comment(ADA, [approve(CARD)]), comment(ADA, [])];
    expect(run(comments).state).toBe("pending");
  });

  it("does not depend on the order of the list", () => {
    const first = comment(ADA, [refuse(CARD)]);
    const second = comment(ADA, [approve(CARD)]);
    expect(run([second, first]).state).toBe("passed");
  });

  it("takes the higher id of two comments in the same second", () => {
    const at = { createdAt: "2026-12-27T10:00:00.000Z" };
    const nine = comment(ADA, [refuse(CARD)], { ...at, id: "9" });
    const ten = comment(ADA, [approve(CARD)], { ...at, id: "10" });
    expect(run([ten, nine]).state).toBe("passed");
    expect(
      run([
        { ...ten, id: "9" },
        { ...nine, id: "10" },
      ]).state,
    ).toBe("pending");
  });

  it("keeps a record when a normal comment follows, also an edited one", () => {
    const comments = [
      comment(ADA, [approve(CARD)]),
      comment(ADA, "Thanks!", { isEdited: true }),
    ];
    expect(run(comments).state).toBe("passed");
  });

  it("knows a person by the id and not by the name", () => {
    const comments = [
      comment(ADA, [refuse(CARD)]),
      comment({ ...ADA, name: "ada-new" }, [approve(CARD)]),
    ];
    expect(run(comments).state).toBe("passed");
  });
});

describe("Rule 3: the author's approvals", () => {
  it("do not count, also when nobody else has write access", () => {
    const result = run([comment(ADA, [approve(CARD)])], { author: ADA });
    expect(result.state).toBe("pending");
    expect(result.lines[0]?.reasons).toEqual([
      "ada is the author, so their own approval does not count. Another person with write access has to approve it.",
    ]);
  });

  it("count when the default branch says so", () => {
    const settings = { authorCanApprove: true };
    const comments = [comment(ADA, [approve(CARD)])];
    expect(run(comments, { author: ADA, settings }).state).toBe("passed");
  });

  it("do not hide the approval of someone else", () => {
    const comments = [
      comment(ADA, [approve(CARD)]),
      comment(BO, [approve(CARD)]),
    ];
    expect(run(comments, { author: ADA }).state).toBe("passed");
  });

  it("are no reason to ignore the author's request for a change", () => {
    const comments = [
      comment(BO, [approve(CARD)]),
      comment(ADA, [refuse(CARD)]),
    ];
    expect(run(comments, { author: ADA }).state).toBe("pending");
  });
});

describe("Rule 4: one approval for the current review hash", () => {
  it("takes no approval of an older version", () => {
    const result = run([comment(ADA, [approve(CARD, OLD)])]);
    expect(result.state).toBe("pending");
    expect(result.lines[0]?.reasons).toEqual([
      "ada approved another version. Someone has to review this one.",
    ]);
  });

  it("takes no approval of another item, and names one that does not exist", () => {
    const items: DecideItem[] = [
      changed(CARD),
      { story: BUTTON, state: "unchanged" },
    ];
    const comments = [comment(ADA, [approve(BUTTON), approve("cards.mdx")])];
    const result = run(comments, { items });
    expect(result.state).toBe("pending");
    expect(result.notes).toEqual([
      "ada approved cards.mdx, and there is no such story.",
    ]);
  });

  it("joins two people who approve different items", () => {
    const items = [changed(BUTTON), changed(CARD)];
    const comments = [
      comment(ADA, [approve(CARD)]),
      comment(BO, [approve(BUTTON)]),
    ];
    const result = run(comments, { items });
    expect(result).toMatchObject({
      state: "passed",
      text: "2 components reviewed.",
    });
    expect(result.lines).toEqual([
      { story: BUTTON, state: "approved", reasons: ["bo approved it."] },
      { story: CARD, state: "approved", reasons: ["ada approved it."] },
    ]);
    expect(run(comments.slice(0, 1), { items }).text).toBe(
      "1 of 2 components waits for a design review.",
    );
  });

  it("handles a new item in the same way", () => {
    const items: DecideItem[] = [{ story: CARD, state: "added", hash: NOW }];
    expect(run([], { items }).state).toBe("pending");
    expect(run([comment(ADA, [approve(CARD)])], { items }).state).toBe(
      "passed",
    );
  });

  it("has no trouble with a story that has the name of a method", () => {
    const items = [changed("__proto__"), changed("constructor")];
    expect(run([], { items }).lines.map(({ state }) => state)).toEqual([
      "waiting",
      "waiting",
    ]);
  });
});

describe("Rule 5: a request for a change holds the item back", () => {
  it("also when someone else approves, and after new commits", () => {
    const comments = [
      comment(ADA, [refuse(CARD)]),
      comment(BO, [approve(CARD)]),
    ];
    const result = run(comments);
    expect(result.state).toBe("pending");
    expect(result.text).toBe("card needs a change, says ada.");
    expect(result.lines).toEqual([
      {
        story: CARD,
        state: "changes-requested",
        reasons: [
          "ada asks for a change: Too light. After the change, ada has to post a new review.",
        ],
      },
    ]);
  });

  it("until that person writes a new record or deletes the comment", () => {
    const approval = comment(BO, [approve(CARD)]);
    const request = comment(ADA, [refuse(CARD)]);
    expect(run([approval, request, comment(ADA, [])]).state).toBe("passed");
    expect(run([approval]).state).toBe("passed");
  });

  it("does not hold back what the pull request does not change, and says so", () => {
    const items: DecideItem[] = [
      changed(CARD),
      { story: BUTTON, state: "unchanged" },
    ];
    const comments = [
      comment(ADA, [approve(CARD), refuse(BUTTON), refuse("old.stories.tsx")]),
    ];
    const result = run(comments, { items });
    expect(result.state).toBe("passed");
    expect(result.notes).toEqual([
      `ada asks for a change to ${BUTTON}, and this change does not touch it.`,
      "ada asks for a change to old.stories.tsx, and this change does not touch it.",
    ]);
  });
});

describe("Rule 6: an edited, damaged or newer record", () => {
  const LATER = '```json\n{"designKitReview": 2}\n```';
  it.each([
    [
      "edited",
      () => comment(ADA, [approve(CARD)], { isEdited: true }),
      "ada has to post the review again or delete it, because it was edited.",
    ],
    [
      "damaged",
      () => comment(ADA, DAMAGED),
      "ada has to post the review again or delete it, because it is damaged.",
    ],
    [
      "of an unknown version",
      () => comment(ADA, LATER),
      "ada has to post the review again or delete it, because it has version 2.",
    ],
  ])("holds everything back when it is %s", (_name, create, text) => {
    const result = run([
      comment(ADA, [approve(CARD)]),
      comment(BO, [approve(CARD)]),
      create(),
    ]);
    expect(result.state).toBe("pending");
    expect(result.text).toBe(text);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("ada");
    // The item itself has the approval of someone else.
    expect(result.lines[0]?.state).toBe("approved");
  });

  it("does not matter when a newer record is good", () => {
    const comments = [
      comment(ADA, DAMAGED),
      comment(ADA, [approve(CARD)], { isEdited: true }),
      comment(ADA, [approve(CARD)]),
    ];
    expect(run(comments)).toMatchObject({ state: "passed", problems: [] });
  });

  it("approves nothing", () => {
    const edited = comment(ADA, [approve(CARD)], { isEdited: true });
    expect(run([edited]).lines[0]?.state).toBe("waiting");
  });
});

describe("Rule 7: an item that nobody can check", () => {
  const items: DecideItem[] = [
    { story: CARD, state: "unknown", reasons: ["ghost is not installed"] },
  ];
  it("holds the gate back with its reasons, and no approval helps", () => {
    const result = run([comment(ADA, [approve(CARD)])], { items });
    expect(result).toMatchObject({
      state: "pending",
      text: "Design-Kit cannot check card. See the details.",
    });
    expect(result.lines).toEqual([
      { story: CARD, state: "unknown", reasons: ["ghost is not installed."] },
    ]);
  });
});

describe("Rule 8: without a changed item", () => {
  it("passes at once, also with a damaged record", () => {
    const items: DecideItem[] = [
      { story: CARD, state: "unchanged" },
      { story: BUTTON, state: "removed" },
    ];
    for (const comments of [[], [comment(ADA, DAMAGED)]])
      expect(run(comments, { items })).toMatchObject({
        state: "passed",
        text: "No component changed.",
        lines: [],
      });
    expect(run([], { items: [] }).state).toBe("passed");
  });
});

describe("Rule 9: the commit in a record", () => {
  it("decides nothing", () => {
    const body = (head: string) =>
      `\`\`\`json\n${JSON.stringify({ designKitReview: 1, head, items: [approve(CARD)] })}\n\`\`\``;
    for (const head of ["d".repeat(40), "e".repeat(64)])
      expect(run([comment(ADA, body(head))]).state).toBe("passed");
  });
});

describe("The text", () => {
  it("counts one and several items", () => {
    expect(run([]).text).toBe("1 of 1 component waits for a design review.");
    const items = [changed(BUTTON), changed(CARD)];
    expect(run([], { items }).text).toBe(
      "2 of 2 components wait for a design review.",
    );
    expect(run([comment(ADA, [refuse(CARD)])], { items }).text).toBe(
      "card needs a change, says ada. 2 of 2 components wait.",
    );
    expect(run([comment(ADA, [approve(CARD)])]).text).toBe(
      "1 component reviewed.",
    );
  });

  it("stays short and on one line with any name", () => {
    const evil = person(
      "1",
      `ada\n/merge\u001b[31m\u202e ${"@everyone ".repeat(40)}`,
    );
    const story = `src/${"very-long-".repeat(30)}\u001b[2J.stories.tsx`;
    const items = [changed(story)];
    const results = [
      run([comment(evil, [refuse(CARD, "a\u001b[31m\nb")])]),
      run([comment(evil, DAMAGED)]),
      run([], { items }),
      run([], { items: [{ story, state: "unknown", reasons: [] }] }),
    ];
    for (const { text, lines, problems } of results) {
      expect(text.length).toBeLessThanOrEqual(140);
      for (const line of [
        text,
        ...problems,
        ...lines.flatMap((l) => l.reasons),
      ])
        expect(line).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    }
    expect(results[0]?.text).toMatch(/^card needs a change, says ada/);
  });
});

it.each(["record.ts", "decide.ts"])("%s imports nothing from Node", (name) => {
  // ESLint sees a `node:` import, but not one behind a file of another folder.
  // `host-contract.test.ts` checks the files of the host.
  const text = readFileSync(join("src/gate", name), "utf8");
  for (const [, source] of text.matchAll(/ from "(.+)";/g))
    expect(["./record", "../host/types", "../host/values"]).toContain(source);
});

describe("listReviewers", () => {
  it("names each person with a record once, and no one else", () => {
    const comments = [
      comment(ADA, [approve(CARD)]),
      comment(ADA, "Thanks!"),
      comment(BO, DAMAGED),
      comment(CY, "Nice."),
      comment({ ...person("5", "ci"), isBot: true }, [approve(CARD)]),
      comment(null, [approve(CARD)]),
    ];
    expect(listReviewers(comments)).toEqual([ADA, BO]);
  });

  it("takes the name from the newest record", () => {
    const renamed = { ...ADA, name: "ada-new" };
    const comments = [comment(ADA, []), comment(renamed, [])];
    expect(listReviewers(comments)).toEqual([renamed]);
  });
});

describe("An approval of a change below in a stack", () => {
  const below = (
    comments: HostComment[],
    more: Partial<ChangeBelow> = {},
  ): ChangeBelow => ({
    ...{ name: "pull request 12", author: null, comments },
    ...more,
  });
  const reasonsOf = (...args: Parameters<typeof run>) =>
    run(...args).lines.flatMap(({ reasons }) => reasons);

  it("counts for the same content, and says where it is", () => {
    const result = run([], { below: [below([comment(ADA, [approve(CARD)])])] });
    expect(result).toMatchObject({
      state: "passed",
      text: "1 component reviewed.",
      lines: [
        {
          ...{ state: "approved", isFromBelow: true },
          reasons: ["ada approved it in pull request 12."],
        },
      ],
      notes: [],
    });
  });

  it("does not count for another version", () => {
    const comments = [comment(ADA, [approve(CARD, OLD)])];
    const result = run([], { below: [below(comments)] });
    expect(result.state).toBe("pending");
    expect(result.notes).toEqual([]);
  });

  it("does not count from a person without write access", () => {
    for (const author of [CY, null, { ...ADA, isBot: true }])
      expect(
        run([], { below: [below([comment(author, [approve(CARD)])])] }).state,
      ).toBe("pending");
  });

  it("counts for no item that nobody can check", () => {
    const items: DecideItem[] = [
      { story: CARD, state: "unknown", reasons: ["A link."] },
    ];
    const comments = [comment(ADA, [approve(CARD)])];
    expect(run([], { items, below: [below(comments)] }).state).toBe("pending");
  });

  it("stays when a review of this change does not name the story", () => {
    const items = [changed(CARD), changed(BUTTON)];
    // The same person, with a newer review of the upper pull request.
    const lower = below([comment(ADA, [approve(CARD)])]);
    const result = run([comment(ADA, [approve(BUTTON)])], {
      ...{ items, below: [lower] },
    });
    expect(result.state).toBe("passed");
  });

  it("does not beat a request for a change here", () => {
    const lower = below([comment(ADA, [approve(CARD)])]);
    const result = run([comment(BO, [refuse(CARD)])], { below: [lower] });
    expect(result.lines[0]?.state).toBe("changes-requested");
  });

  it("does not count while anyone asks for a change below", () => {
    const first = below([comment(ADA, [approve(CARD)])]);
    const second = below([comment(BO, [refuse(CARD)])], {
      name: "pull request 11",
    });
    const mixed = below([
      comment(ADA, [approve(CARD)]),
      comment(BO, [refuse(CARD)]),
    ]);
    expect(run([], { below: [mixed] }).state).toBe("pending");
    const request = "bo asks for a change to it in pull request 11.";
    expect(reasonsOf([], { below: [first, second] })).toEqual([
      ...[request, "So no approval from below counts."],
    ]);
    // An approval of this change is newer knowledge. It still names the request.
    expect(
      run([comment(ADA, [approve(CARD)])], { below: [first, second] }),
    ).toMatchObject({
      state: "passed",
      lines: [
        {
          reasons: ["ada approved it.", request],
          requestedBelow: [request],
        },
      ],
    });
    // Each line has the request for the page.
    for (const comments of [[], [comment(ADA, [refuse(CARD)])]])
      expect(
        run(comments, { below: [first, second] }).lines[0]?.requestedBelow,
      ).toEqual([request]);
    expect(run([], { below: [first] }).lines[0]).not.toHaveProperty(
      "requestedBelow",
    );
    // A request about another component changes nothing.
    const other = below([comment(BO, [refuse(BUTTON)])]);
    expect(run([], { below: [first, other] }).state).toBe("passed");
  });

  it("does not count while a review below is edited, damaged or newer", () => {
    const good = below([comment(ADA, [approve(CARD)])]);
    for (const bad of [
      comment(BO, [approve(CARD)], { isEdited: true }),
      comment(BO, DAMAGED),
      comment(BO, '```json\n{"designKitReview": 2}\n```'),
    ]) {
      const input = { below: [good, below([bad])] };
      expect(run([], input).state).toBe("pending");
      expect(reasonsOf([], input)[0]).toContain(
        "No approval from below counts, because of the review of bo in pull request 12",
      );
      // It holds nothing else back.
      expect(run([comment(ADA, [approve(CARD)])], input).state).toBe("passed");
    }
    // A stranger can break no stack.
    const stranger = below([comment(CY, DAMAGED)]);
    expect(run([], { below: [good, stranger] }).state).toBe("passed");
  });

  it("does not count when the person withdrew it", () => {
    const comments = [comment(ADA, [approve(CARD)]), comment(ADA, [])];
    expect(run([], { below: [below(comments)] }).state).toBe("pending");
  });

  it("does not count from the author of either change", () => {
    const comments = [comment(ADA, [approve(CARD)])];
    const own = { below: [below(comments, { author: ADA })] };
    const upper = { below: [below(comments, { author: BO })], author: ADA };
    for (const input of [own, upper]) {
      expect(run([], input).state).toBe("pending");
      expect(reasonsOf([], input)[0]).toContain("author in this stack");
      const settings = { authorCanApprove: true };
      expect(run([], { ...input, settings }).state).toBe("passed");
    }
  });

  it("makes no note about a story that only the lower change has", () => {
    const comments = [
      comment(ADA, [approve(CARD), approve("gone.stories.tsx")]),
    ];
    expect(run([], { below: [below(comments)] }).notes).toEqual([]);
  });

  it("names a request below that replaced the approval of the same person", () => {
    const comments = [
      comment(ADA, [approve(CARD)]),
      comment(ADA, [refuse(CARD)]),
    ];
    expect(run([], { below: [below(comments)] }).lines).toMatchObject([
      {
        state: "waiting",
        reasons: [
          "ada asks for a change to it in pull request 12.",
          "Nobody with write access has approved this version.",
        ],
      },
    ]);
    // It holds back nothing that someone approved here.
    const here = [comment(BO, [approve(CARD)])];
    expect(run(here, { below: [below(comments)] }).state).toBe("passed");
  });
});
