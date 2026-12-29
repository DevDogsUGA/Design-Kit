import { expect, it } from "vitest";
import { findPackageSources } from "../../src/review/package-sources";

const SOURCES = {
  "@acme/sdk": {
    "dist/*.js": "src/*",
    "dist/brand/*.js": ["src/brand/*.tsx", "artwork"],
    "dist/brand/index.js": "src/brand/main.ts",
    "palette.css": "scripts/codegen.ts",
  },
};

it.each<[string, string, string[] | null]>([
  ["@acme/sdk", "dist/env/index.js", ["src/env/index"]],
  ["@acme/sdk", "dist/brand/logo.js", ["src/brand/logo.tsx", "artwork"]],
  ["@acme/sdk", "dist/brand/index.js", ["src/brand/main.ts"]],
  ["@acme/sdk", "dist/$&.js", ["src/$&"]],
  ["@acme/sdk", "palette.css", ["scripts/codegen.ts"]],
  ["@acme/sdk", "dist/index.css", null],
  ["@acme/sdk", "dist/*.js", ["src/*"]],
  ["@acme/other", "palette.css", null],
  ["toString", "palette.css", null],
])("finds the source of %s %s", (name, path, expected) => {
  expect(findPackageSources(SOURCES, name, path)).toEqual(expected);
});

it("takes the longer one of two entries with the same start", () => {
  const sources = { a: { "dist/*": "all/*", "dist/*.js": "src/*" } };
  expect(findPackageSources(sources, "a", "dist/b.js")).toEqual(["src/b"]);
  expect(findPackageSources(sources, "a", "dist/b.css")).toEqual(["all/b.css"]);
});
