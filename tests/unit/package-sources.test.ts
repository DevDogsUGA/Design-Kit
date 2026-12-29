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

const pathsOf = (...args: Parameters<typeof findPackageSources>) =>
  findPackageSources(...args)?.map(({ path }) => path) ?? null;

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
  expect(pathsOf(SOURCES, name, path)).toEqual(expected);
});

it.each([
  ["dist/*.js", "src/*", "dist/a.parts.js", true],
  ["dist/*", "src/*", "dist/theme.css", false],
  ["dist/*", "src/*", "dist/theme", true],
  ["dist/a.js", "src/a.ts", "dist/a.js", false],
  ["dist/a.js", "src/a", "dist/a.js", true],
  ["dist/*.js", "src/*.ts", "dist/a.js", false],
])(
  "with %s from %s, says if %s lacks its extension",
  (key, value, path, is) => {
    const found = findPackageSources({ a: { [key]: value } }, "a", path);
    expect(found?.[0]?.lacksExtension).toBe(is);
  },
);

it("takes the longer one of two entries with the same start", () => {
  const sources = { a: { "dist/*": "all/*", "dist/*.js": "src/*" } };
  expect(pathsOf(sources, "a", "dist/b.js")).toEqual(["src/b"]);
  expect(pathsOf(sources, "a", "dist/b.css")).toEqual(["all/b.css"]);
});
