import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, resolve } from "node:path";
import { plugin as shadcn } from "@shadcn/lint";
import tsParser from "@typescript-eslint/parser";
import type { ESLint, Linter } from "eslint";
import { createConfig } from "eslint-plugin-boundaries/config";
import storybook from "eslint-plugin-storybook";
import { type DesignKitPaths, readDesignKitConfig } from "../core/config";
import { formatDesignKitCommand, readComponentsConfig } from "../core/paths";
import { hasTailwind } from "../core/tailwind";
import {
  DEFAULT_ARBITRARY_VALUES_ALLOW,
  designKitPlugin,
  tailwindConfig,
  withoutTailwind,
} from "../plugins/tailwind/lint";

export { DEFAULT_ARBITRARY_VALUES_ALLOW };

export type { DesignKitPaths };

export interface DesignKitEslintOptions {
  /** Absolute app directory. Pass import.meta.dirname. */
  rootDir: string;
  /** Overrides values from design-kit.json. */
  paths?: Partial<DesignKitPaths>;
  /** Classes that callers may pass to a base component. Default: ["layout"]. */
  restyleAllow?: string[];
  /** Per-component exceptions, passed to shadcn/no-restyle. */
  restyleContracts?: {
    pattern: string;
    allow?: string[];
    deny?: string[];
    message?: string;
  }[];
  /**
   * Arbitrary values that shadcn/no-arbitrary-values accepts, and arbitrary
   * modifiers that design-kit/no-arbitrary-modifiers accepts. A custom list
   * replaces the default, and [] rejects all of them. A modifier needs a class
   * pattern such as "bg-black/[*%]". A category such as "color" has no effect
   * on it. Default: DEFAULT_ARBITRARY_VALUES_ALLOW.
   */
  arbitraryValuesAllow?: string[];
  /** Set false when the project already registers eslint-plugin-storybook. Default: true. */
  storybook?: boolean;
}

const STORY_FILES = "**/*.stories.{ts,tsx,js,jsx}";

function buildSourceFiles(paths: DesignKitPaths): string[] {
  const dirs = new Set([
    "src",
    paths.draft,
    paths.ui,
    paths.components,
    paths.routes,
    paths.hooks,
  ]);
  return [...dirs].map((dir) => `${dir}/**/*.{ts,tsx}`);
}

export function designKit(options: DesignKitEslintOptions): Linter.Config[] {
  const { rootDir } = options;
  if (!isAbsolute(rootDir)) {
    throw new Error(
      `designKit() needs an absolute rootDir, but got ${JSON.stringify(rootDir)}. Pass import.meta.dirname.`,
    );
  }
  const paths = readPaths(options);
  const sourceFiles = buildSourceFiles(paths);

  const isTailwind = hasTailwind(rootDir, paths.theme);

  return [
    parserConfig(rootDir, sourceFiles),
    boundariesConfig(rootDir, paths, sourceFiles),
    tailwindConfig(rootDir, paths, sourceFiles),
    shadcnConfig(options, sourceFiles),
    ...folderOverrides(paths),
    ...(isTailwind ? [] : [withoutTailwind(sourceFiles)]),
    ...(options.storybook === false
      ? []
      : (storybook.configs["flat/recommended"] as Linter.Config[])),
  ];
}

export default designKit;

/** design-kit.json merged with `options.paths`, relative to rootDir. */
function readPaths(options: DesignKitEslintOptions): DesignKitPaths {
  const { rootDir } = options;
  const paths = { ...readDesignKitConfig(rootDir).paths };
  for (const key of Object.keys(paths) as (keyof DesignKitPaths)[]) {
    const value = options.paths?.[key] ?? paths[key];
    // Drops "./" and trailing slashes, which the glob matchers treat literally.
    paths[key] = relative(rootDir, resolve(rootDir, value)).replaceAll(
      "\\",
      "/",
    );
  }
  return paths;
}

