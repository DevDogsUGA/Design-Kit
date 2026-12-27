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
    files: [
      "src/gate/decide.ts",
      "src/gate/gate-file.ts",
      "src/gate/record.ts",
      "src/host/**",
      "src/prototype/**",
      "src/storybook/**",
      "src/theme/**",
      "src/review/page/**",
      "src/review/ui/**",
      "src/review/design-check.ts",
      "src/bundle/bundle-file.ts",
      "src/bundle/images-file.ts",
    ],
    // It reads files and starts Git.
    ignores: ["src/host/local.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*"],
              message:
                "This code runs in the browser. Read files in src/vitest or src/cli.",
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
