import { resolve } from "node:path";
import { createNextStorybookAliases } from "@devdogsuga/design-kit/storybook";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "~": resolve(import.meta.dirname, "src"),
      ...createNextStorybookAliases(),
    },
  },
  test: {
    include: ["src/**/*.test.{ts,tsx}", "tests/**/*.test.{ts,tsx}"],
  },
});
