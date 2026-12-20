import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores([
    "dist",
    "coverage",
    "fixtures",
    "templates",
    "tests/**/fixtures",
  ]),
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    languageOptions: {
      globals: { console: "readonly", process: "readonly", URL: "readonly" },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: ["src/prototype/**", "src/storybook/**", "src/theme/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*"],
              message:
                "Storybook loads this code in the browser. Read files in src/vitest or src/cli.",
            },
            {
              group: [
                "**/core/config",
                "**/core/paths",
                "**/core/config.js",
                "**/core/paths.js",
              ],
              allowTypeImports: true,
              message:
                "This module imports node:fs. Import its types only, with `import type`.",
            },
          ],
        },
      ],
    },
  },
]);
