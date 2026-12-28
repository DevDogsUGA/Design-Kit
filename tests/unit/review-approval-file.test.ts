import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "prettier";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  approvalPath,
  followChanges,
  formatApproval,
  isReviewed,
  parseApproval,
  readApprovalFiles,
  updateApproval,
} from "../../src/review/approval-file";
import type { ApprovalFile, Choice } from "../../src/review/contract";
import { mergeDevices } from "../../src/review/project";

const approval: ApprovalFile = {
  schemaVersion: 1,
  item: "ui-button",
  name: "Button",
  proposedBy: "Ada",
  approvedAt: "2026-12-25T10:00:00.000Z",
  decisions: [
    {
      id: "shape",
      name: "Shape",
      items: ["ui-button"],
      options: { round: "A pill", square: "A box" },
      designs: { round: "Round", square: "Square" },
      choice: {
        keep: ["round", "square"],
        as: "test",
        split: { round: 50, square: 50 },
      },
    },
  ],
  variations: ["default/desktop/light", "outline/phone/dark"],
  devices: mergeDevices(),
  isThemed: true,
  waived: [{ story: "default", rule: "color-contrast" }],
  storyFile: "src/ui/button.stories.tsx",
  files: { "src/ui/button.tsx": "a".repeat(64) },
};

describe("approvalPath", () => {
  it.each(["ui-button", "foundations--docs", "größe-1", "日本"])(
    "accepts %s",
    (id) => expect(approvalPath(id)).toBe(`design-approvals/${id}.json`),
  );
  it.each([
    "",
    ".",
    "..",
    "../a",
    "a/b",
    "a\\b",
    "C:a",
    "a.json",
    "a\0",
    "a b",
  ])("refuses %j", (id) => expect(approvalPath(id)).toBeNull());
});

describe("parseApproval", () => {
  it("reads back what formatApproval writes, in Prettier's format", async () => {
    const text = formatApproval(approval);
    expect(parseApproval(text, "ui-button")).toEqual({ ok: true, approval });
    expect(await check(text, { filepath: "a.json" })).toBe(true);
  });

  it("keeps the id of the draft and when it moved", () => {
    const moved = {
      ...{ ...approval, movedFrom: "draft-button" },
      movedAt: "2026-12-24T10:00:00.000Z",
    };
    expect(parseApproval(formatApproval(moved), "ui-button")).toEqual({
      ...{ ok: true, approval: moved },
    });
  });
  it("accepts a file without storyFile and isThemed, and drops unknown keys", () => {
    const { storyFile: _, isThemed: __, ...rest } = approval;
    expect(
      parseApproval(JSON.stringify({ ...rest, extra: 1 }), "ui-button"),
    ).toEqual({ ok: true, approval: rest });
  });

  it("keeps the mark of a promotion without a review", () => {
    const promoted: ApprovalFile = {
      ...approval,
      ...{ reviewed: false, decisions: [], variations: [], waived: [] },
    };
    const text = formatApproval(promoted);
    expect(parseApproval(text, "ui-button")).toEqual({
      ok: true,
      approval: promoted,
    });
    expect(isReviewed(promoted)).toBe(false);
    // A file from 0.5.0 does not have the field.
    expect(isReviewed(approval)).toBe(true);
    expect(formatApproval(approval)).not.toContain("reviewed");
  });

  it("reads a decision without the names of its designs, and keeps its notes", () => {
    const [{ designs: _, ...older }] = approval.decisions as [
      ApprovalFile["decisions"][number],
    ];
    const noted = {
      ...older,
      note: "Ask Ben",
      choice: { ...older.choice, note: "Until May" },
    };
    expect(
      parseApproval(
        JSON.stringify({ ...approval, decisions: [noted] }),
        "ui-button",
      ),
    ).toEqual({
      ok: true,
      approval: { ...approval, decisions: [{ ...noted, designs: {} }] },
    });
  });

  it.each<[string, unknown]>([
    ["schemaVersion", 2],
    ["item", "ui-card"],
    ["name", ""],
    ["proposedBy", null],
    ["approvedAt", "yesterday"],
    ["reviewed", true],
    ["reviewed", null],
    ["decisions", [{ id: "a", name: "A" }]],
    ["decisions", [{ id: "a", name: "A", choice: { keep: [], as: "x" } }]],
    ["variations", ["default/watch/light"]],
    ["variations", {}],
    ["devices", undefined],
    ["devices", { ...mergeDevices(), phone: undefined }],
    ["devices", { ...mergeDevices(), phone: { width: 375, height: 0 } }],
    ["devices", { ...mergeDevices(), phone: { width: "375", height: 812 } }],
    ["isThemed", "yes"],
    ["waived", [{ story: "a" }]],
    ["waived", [{ story: "a", rule: " " }]],
    ["movedFrom", "../chip"],
    ["movedAt", "yesterday"],
    ["storyFile", "/etc/passwd"],
    ["storyFile", "a\u0000.stories.tsx"],
    ["files", { "../secret": "a".repeat(64) }],
    ["files", { "a.ts": "abc" }],
    ["files", { "a\u0000b": "a".repeat(64) }],
    ["files", undefined],
  ])("refuses the %s %j", (key, value) => {
    const result = parseApproval(
      JSON.stringify({ ...approval, [key]: value }),
      "ui-button",
    );
    expect(result).toEqual({
      ok: false,
      reason: expect.stringMatching(new RegExp(`^${key} must be `)),
    });
  });
  it.each<[string, Choice]>([
    ["no design", { keep: [], as: "test", split: {} }],
    ["no way to ship", { keep: ["a", "b"], as: null, split: {} }],
    ["the same design twice", { keep: ["a", "a"], as: "prop", split: {} }],
    [
      "a way to ship one design",
      { keep: ["a"], as: "test", split: { a: 100 } },
    ],
    ["no shares", { keep: ["a", "b"], as: "test", split: {} }],
    [
      "shares below 100",
      { keep: ["a", "b"], as: "test", split: { a: 50, b: 40 } },
    ],
    [
      "a share for another design",
      { keep: ["a", "b"], as: "test", split: { a: 50, c: 50 } },
    ],
  ])("refuses a choice with %s", (_, choice) => {
    const decisions = [{ ...approval.decisions[0], choice }];
    expect(
      parseApproval(JSON.stringify({ ...approval, decisions }), "ui-button"),
    ).toMatchObject({ ok: false });
  });
});

