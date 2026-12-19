import { createRequire } from "node:module";
import designKit from "@devdogsuga/design-kit/eslint";
import { assertContrast } from "@devdogsuga/design-kit/vitest";
import { expect, it } from "vitest";

it("loads the packed entries", () => {
  expect(designKit).toBeTypeOf("function");
  expect(assertContrast).toBeTypeOf("function");
});

it("has no root entry", () => {
  expect(() =>
    createRequire(import.meta.url).resolve("@devdogsuga/design-kit"),
  ).toThrow(expect.objectContaining({ code: "ERR_PACKAGE_PATH_NOT_EXPORTED" }));
});
