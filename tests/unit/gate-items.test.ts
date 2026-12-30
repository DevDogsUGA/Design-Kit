import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_PATHS } from "../../src/core/config";
import type { ReviewHash } from "../../src/gate/hashes";
import { listDecideItems, readGateSettings } from "../../src/gate/items";
import { readRoles } from "../../src/gate/roles";
import { type HostComment, HostError, type Person } from "../../src/host/types";

const known = (hash: string): ReviewHash => ({
  kind: "known",
  hash,
  files: { "a.tsx": hash },
  standIns: [],
});
const unknown = (hash: string, ...reasons: string[]): ReviewHash => ({
  kind: "unknown",
  reasons,
  files: { "a.tsx": hash },
});

describe("listDecideItems", () => {
  it("gives each item its state, and a hash or the reasons", () => {
    const base = {
      same: known("1"),
      edited: known("1"),
      gone: known("1"),
      lost: known("1"),
    };
    const head = {
      same: known("1"),
      edited: known("2"),
      new: known("3"),
      lost: unknown("2", "ghost is not installed"),
    };
    expect(listDecideItems(base, head)).toEqual({
      items: [
        { story: "edited", state: "changed", hash: "2" },
        { story: "gone", state: "removed" },
        {
          story: "lost",
          state: "unknown",
          reasons: ["ghost is not installed"],
        },
        { story: "new", state: "added", hash: "3" },
        { story: "same", state: "unchanged" },
      ],
      notes: [],
    });
  });

  it("makes one note of a reason that unchanged items share", () => {
    const base = { a: known("1"), b: known("1"), c: known("1") };
    const head = {
      a: unknown("1", "tones has another version"),
      b: unknown("1", "tones has another version", "x is a link"),
      c: unknown("1", "tones has another version"),
    };
    const { items, notes } = listDecideItems(base, head);
    expect(items.map(({ state }) => state)).toEqual([
      "unchanged",
      "unchanged",
      "unchanged",
    ]);
    expect(notes).toEqual([
      "tones has another version. The files of a and 2 more did not change, so this needs no review.",
      "x is a link. The files of b did not change, so this needs no review.",
    ]);
  });

  it("says that it does not see behind an unchanged story of another type", () => {
    const story = { ...unknown("1", "Nobody can read it"), isOnlyStory: true };
    const all = { a: story, b: story, c: known("1") };
    expect(listDecideItems(all, all).notes).toEqual([
      "The check cannot read the type of the story a and 1 more. The story did not change, so nothing waits for it, but a change of the files behind it is not noticed.",
    ]);
  });

  it("has no trouble with a story that has the name of a method", () => {
    const head = Object.fromEntries([["constructor", known("1")]]);
    expect(listDecideItems({}, head).items).toEqual([
      { story: "constructor", state: "added", hash: "1" },
    ]);
    expect(listDecideItems(head, {}).items).toEqual([
      { story: "constructor", state: "removed" },
    ]);
  });
});

describe("readGateSettings", () => {
  let app: string;
  beforeEach(() => {
    app = mkdtempSync(join(tmpdir(), "design-kit-settings-"));
  });
  afterEach(() => rmSync(app, { recursive: true, force: true }));

  const write = (review: unknown) =>
    writeFileSync(
      join(app, "design-kit.json"),
      JSON.stringify({
        schemaVersion: 1,
        kitVersion: "0.6.0",
        framework: "vite",
        paths: { ...DEFAULT_PATHS, theme: "src/app.css" },
        ...(review !== undefined && { review }),
      }),
    );

  it("lets authors approve only when the file says true", () => {
    expect(readGateSettings(app)).toEqual({ authorCanApprove: false });
    for (const [review, authorCanApprove] of [
      [undefined, false],
      [{}, false],
      [{ authorCanApprove: false }, false],
      [{ authorCanApprove: true }, true],
      // The file is not valid.
      [{ authorCanApprove: "true" }, false],
      [{ authorCanApprove: true, other: 1 }, false],
    ] as const) {
      write(review);
      expect(readGateSettings(app)).toEqual({ authorCanApprove });
    }
    rmSync(join(app, "design-kit.json"));
    mkdirSync(join(app, "design-kit.json"));
    expect(() => readGateSettings(app)).toThrow();
  });
});

describe("readRoles", () => {
  const person = (id: string): Person => ({ id, name: `p${id}`, isBot: false });
  const comment = (id: string, body: string): HostComment => ({
    id,
    url: null,
    author: person(id),
    body,
    createdAt: "2026-12-27T10:00:00.000Z",
    isEdited: false,
  });
  const RECORD = '```json\n{"designKitReview":1,"items":[]}\n```';

  it("asks only about people with a record, and gives a gone one none", async () => {
    const asked: string[] = [];
    const roles = await readRoles(
      {
        getRole: async ({ id }) => {
          asked.push(id);
          if (id === "2") throw new HostError({ kind: "not-found" }, "Gone.");
          return "write";
        },
      },
      [
        [comment("1", RECORD), comment("2", RECORD), comment("3", "Hello")],
        // The pull request below. Nobody is asked about twice.
        [comment("1", RECORD), comment("4", RECORD)],
      ],
    );
    expect(asked).toEqual(["1", "2", "4"]);
    expect([...roles]).toEqual([
      ["1", "write"],
      ["2", "none"],
      ["4", "write"],
    ]);
  });

  it("rejects every other error", async () => {
    const getRole = () =>
      Promise.reject(new HostError({ kind: "network" }, "No answer."));
    await expect(
      readRoles({ getRole }, [[], [comment("1", RECORD)]]),
    ).rejects.toThrow("No answer.");
  });
});
