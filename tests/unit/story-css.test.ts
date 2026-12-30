import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { compareStoryCss } from "../../src/core/story-css";

let app: string;
beforeEach(() => {
  app = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-story-css-")));
  write("package.json", '{ "devDependencies": { "tailwindcss": "4.3.0" } }\n');
  write(".storybook/main.ts", MAIN);
  write("vite.config.ts", vite("plugins: [react(), tailwindcss()]"));
  write("vitest.config.ts", vitest(PROJECT));
  installTailwind();
});
afterEach(() => rmSync(app, { recursive: true, force: true }));

function write(path: string, text: string): void {
  mkdirSync(dirname(join(app, path)), { recursive: true });
  writeFileSync(join(app, path), text);
}

function installTailwind(): void {
  const folder = "node_modules/@tailwindcss/vite";
  write(`${folder}/package.json`, '{ "name": "@tailwindcss/vite" }');
  write(`${folder}/index.js`, "");
}

const MAIN =
  'import { createStorybookMain } from "@devdogsuga/design-kit/storybook";\nexport default createStorybookMain({ hasDarkMode: true });\n';
const PROJECT = "createStorybookTestProject({ rootDir: import.meta.dirname })";
const IMPORTS = `import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, mergeConfig } from "vite";
`;
const vite = (body: string) =>
  `${IMPORTS}export default defineConfig({ ${body} });\n`;
const vitest = (project: string, rest = "") =>
  `import tailwindcss from "@tailwindcss/vite";
import { createStorybookTestProject } from "@devdogsuga/design-kit/vitest";
import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";
import { defineConfig } from "vitest/config";
export default defineConfig({ ${rest} test: { projects: [{ extends: true, test: { name: "unit" } }, ${project}] } });
`;
const problems = () => compareStoryCss(app, "src/app.css");

const SCSS = "css: { preprocessorOptions: { scss: {} }, devSourcemap: true }";

it("accepts an app where both load Tailwind CSS", () => {
  expect(problems()).toEqual([]);
});

it.each([
  ["no plugin", vite("plugins: [react()]")],
  ["no plugins", vite("")],
  ["a function", `${IMPORTS}export default defineConfig(() => ({}));\n`],
  [
    "a merged config",
    `${IMPORTS}export default mergeConfig(defineConfig({ plugins: [react()] }), { base: "/" });\n`,
  ],
  [
    "a list that replaces the one",
    `${IMPORTS}const base = { plugins: [tailwindcss()] };\nexport default defineConfig({ ...base, plugins: [react()] });\n`,
  ],
])("names a Vite config that has %s for Tailwind CSS", (_name, text) => {
  write("vite.config.ts", text);
  expect(problems()).toEqual([
    {
      file: "vite.config.ts",
      message: expect.stringMatching(
        /vitest\.config\.ts load Tailwind CSS.*vite\.config\.ts does not/s,
      ),
    },
  ]);
});

it("says so for an app without a Vite config", () => {
  rmSync(join(app, "vite.config.ts"));
  expect(problems()).toMatchObject([
    { file: "vitest.config.ts", message: expect.stringContaining("no Vite") },
  ]);
});

it("names story tests that do not load the plugin of the Vite config", () => {
  const project = `{ extends: false, plugins: [storybookTest()], test: { name: "storybook" } }`;
  write("vitest.config.ts", vitest(project));
  expect(problems()).toEqual([
    {
      file: "vitest.config.ts",
      message: expect.stringMatching(
        /vite\.config\.ts load.*vitest\.config\.ts do not/s,
      ),
    },
  ]);
  write(
    "vitest.config.ts",
    vitest(project.replace("[storybook", "[tailwindcss(), storybook")),
  );
  expect(problems()).toEqual([]);
});

const standalone = (plugins: string, rest = "") =>
  `import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";
import { createStorybookTestProject } from "@devdogsuga/design-kit/vitest";
${vite(`plugins: [${plugins}], ${rest}`)}`;

it.each([
  ["no test settings", ""],
  ["test settings", 'test: { name: "storybook" }'],
])(
  "reads a config that runs the story tests itself, with %s",
  (_name, rest) => {
    write("vite.config.ts", vite(`plugins: [tailwindcss()], ${SCSS}`));
    write("vitest.config.ts", standalone("storybookTest()", rest));
    expect(problems()).toMatchObject([
      {
        file: "vitest.config.ts",
        message: expect.stringContaining("Tailwind"),
      },
      {
        file: "vitest.config.ts",
        message: expect.stringContaining("css.preprocessorOptions"),
      },
    ]);
    write(
      "vitest.config.ts",
      standalone("tailwindcss(), storybookTest()", `${SCSS}, ${rest}`),
    );
    expect(problems()).toEqual([]);
  },
);

