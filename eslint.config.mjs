import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

/** Files of the gate that a browser can also load. */
const GATE_FILES_FOR_BROWSERS = [
  "src/gate/decide.ts",
  "src/gate/gate-file.ts",
  "src/gate/record.ts",
];

const BROWSER_PATTERNS = [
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
];

const PLUGIN_PATTERN = {
  group: ["**/plugins", "**/plugins/**"],
  message:
    "The gate loads no plugin, and it loads src/core. A plugin imports src/core, and not the other way around.",
};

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
    files: ["src/core/**", "src/gate/**"],
    ignores: GATE_FILES_FOR_BROWSERS,
    rules: {
      "no-restricted-imports": ["error", { patterns: [PLUGIN_PATTERN] }],
    },
  },
  {
    files: GATE_FILES_FOR_BROWSERS,
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [...BROWSER_PATTERNS, PLUGIN_PATTERN] },
      ],
    },
  },
  {
    files: [
      // What a preview page loads of the plugins.
      "src/plugins/preview.ts",
      "src/plugins/*/preview.ts",
      "src/host/**",
      "src/prototype/**",
      "src/storybook/**",
      "src/theme/**",
      "src/review/ui/**",
      "src/review/design-check.ts",
      "src/bundle/bundle-file.ts",
      "src/bundle/images-file.ts",
    ],
    // It reads files and starts Git.
    ignores: ["src/host/local.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: BROWSER_PATTERNS }],
    },
  },
]);