function parserConfig(rootDir: string, sourceFiles: string[]): Linter.Config {
  // pnpm does not expose a transitive package by name, so pass its file path.
  const resolver = createRequire(import.meta.url).resolve(
    "eslint-import-resolver-typescript",
  );
  // Without `project`, the resolver reads tsconfig.json from the working
  // directory, and aliases stop resolving when ESLint runs from elsewhere.
  const tsconfig = join(rootDir, "tsconfig.json");

  return {
    name: "design-kit/parser",
    files: sourceFiles,
    languageOptions: {
      parser: tsParser as Linter.Parser,
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    settings: {
      "import/resolver": {
        [resolver]: existsSync(tsconfig) ? { project: tsconfig } : {},
      },
    },
  };
}

/** Import layers. Elements and file categories are matched from rootDir. */
function boundariesConfig(
  rootDir: string,
  paths: DesignKitPaths,
  sourceFiles: string[],
): Linter.Config {
  // With one type per element, the first matching pattern wins.
  const elements = [
    ["ui-draft", paths.draft],
    ["ui", paths.ui],
    ["components", paths.components],
    ["routes", paths.routes],
    ["app", "src"],
  ].map(([type, pattern]) => ({
    type: type!,
    pattern: pattern!,
    partialMatch: false,
  }));

  return createConfig({
    name: "design-kit/boundaries",
    files: sourceFiles,
    settings: {
      "boundaries/root-path": rootDir,
      "boundaries/elements": elements,
      // Element patterns match folders only, so stories are a file category.
      "boundaries/files": [
        {
          category: "draft",
          // `name` is the file name up to its first dot.
          pattern: `${paths.draft}/**/+([^.])*(.*)`,
          capture: ["folder", "name"],
        },
        { category: "story", pattern: STORY_FILES },
      ],
    },
    rules: {
      "boundaries/dependencies": [
        "error",
        {
          default: "allow",
          // The last matching policy wins.
          policies: [
            {
              from: {
                element: {
                  types: ["ui-draft", "ui", "components", "routes", "app"],
                },
              },
              disallow: { to: { file: { categories: "story" } } },
              message:
                "Production files may not import story file {{ to.file.path }}.",
            },
            {
              from: {
                element: { types: ["ui", "components", "routes", "app"] },
              },
              disallow: { to: { element: { types: "ui-draft" } } },
              message: `{{ to.file.path }} is unreviewed. Ask for a review, then run "${formatDesignKitCommand(rootDir, "promote {{ to.file.captured.name }}")}".`,
            },
            {
              from: { element: { types: ["ui-draft", "ui"] } },
              disallow: {
                to: { element: { types: ["components", "routes"] } },
              },
              message:
                "Base components may not import {{ to.file.path }}. Move the shared code into the component folder or a lib folder.",
            },
            {
              from: { element: { types: "components" } },
              disallow: { to: { element: { types: "routes" } } },
              message:
                "Components may not import {{ to.file.path }}. Pass what you need from the route as props.",
            },
            {
              from: { file: { categories: "story" } },
              allow: {
                to: {
                  element: {
                    types: ["ui-draft", "ui", "components", "routes", "app"],
                  },
                },
              },
            },
            {
              from: { file: { categories: "story" } },
              allow: { to: { file: { categories: "story" } } },
            },
          ],
        },
      ],
    },
  }) as Linter.Config;
}

/** The rules for routes, components, and the rest of src. */
function shadcnConfig(
  options: DesignKitEslintOptions,
  sourceFiles: string[],
): Linter.Config {
  const {
    rootDir,
    restyleAllow = ["layout"],
    restyleContracts,
    arbitraryValuesAllow = [...DEFAULT_ARBITRARY_VALUES_ALLOW],
  } = options;
  // @shadcn/lint stops reading the ui alias from components.json when the
  // folder is missing, so pass the alias as a setting too.
  const components = readComponentsConfig(rootDir);

  return {
    name: "design-kit/shadcn",
    files: sourceFiles,
    plugins: {
      shadcn: shadcn as unknown as ESLint.Plugin,
      "design-kit": designKitPlugin,
    },
    ...(components.ok
      ? { settings: { shadcn: { ui: components.config.aliases.ui } } }
      : {}),
    rules: {
      "shadcn/no-restyle": [
        "error",
        {
          allow: restyleAllow,
          ...(restyleContracts ? { contracts: restyleContracts } : {}),
        },
      ],
      "shadcn/no-raw-colors": "error",
      "shadcn/no-arbitrary-values":
        arbitraryValuesAllow.length > 0
          ? ["error", { allow: arbitraryValuesAllow }]
          : "error",
      "design-kit/no-arbitrary-modifiers": [
        "error",
        { allow: arbitraryValuesAllow },
      ],
      "shadcn/no-unknown-classes": "error",
      "shadcn/no-inline-styles": "warn",
      "shadcn/require-static-classes": "warn",
    },
  };
}

function folderOverrides(paths: DesignKitPaths): Linter.Config[] {
  const baseComponentRules: Linter.RulesRecord = {
    "shadcn/no-restyle": "off",
    "shadcn/no-arbitrary-values": "off",
    "design-kit/no-arbitrary-modifiers": "off",
    "shadcn/no-inline-styles": "off",
    "shadcn/require-static-classes": "off",
  };
  return [
    {
      name: "design-kit/ui",
      files: [`${paths.ui}/**/*.{ts,tsx}`],
      rules: baseComponentRules,
    },
    {
      // Stock shadcn files must install as drafts.
      name: "design-kit/ui-draft",
      files: [`${paths.draft}/**/*.{ts,tsx}`],
      rules: {
        ...baseComponentRules,
        "shadcn/no-raw-colors": "warn",
        "shadcn/no-unknown-classes": "warn",
      },
    },
    {
      name: "design-kit/stories",
      files: [STORY_FILES],
      rules: { "shadcn/no-restyle": "off" },
    },
  ];
}