it.each([
  ["projects", 'test: { projects: ["packages/*"] }'],
  ["test settings that may have projects", "test: { ...shared }"],
  ["test settings of a function", "test: load()"],
])("says nothing when such a config has %s", (_name, rest) => {
  write("vitest.config.ts", standalone("storybookTest()", rest));
  expect(problems()).toEqual([]);
});

it("accepts one config for the app and its story tests", () => {
  rmSync(join(app, "vitest.config.ts"));
  write("vite.config.ts", standalone("storybookTest()"));
  expect(problems()).toEqual([]);
  write("vite.config.ts", standalone("react()", `...${PROJECT}`));
  expect(problems()).toEqual([]);
});

it("names the CSS options that the story tests do not read", () => {
  write("vite.config.ts", vite(`plugins: [tailwindcss()], ${SCSS}`));
  const found = problems();
  expect(found).toEqual([
    {
      file: "vitest.config.ts",
      message: expect.stringMatching(
        /css\.preprocessorOptions.*vite\.config\.ts.*vitest\.config\.ts/s,
      ),
    },
  ]);
  expect(found[0]?.message).not.toContain("devSourcemap");
});

it.each([
  ["passes them too", vitest(`{ ...${PROJECT}, ${SCSS} }`)],
  [
    "extends a config that has them",
    vitest(
      '{ extends: true, plugins: [storybookTest()], test: { name: "storybook" } }',
      `plugins: [tailwindcss()], ${SCSS},`,
    ),
  ],
])("accepts CSS options when the story test project %s", (_name, text) => {
  write("vite.config.ts", vite(`plugins: [tailwindcss()], ${SCSS}`));
  write("vitest.config.ts", text);
  expect(problems()).toEqual([]);
});

it("accepts Tailwind CSS in PostCSS, which both read", () => {
  write("vite.config.ts", vite("plugins: [react()]"));
  write(
    "postcss.config.js",
    'export default { plugins: { "@tailwindcss/postcss": {} } };\n',
  );
  expect(problems()).toEqual([]);
});

it("does not compare Tailwind CSS with an inline PostCSS config", () => {
  write("vite.config.ts", vite("css: { postcss: { plugins: [] } }"));
  expect(problems()).toMatchObject([
    { message: expect.stringContaining("css.postcss") },
  ]);
});

it.each<[string, string, string]>([
  [
    "a plugin list of a local function that it cannot follow",
    "vite.config.ts",
    `${IMPORTS}import { load } from "./missing";\nexport default defineConfig({ plugins: [load()], ...load() });\n`,
  ],
  [
    "a condition around the plugin",
    "vite.config.ts",
    vite("plugins: [process.env.A ? tailwindcss() : react()]"),
  ],
  [
    "a plugin after &&",
    "vite.config.ts",
    vite("plugins: [process.env.A && tailwindcss()]"),
  ],
  [
    "a plugin of a package that could load it",
    "vite.config.ts",
    `import { preset } from "@acme/vite";\n${vite("plugins: [react(), preset()]")}`,
  ],
  [
    "a wrapper of another package",
    "vite.config.ts",
    'import { getViteConfig } from "astro/config";\nexport default getViteConfig({});\n',
  ],
  [
    "two returned configs that differ",
    "vite.config.ts",
    `${IMPORTS}export default defineConfig(({ command }) => { if (command === "serve") return { plugins: [tailwindcss()] }; return {}; });\n`,
  ],
  [
    "a viteFinal of the app",
    ".storybook/main.ts",
    "export default { viteFinal: (config) => config };\n",
  ],
  [
    "a PostCSS config that imports another",
    "postcss.config.js",
    'export { default } from "@acme/postcss";\n',
  ],
])("says nothing about %s", (_name, file, text) => {
  write("vite.config.ts", vite("plugins: [react()]"));
  write(file, text);
  expect(problems()).toEqual([]);
});

it("says nothing about Tailwind CSS before the packages are installed", () => {
  rmSync(join(app, "node_modules"), { recursive: true });
  expect(problems()).toEqual([]);
  write("vite.config.ts", vite("plugins: [react()]"));
  expect(problems()).toEqual([]);
});

it("says nothing without story tests", () => {
  write("vite.config.ts", vite("plugins: [react()]"));
  write("vitest.config.ts", vite("test: {}"));
  expect(problems()).toEqual([]);
  rmSync(join(app, "vitest.config.ts"));
  expect(problems()).toEqual([]);
});

it("compares nothing when the story tests of another framework read the Vite config", () => {
  write("vite.config.ts", vite(`plugins: [vue()], ${SCSS}`));
  expect(problems()).not.toEqual([]);
  write(
    ".storybook/main.ts",
    'import { createStorybookMain } from "@devdogsuga/design-kit/storybook/base";\nexport default createStorybookMain({ framework: "@storybook/vue3-vite" });\n',
  );
  expect(problems()).toEqual([]);
});
