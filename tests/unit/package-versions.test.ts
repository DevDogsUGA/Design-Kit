import { describe, expect, it } from "vitest";
import { linesAbout } from "../../src/review/package-versions";

const isSame = (file: string, name: string, before: string, after: string) =>
  linesAbout(name, before, file) === linesAbout(name, after, file);

describe("linesAbout", () => {
  const yaml = (before: string, after: string, name = "@acme/tones") =>
    isSame("pnpm-workspace.yaml", name, before, after);

  it("leaves out other packages, comments and lists", () => {
    const before = `packages:
  - apps/*
catalog:
  # The colors
  "@acme/tones": ^1.0.0
  other: ^1.0.0
`;
    const after = `packages:
  - apps/*
  - tools/*
catalog:
  "@acme/tones": ^1.0.0 # The colors
  "@acme/tones-extra": ^3.0.0
  other: ^2.0.0
`;
    expect(yaml(before, after)).toBe(true);
    expect(yaml(before, after, "other")).toBe(false);
  });

  it.each([
    [
      "a new version",
      'catalog:\n  "@acme/tones": 1\n',
      'catalog:\n  "@acme/tones": 2\n',
    ],
    [
      "another catalog",
      'catalogs:\n  old:\n    "@acme/tones": 1\n  new:\n    a: 1\n',
      'catalogs:\n  old:\n    a: 1\n  new:\n    "@acme/tones": 1\n',
    ],
    [
      "an override below another package",
      "overrides:\n",
      'overrides:\n  "other>@acme/tones": 2\n',
    ],
    [
      "an override of one version",
      "overrides:\n",
      'overrides:\n  "@acme/tones@1": 2\n',
    ],
    ["an anchor", "a: &a 1\n", "a: &a 2\n"],
    [
      "a map on one line",
      "overrides: {}\n",
      'overrides: { "@acme/tones": 2 }\n',
    ],
    ["a value on the next line", "x:\n  a:\n", "x:\n  b:\n"],
    ["a key that no pattern reads", "? a\n: 1\n", "? a\n: 2\n"],
  ])("notices %s", (_, before, after) => {
    expect(yaml(before, after)).toBe(false);
  });

  it("reads only the parts of package.json that set versions", () => {
    const json = (before: unknown, after: unknown) =>
      isSame(
        "package.json",
        "tones",
        JSON.stringify(before),
        JSON.stringify(after),
      );
    expect(json({ scripts: { a: "1" } }, { scripts: { a: "2" } })).toBe(true);
    expect(json({}, { overrides: { other: "2" } })).toBe(false);
    expect(
      json({ overrides: { other: "1" } }, { overrides: { other: "2" } }),
    ).toBe(true);
    for (const key of ["overrides", "resolutions", "catalog"])
      expect(json({ [key]: { tones: "1" } }, { [key]: { tones: "2" } })).toBe(
        false,
      );
    expect(
      json(
        { pnpm: { overrides: { tones: "1" } } },
        { pnpm: { overrides: { tones: "2" } } },
      ),
    ).toBe(false);
    expect(
      json(
        { workspaces: { catalog: { tones: "1" } } },
        { workspaces: { catalog: { tones: "2" } } },
      ),
    ).toBe(false);
  });
});
