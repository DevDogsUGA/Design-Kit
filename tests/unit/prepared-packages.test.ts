/** When Vite has to prepare the packages of the previews again. */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createItemFiles } from "../../src/review/item-files";
import { createPreparedPackages } from "../../src/review/prepared-packages";
import { REVIEW_CACHE } from "../../src/storybook/review-settings";

let parent: string;
let root: string;
let app: string;

function write(path: string, text: string): void {
  mkdirSync(dirname(join(app, path)), { recursive: true });
  writeFileSync(join(app, path), text);
}
/** As Vite, which writes the path from the folder of the list. */
function prepare(folder: string, ...files: string[]): void {
  const deps = join(app, REVIEW_CACHE, folder);
  const optimized = Object.fromEntries(
    files.map((file) => [file, { src: relative(deps, join(app, file)) }]),
  );
  mkdirSync(deps, { recursive: true });
  writeFileSync(join(deps, "_metadata.json"), JSON.stringify({ optimized }));
}
/** True when a new review tells Vite to prepare the packages again. */
async function start({ isGood = true } = {}): Promise<boolean> {
  const packages = createPreparedPackages(app);
  const files = await createItemFiles({ appDir: app }).takeSnapshot();
  const isForced = packages.mustPrepare(files);
  if (isGood) packages.save();
  return isForced;
}

beforeEach(async () => {
  parent = realpathSync.native(
    mkdtempSync(join(tmpdir(), "design-kit-prepared-")),
  );
  root = join(parent, "repository");
  app = join(root, "apps/web");
  write("../../.gitignore", "node_modules\ndist\n");
  write("../../package.json", "{}");
  write("package.json", "{}");
  write("src/card.tsx", "1");
  write("node_modules/react/index.js", "1");
  write("../../node_modules/loose/index.js", "1");
  write("../../packages/ui/package.json", "{}");
  write("../../packages/ui/index.js", "1");
  write("../../packages/ui/dist/index.js", "1");
  write("../../packages/ui/node_modules/dep/index.js", "1");
  write("../../../outside/index.js", "1");
  for (const [name, folder] of [
    ["ui", join(root, "packages/ui")],
    ["outside", join(parent, "outside")],
  ] as const)
    symlinkSync(folder, join(root, "node_modules", name), "junction");
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  prepare("deps", "node_modules/react/index.js");
  await start();
});
afterEach(() => rmSync(parent, { recursive: true, force: true }));

it("prepares them once for a new cache, and not again without a change", async () => {
  expect(await start()).toBe(false);
  rmSync(join(app, REVIEW_CACHE), { recursive: true });
  expect(await start()).toBe(true);
  expect(await start()).toBe(false);
});

it.each([
  ["an installed package", "node_modules/react/index.js"],
  [
    "a package that no manifest names (P4)",
    "../../node_modules/loose/index.js",
  ],
  [
    "a package of a workspace folder (P2)",
    "../../packages/ui/node_modules/dep/index.js",
  ],
  ["a linked package outside the repository (P1)", "../../../outside/index.js"],
])("prepares them after a change of %s", async (_, path) => {
  write(path, "22");
  expect(await start()).toBe(true);
  expect(await start()).toBe(false);
});

it("leaves the copies alone after an edit of a workspace package that Vite did not prepare (H5)", async () => {
  write("../../packages/ui/index.js", "22");
  write("../../packages/ui/dist/index.js", "22");
  write("src/card.tsx", "22");
  expect(await start()).toBe(false);
});

it.each(["index.js", "dist/index.js"])(
  "prepares them after an edit of %s in a workspace package that Vite prepared (P1)",
  async (file) => {
    prepare("deps", "../../packages/ui/index.js");
    write(`../../packages/ui/${file}`, "22");
    expect(await start()).toBe(true);
    expect(await start()).toBe(false);
  },
);

it("reads the list of an app whose Storybook keeps Vite's own cache folder", async () => {
  rmSync(join(app, REVIEW_CACHE, "deps"), { recursive: true });
  prepare(
    "storybook/11.0.7/a1/sb-vite/deps",
    "../../node_modules/loose/index.js",
  );
  write("../../packages/ui/index.js", "22");
  expect(await start()).toBe(false);
  prepare("storybook/11.0.7/a1/sb-vite/deps", "../../packages/ui/index.js");
  write("../../packages/ui/index.js", "333");
  expect(await start()).toBe(true);
});

it("counts every workspace package except the app when nobody finds the list", async () => {
  rmSync(join(app, REVIEW_CACHE, "deps"), { recursive: true });
  write("src/card.tsx", "22");
  expect(await start()).toBe(false);
  write("../../packages/ui/index.js", "22");
  expect(await start()).toBe(true);
});

it("tries again after a start that did not work", async () => {
  write("node_modules/react/index.js", "22");
  expect(await start({ isGood: false })).toBe(true);
  expect(await start()).toBe(true);
  expect(await start()).toBe(false);
});

it("prepares them when the saved state is damaged", async () => {
  write(`${REVIEW_CACHE}/package-stamps`, "{");
  expect(await start()).toBe(true);
});
