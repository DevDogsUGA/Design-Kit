import { describe, expect, it } from "vitest";
import { parseAction } from "../../src/review/actions";
import type { StudioAction } from "../../src/review/contract";

const actions: StudioAction[] = [
  { type: "decide", decision: "banner", version: "v", choice: null },
  {
    type: "decide",
    decision: "banner",
    version: "v",
    choice: { keep: ["a", "b"], as: "test", split: { a: 50, b: 50 } },
  },
  {
    type: "send-feedback",
    comments: [{ comment: "c", version: "v" }],
    changes: [{ decision: "banner", version: "v" }],
  },
  { type: "confirm-change", decision: "banner", version: "v", isDone: false },
  {
    type: "mark-variations",
    item: "button",
    source: "s",
    variations: ["default/phone/dark"],
    isApproved: true,
  },
  {
    type: "report-checks",
    item: "button",
    source: "s",
    results: [
      {
        variation: "default/tablet/light",
        issues: [{ rule: "region", text: "x", target: "h1" }],
      },
    ],
  },
  {
    type: "waive",
    item: "button",
    source: "s",
    story: "default",
    rule: "region",
    isWaived: true,
  },
  { type: "approve", item: "button", source: "s", plan: "p" },
  {
    ...{ type: "withdraw", item: "button", plan: "p" },
    approvedAt: "2026-01-10T10:00:00.000Z",
  },
];

describe("parseAction", () => {
  it.each(actions)("reads $type", (action) => {
    expect(parseAction(action)).toEqual({ ok: true, action });
    // Nothing that the contract does not name gets through.
    expect(parseAction({ ...action, extra: 1 })).toEqual({ ok: true, action });
  });
  it.each(
    actions.flatMap((action) =>
      Object.keys(action).map((key): [string, string, object] => [
        action.type,
        key,
        { ...action, [key]: undefined },
      ]),
    ),
  )("refuses %s without %s", (_, key, action) => {
    const result = parseAction(action);
    expect(result.ok ? "" : result.error).toContain(
      key === "type" ? "unknown type" : `"${key}" must be`,
    );
  });
  it.each<[string, unknown]>([
    ["a list", []],
    ["a text", "approve"],
    [
      "an action of agents",
      { type: "mark-addressed", decision: "x", text: "" },
    ],
    ["an inherited name", { type: "constructor" }],
    ["an empty id", { type: "approve", item: "", source: "s" }],
    ["a long id", { type: "approve", item: "x".repeat(301), source: "s" }],
    ["a blank rule", { ...actions[6], rule: " " }],
    ["a blank source", { ...actions[7], source: "\t" }],
    [
      "an unknown device",
      { ...actions[4], variations: ["default/watch/dark"] },
    ],
    [
      "a variation with too many parts",
      { ...actions[4], variations: ["a/b/phone/dark"] },
    ],
    [
      "a share that is no number",
      {
        type: "decide",
        version: "v",
        decision: "x",
        choice: { keep: ["a"], as: null, split: { a: "1" } },
      },
    ],
    [
      "an unknown way to ship",
      {
        type: "decide",
        version: "v",
        decision: "x",
        choice: { keep: ["a"], as: "flag", split: {} },
      },
    ],
    [
      "an issue without a text",
      {
        type: "report-checks",
        item: "x",
        source: "s",
        results: [{ variation: "a/phone/dark", issues: [{ rule: "r" }] }],
      },
    ],
    [
      "too many decisions",
      {
        type: "send-feedback",
        comments: [],
        changes: Array(1001).fill({ decision: "x", version: "v" }),
      },
    ],
  ])("refuses %s", (_, action) => {
    expect(parseAction(action).ok).toBe(false);
  });
  it("shortens the text of an issue", () => {
    const result = parseAction({
      type: "report-checks",
      item: "x",
      source: "s",
      results: [
        {
          variation: "a/phone/dark",
          issues: [{ rule: "r", text: "x".repeat(5000) }],
        },
      ],
    });
    if (!result.ok || result.action.type !== "report-checks")
      throw new Error("Refused");
    expect(result.action.results[0]?.issues[0]?.text).toHaveLength(2000);
  });
});
