import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv } from "ajv";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import schema from "../../design-review.schema.json";
import {
  createDesignFileReader,
  validateDesignFile,
} from "../../src/review/design-file";

const design = { id: "orbit", name: "Orbit" };
const item = {
  id: "ui-card",
  name: "Card",
  versions: { orbit: "designs-orbit-card" },
};
const decision = {
  id: "banner",
  name: "Banner",
  items: ["ui-card"],
  options: { orbit: "Red banner" },
};
const file = (change: object = {}) => ({
  schemaVersion: 1,
  designs: [design],
  items: [item],
  decisions: [decision],
  ...change,
});

const valid: [name: string, value: unknown][] = [
  ["every required key", file()],
  ["empty lists", file({ designs: [], items: [], decisions: [] })],
  [
    "every key",
    file({
      $schema:
        "./node_modules/@devdogsuga/design-kit/design-review.schema.json",
      designs: [{ ...design, description: "Red ink." }],
      decisions: [{ ...decision, description: "" }],
    }),
  ],
  ["an item without a design", file({ items: [{ ...item, versions: {} }] })],
  [
    "an id that names nothing",
    file({ decisions: [{ ...decision, items: ["x"] }] }),
  ],
];
const invalid: [name: string, value: unknown, error: string][] = [
  ["an array", [], "JSON object"],
  ["a missing key", { schemaVersion: 1 }, "designs is missing"],
  ["an unknown key", file({ themes: [] }), "themes is not a known key"],
  ["a newer version", file({ schemaVersion: 2 }), "schemaVersion must be 1"],
  ["a schema that is no text", file({ $schema: 1 }), "$schema must be"],
  ["designs that are no list", file({ designs: {} }), "designs must be an"],
  ["a design that is no object", file({ designs: ["orbit"] }), "designs[0]"],
  [
    "a design id with a space",
    file({ designs: [{ ...design, id: "Orbit 2" }] }),
    "designs[0].id must have only",
  ],
  [
    "a design without a name",
    file({ designs: [{ id: "orbit" }] }),
    "designs[0].name is missing",
  ],
  [
    "an empty name",
    file({ items: [{ ...item, name: "" }] }),
    "items[0].name must be a text",
  ],
  [
    "a version that is no id",
    file({ items: [{ ...item, versions: { orbit: 4 } }] }),
    'items[0].versions["orbit"] must be a Storybook component id',
  ],
  [
    "versions that are a list",
    file({ items: [{ ...item, versions: ["orbit"] }] }),
    "items[0].versions must be an object",
  ],
  [
    "a decision without items",
    file({ decisions: [{ ...decision, items: [] }] }),
    "decisions[0].items must be an array with at least one",
  ],
  [
    "a decision with an item that is no text",
    file({ decisions: [{ ...decision, items: ["ui-card", 4] }] }),
    "decisions[0].items must be",
  ],
  [
    "a decision that lists an item twice",
    file({ decisions: [{ ...decision, items: ["a", "a"] }] }),
    "must not list an item twice",
  ],
  [
    "a decision without options",
    file({ decisions: [{ ...decision, options: {} }] }),
    "decisions[0].options must have at least one design",
  ],
  [
    "a description that is no text",
    file({ decisions: [{ ...decision, description: 4 }] }),
    "decisions[0].description must be a text",
  ],
];

describe("validateDesignFile", () => {
  // The schema gives editors the same rules.
  const matchesSchema = new Ajv({ strict: false }).compile(schema);
  it.each(valid)("accepts %s", (_, value) => {
    expect(validateDesignFile(value)).toEqual({ ok: true, file: value });
    expect(matchesSchema(value)).toBe(true);
  });
  it.each(invalid)("rejects %s", (_, value, error) => {
    const result = validateDesignFile(value);
    expect(result.ok ? "" : result.errors.join("\n")).toContain(error);
    expect(matchesSchema(value)).toBe(false);
  });
  it("rejects an id that appears twice", () => {
    const result = validateDesignFile(file({ designs: [design, design] }));
    expect(result).toEqual({
      ok: false,
      errors: [expect.stringContaining('designs[1].id is "orbit"')],
    });
  });
});

describe("createDesignFileReader", () => {
  let app: string;
  const write = (text: string) =>
    writeFileSync(join(app, "design-review.json"), text);
  beforeEach(() => {
    app = mkdtempSync(join(tmpdir(), "design-kit-designs-"));
  });
  afterEach(() => rmSync(app, { recursive: true, force: true }));

  it("gives empty lists without a file", async () => {
    expect(await createDesignFileReader(app)()).toMatchObject({
      file: { designs: [], items: [], decisions: [] },
      problem: null,
    });
  });
  it("reads a change, and keeps the last valid content during an error", async () => {
    const read = createDesignFileReader(app);
    write(JSON.stringify(file({ designs: [] })));
    expect((await read()).file.designs).toEqual([]);
    write(`// A comment is fine.\r\n${JSON.stringify(file())}`);
    expect(await read()).toMatchObject({
      file: { designs: [design] },
      problem: null,
    });
    write('{\n  "designs": [\n');
    const broken = await read();
    expect(broken.file.designs).toEqual([design]);
    expect(broken.problem).toContain("not valid JSON");
    expect(broken.problem).toContain("on line 3");
    write(JSON.stringify(file({ schemaVersion: 2 })));
    expect((await read()).problem).toContain("schemaVersion must be 1");
    write(JSON.stringify(file({ decisions: [] })));
    expect(await read()).toMatchObject({
      file: { decisions: [] },
      problem: null,
    });
  });
});
