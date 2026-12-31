import { expect, it } from "vitest";
import { hasUnfollowedImports } from "../../src/review/unfollowed-imports";

const PLAIN = 'const load = () => import("./tooltip.vue");';
const COMPUTED = "const load = (name) => import(`./${name}.vue`);";

it.each([
  ["a script with a plain path", "card.tsx", PLAIN, false],
  ["a script with a computed path", "card.tsx", COMPUTED, true],
  ["a component with a plain path", "card.vue", PLAIN, false],
  ["a component with a computed path", "card.vue", COMPUTED, true],
  ["a plain `require`", "card.svelte", "require('./tooltip');", false],
  [
    "a path that Vite ignores",
    "card.vue",
    "import(/* @vite-ignore */ path);",
    true,
  ],
  ["`require.context`", "card.astro", 'require.context("./parts");', true],
  ["no such code", "card.vue", 'import Tooltip from "./tooltip.vue";', false],
])("%s", (_, file, code, expected) => {
  const text = file.endsWith("x") ? code : `<script>\n${code}\n</script>\n`;
  expect(hasUnfollowedImports(text, file)).toBe(expected);
});
