import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { projectFolders } from "./paths";
import { toPosixPath } from "./stories";
import { hasTailwind } from "./tailwind";
import { findVitestConfig, readStoryTestCss, readViteCss } from "./story-tests";
import { findExtendedViteConfig } from "./storybook-framework";

export interface StoryCssProblem {
  /** The file to change, relative to the app. */
  file: string;
  message: string;
}

/**
 * Compares the CSS that Storybook loads with the CSS that the story tests load.
 * Storybook takes its plugins and CSS options from the Vite config of the app.
 * The story tests have a Vite config of their own. This runs no config, and it
 * reports nothing about a part that only running one would show.
 */
export function compareStoryCss(
  appDir: string,
  theme: string,
): StoryCssProblem[] {
  const vitest = findVitestConfig(projectFolders(appDir));
  if (vitest === null || hasOwnViteFinal(appDir)) return [];
  // Then both read the same Vite config.
  if (
    findExtendedViteConfig(appDir) !== null &&
    /\bcreateStorybookTestProject\b/.test(readFileSync(vitest, "utf8"))
  )
    return [];
  const tests = readStoryTestCss(vitest, findTailwindPlugin(appDir));
  if (tests === null) return [];

  const vite = findFile(appDir, /^vite\.config\.[cm]?[jt]s$/);
  const storybook = vite
    ? readViteCss(join(appDir, vite))
    : { tailwind: false, options: [] };
  const test = toPosixPath(relative(appDir, vitest));
  const problems: StoryCssProblem[] = [];

  const differs =
    tests.tailwind !== null &&
    storybook.tailwind !== null &&
    tests.tailwind !== storybook.tailwind;
  // An inline PostCSS config can load Tailwind CSS too.
  const hasInlinePostcss = [storybook, tests].some(
    ({ options }) => options === null || options.includes("postcss"),
  );
  if (
    differs &&
    !hasInlinePostcss &&
    !mayUsePostcss(appDir) &&
    hasTailwind(appDir, theme)
  ) {
    problems.push(
      storybook.tailwind
        ? {
            file: test,
            message: `Storybook and its config ${vite} load Tailwind CSS, but the story tests in ${test} do not. Add tailwindcss() from @tailwindcss/vite to the plugins of the story tests. Otherwise the tests check stories without their styles.`,
          }
        : {
            file: vite ?? test,
            message: `The story tests in ${test} load Tailwind CSS, but ${vite ? `Storybook takes its plugins from ${vite}, and ${vite} does not` : "the app has no Vite config, and Storybook takes its plugins from there"}. Add tailwindcss() from @tailwindcss/vite to the plugins in ${vite ?? "vite.config.ts"}. Otherwise stories have no styles in Storybook.`,
          },
    );
  }

  const missing = (storybook.options ?? []).filter(
    (key) => tests.options !== null && !tests.options.includes(key),
  );
  if (missing.length > 0) {
    problems.push({
      file: test,
      message: `Storybook reads ${missing.map((key) => `css.${key}`).join(", ")} from ${vite}, but the story tests in ${test} do not. Give the story tests the same options, such as { ...createStorybookTestProject({ ... }), css: { ... } }.`,
    });
  }
  return problems;
}

function findFile(folder: string, name: RegExp): string | null {
  return readdirSync(folder).find((file) => name.test(file)) ?? null;
}

/**
 * As `createStorybookTestProject`, which loads the plugin when it finds one.
 * Null when it finds none, because the packages may not be installed yet. A
 * Vite config that loads the plugin needs the same package, so the answer
 * false would never show a real difference.
 */
function findTailwindPlugin(appDir: string): true | null {
  try {
    createRequire(join(appDir, "package.json")).resolve("@tailwindcss/vite");
    return true;
  } catch {
    return null;
  }
}

/** Only the `viteFinal` of Design-Kit is known to keep the CSS as it is. */
function hasOwnViteFinal(appDir: string): boolean {
  const folder = join(appDir, ".storybook");
  if (!existsSync(folder)) return true;
  const main = findFile(folder, /^main\.[cm]?[jt]sx?$/);
  if (main === null) return true;
  const text = readFileSync(join(folder, main), "utf8");
  return /viteConfigPath|viteFinal(?!\s*:\s*createStorybookViteConfig\()/.test(
    text,
  );
}

/**
 * Storybook and the story tests read the same PostCSS config. Reports whether
 * the app has one that loads Tailwind CSS, or one that this cannot read.
 */
function mayUsePostcss(appDir: string): boolean {
  return projectFolders(appDir).some((folder) => {
    const file = findFile(folder, /^(postcss\.config\.|\.postcssrc)/);
    if (file !== null) {
      const text = readFileSync(join(folder, file), "utf8");
      return /tailwind|\bimport\b|\brequire\b|\bfrom\b/.test(text);
    }
    const manifest = join(folder, "package.json");
    if (!existsSync(manifest)) return false;
    try {
      const value: unknown = JSON.parse(readFileSync(manifest, "utf8"));
      return typeof value === "object" && value !== null && "postcss" in value;
    } catch {
      return true;
    }
  });
}
