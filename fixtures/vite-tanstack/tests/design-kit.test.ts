import { createRequire } from "node:module";
import designKit from "@devdogsuga/design-kit/eslint";
import schema from "@devdogsuga/design-kit/schema.json";
import type { CreateStorybookMainOptions } from "@devdogsuga/design-kit/storybook";
import { assertContrast } from "@devdogsuga/design-kit/vitest";
import { expect, it } from "vitest";

const { resolve } = createRequire(import.meta.url);

it("loads the packed entries", () => {
  expect(designKit).toBeTypeOf("function");
  expect(assertContrast).toBeTypeOf("function");
  expect(schema.required).toContain("kitVersion");
});

// Running this entry needs the Storybook packages, which `init` installs.
it("resolves the /storybook entry and its types", () => {
  const options: CreateStorybookMainOptions = { hasDarkMode: false };
  expect(options.hasDarkMode).toBe(false);
  expect(resolve("@devdogsuga/design-kit/storybook")).toMatch(/storybook\.js$/);
});

it("has no root entry", () => {
  expect(() => resolve("@devdogsuga/design-kit")).toThrow(
    expect.objectContaining({ code: "ERR_PACKAGE_PATH_NOT_EXPORTED" }),
  );
});