describe("a path that leads out of the app", () => {
  const SDK = "../../packages/sdk/palette.css";
  const HASH = "a".repeat(64);
  const parse = (path: string, place: string | null) =>
    parseApproval(
      JSON.stringify({ ...approval, files: { [path]: HASH } }),
      approval.item,
      place,
    );

  it("may lead to another package of the repository", () => {
    const parsed = parse(SDK, "apps/web");
    expect(parsed.ok && parsed.approval.files).toEqual({ [SDK]: HASH });
  });

  it.each([
    [SDK, null],
    [SDK, "web"],
    [SDK, ""],
    ["../../../etc/passwd", "apps/web"],
    ["../../.git/config", "apps/web"],
    ["../web/src/app.css", "apps/web"],
    ["../other/../../../secret", "apps/web"],
  ])("may not be %s for an app in %s", (path, place) => {
    expect(parse(path, place)).toEqual({
      ok: false,
      reason: expect.stringContaining("files must be"),
    });
  });

  it("stays when a promotion changes files", () => {
    const change = { from: SDK, to: "src/b.css", before: HASH, after: "b" };
    expect(followChanges({ [SDK]: HASH }, [change])).toEqual({ [SDK]: HASH });
    expect(
      followChanges({ "src/a.css": HASH }, [
        { ...change, from: "src/a.css", to: SDK },
      ]),
    ).toEqual({ "src/a.css": HASH });
  });

  it("can be written only when it can be read again", () => {
    const outside = { ...approval, files: { [SDK]: HASH } };
    expect(formatApproval(outside, "apps/web")).toContain(SDK);
    expect(() => formatApproval(outside)).toThrow("files must be");
    const before = formatApproval(outside, "apps/web");
    expect(updateApproval(before, outside, "apps/web")).toBe(before);
  });
});

describe("formatApproval", () => {
  it("throws instead of writing a file that nobody can read", () => {
    expect(() =>
      formatApproval({
        ...approval,
        waived: [{ story: "default", rule: " " }],
      }),
    ).toThrow("Design-Kit cannot write the approval of Button. waived must be");
  });
});

describe("readApprovalFiles", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "design-kit-approvals-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("finds nothing without a folder", async () => {
    expect(await readApprovalFiles(dir)).toEqual({
      approvals: {},
      contents: new Map(),
      damaged: [],
    });
  });

  it("keeps the good files beside a damaged one", async () => {
    mkdirSync(join(dir, "design-approvals/old.json"), { recursive: true });
    const write = (name: string, text: string) =>
      writeFileSync(join(dir, "design-approvals", name), text);
    write("ui-button.json", formatApproval(approval));
    write("ui-card.json", "<<<<<<< HEAD\n{}");
    write("README.md", "notes");
    const { approvals, damaged } = await readApprovalFiles(dir);
    expect(approvals).toEqual({ "ui-button": approval });
    expect(damaged.map(({ file }) => file)).toEqual([
      "design-approvals/old.json",
      "design-approvals/ui-card.json",
    ]);
    expect(damaged[1]?.message).toContain("It is not valid JSON.");
  });
});
