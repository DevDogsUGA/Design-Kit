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
import { hasTailwind } from "../../src/core/tailwind";
import { checkContrast } from "../../src/vitest";

let root: string;

/** A repository with one app in a folder, and nothing that names Tailwind CSS. */
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-tailwind-")));
  write(".git/HEAD", "ref: refs/heads/main\n");
  write("package.json", '{ "devDependencies": { "typescript": "5.9.3" } }');
  write("apps/site/package.json", '{ "dependencies": { "react": "19.3.1" } }');
  write("apps/site/src/app.css", '@import "./tokens.css";\nbody { margin: 0 }');
  write("apps/site/src/tokens.css", ":root { --ink: #111; --paper: #fff; }");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
const answer = (theme: string | null = "src/app.css") =>
  hasTailwind(join(root, "apps/site"), theme);

it("says no when nothing names Tailwind CSS", () => {
  expect(answer()).toBe(false);
  expect(answer(null)).toBe(false);
});

it.each<[name: string, path: string, text: string]>([
  [
    "the app lists it",
    "apps/site/package.json",
    '{ "devDependencies": { "tailwindcss": "4.3.0" } }',
  ],
  [
    "the app lists one of its packages",
    "apps/site/package.json",
    '{ "dependencies": { "@tailwindcss/postcss": "4.3.0" } }',
  ],
  [
    "the root of the repository lists it",
    "package.json",
    '{ "peerDependencies": { "tailwindcss": "4.3.0" } }',
  ],
  [
    "the theme imports it",
    "apps/site/src/app.css",
    '@import "tailwindcss" source(none);',
  ],
  [
    "a file that the theme imports loads a part of it in a layer",
    "apps/site/src/tokens.css",
    '@import "tailwindcss/utilities.css" layer(utilities);',
  ],
  [
    "the theme has a rule of version 3",
    "apps/site/src/app.css",
    "@tailwind base;",
  ],
  ["package.json is not JSON", "apps/site/package.json", "{ dependencies"],
  ["the package.json above is not JSON", "package.json", "<<<<<<< HEAD"],
  ["the theme is not CSS", "apps/site/src/app.css", "a { b"],
])("says yes when %s", (_name, path, text) => {
  write(path, text);
  expect(answer()).toBe(true);
});

it("says yes when a file is missing", () => {
  expect(answer("src/gone.css")).toBe(true);
  rmSync(join(root, "apps/site/package.json"));
  expect(answer()).toBe(true);
});

it("does not read a package.json above the repository", () => {
  rmSync(join(root, ".git"), { recursive: true });
  write("apps/site/.git/HEAD", "ref: refs/heads/main\n");
  write("package.json", '{ "devDependencies": { "tailwindcss": "4.3.0" } }');
  expect(answer()).toBe(false);
});

it("measures the contrast of custom properties without @theme", () => {
  write(
    "apps/site/src/tokens.css",
    ":root { --ink: #111; --paper: #fff; --faint: #ccc; }",
  );
  const report = checkContrast({
    cssFiles: ["src/app.css"],
    rootDir: join(root, "apps/site"),
    pairs: [
      { foreground: "--ink", background: "--paper", use: "text" },
      { foreground: "--faint", background: "--paper", use: "text" },
    ],
  });
  expect(report.rows.map(({ foreground, pass }) => [foreground, pass])).toEqual(
    [
      ["#111111", true],
      ["#cccccc", false],
    ],
  );
});
