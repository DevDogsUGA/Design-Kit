import { describe, expect, it } from "vitest";
import {
  idAfterMove,
  possibleDraftIds,
  renameInDesignFile,
} from "../../src/review/design-ids";

const OLD = "components-ui-draft-chip";
const NEW = "ui-chip";
const folders = { draft: "src/components/ui-draft", ui: "src/ui" };

/** The text of a file with one design for each name. */
const fileOf = (items: string, decisions = "") => `{
  "schemaVersion": 1,
  // The designs of the first round.
  "designs": [{ "id": "orbit", "name": "Orbit" }, { "id": "field", "name": "Field" }],
  "items": [${items}],
  "decisions": [${decisions}]
}
`;

function rename(text: string): string {
  const result = renameInDesignFile(text, OLD, NEW);
  if (!result.ok) throw new Error(result.error);
  return result.text;
}

describe("renameInDesignFile", () => {
  it("replaces the id in every place, and keeps the layout", () => {
    const text = fileOf(
      `
    {
      "id": "${OLD}", // The draft.
      "name": "${OLD}",
      "versions": { "orbit": "${OLD}", "field": "designs-field-chip" },
    },
    { "id": "card", "name": "Card", "versions": { "field": "${OLD}" } }
  `,
      `
    { "id": "shape", "name": "Shape", "items": ["card", "${OLD}"], "options": { "orbit": "${OLD}" } }
  `,
    );
    expect(rename(text)).toBe(
      text
        .replaceAll(`"${OLD}"`, `"${NEW}"`)
        // A name and an option are texts for the reviewer.
        .replace(`"name": "${NEW}"`, `"name": "${OLD}"`)
        .replace(
          `"options": { "orbit": "${NEW}" }`,
          `"options": { "orbit": "${OLD}" }`,
        ),
    );
  });

  it("changes nothing when no id matches", () => {
    const text = fileOf(
      `{ "id": "${OLD}-2", "name": "${OLD}", "versions": {} }`,
    );
    expect(rename(text)).toBe(text);
  });

  it("lists an item once in a decision", () => {
    const decision = (items: string) =>
      `{ "id": "shape", "name": "Shape", "items": [${items}], "options": { "orbit": "Round" } }`;
    expect(rename(fileOf("", decision(`"${NEW}", "card", "${OLD}"`)))).toBe(
      fileOf("", decision(`"${NEW}", "card"`)),
    );
  });

  it.each([
    [
      "lines",
      `
    {
      "id": "${NEW}",
      "name": "Planned chip",
      "versions": { "orbit": "${NEW}", "field": "designs-field-chip" }
    },
    {
      "id": "${OLD}",
      "name": "Chip",
      "versions": {
        "orbit": "${OLD}"
      }
    }
  `,
      `
    {
      "id": "${NEW}",
      "name": "Chip",
      "versions": {
        "orbit": "${NEW}",
        "field": "designs-field-chip"
      }
    }
  `,
    ],
    [
      "one line",
      `{ "id": "${OLD}", "name": "Chip", "versions": {} }, { "id": "${NEW}", "name": "Planned", "versions": { "field": "a" } }`,
      `{ "id": "${NEW}", "name": "Chip", "versions": { "field": "a" } }`,
    ],
  ])("makes one item of two on %s", (_, before, after) => {
    expect(rename(fileOf(before))).toBe(fileOf(after));
  });

  it("refuses two items with other versions of one design", () => {
    const item = (id: string, version: string) =>
      `{ "id": "${id}", "name": "Chip", "versions": { "orbit": "${version}" } }`;
    expect(
      renameInDesignFile(
        fileOf(`${item(OLD, "a")}, ${item(NEW, "b")}`),
        OLD,
        NEW,
      ),
    ).toEqual({
      ok: false,
      error: expect.stringContaining('Both items have a version for "orbit"'),
    });
  });

  it("refuses a file with errors", () => {
    expect(renameInDesignFile(`{ "items": "${OLD}"`, OLD, NEW).ok).toBe(false);
  });
});

it("knows the likely ids before and after a move", () => {
  const ids = possibleDraftIds("Chip", folders);
  expect(ids).toEqual(["src-components-ui-draft-chip", OLD]);
  expect(ids.map((id) => idAfterMove(id, folders))).toEqual([
    "src-ui-chip",
    NEW,
  ]);
  // A story can set its own id.
  expect(idAfterMove("chip", folders)).toBe("chip");
});
