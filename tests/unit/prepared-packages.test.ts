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
import { optimizeDeps, resolveConfig } from "vite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  // The copy that the list names only passes on another one, without a map.
  writeFileSync(
    join(deps, "react.js"),
    'import { t as require_react } from "./react-a1.js";\nexport default require_react();\n',
  );
  writeFileSync(join(deps, "react-a1.js"), "export const t = 1;\n");
  writeMap(folder, "react-a1.js", ...files);
}
function writeMap(folder: string, copy: string, ...files: string[]): void {
  const deps = join(app, REVIEW_CACHE, folder);
  const sources = files.map((file) => relative(deps, join(app, file)));
  writeFileSync(join(deps, `${copy}.map`), JSON.stringify({ sources }));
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

it("counts every workspace package when a map names a file of one (F2)", async () => {
  write("../../packages/tokens/package.json", "{}");
  write("../../packages/tokens/index.js", "1");
  await start();
  writeMap("deps", "react-a1.js", "../../packages/ui/index.js");
  write("../../packages/tokens/index.js", "22");
  expect(await start()).toBe(true);
  write("src/card.tsx", "22");
  expect(await start()).toBe(false);
});

it.each([
  [
    "is not there",
    () => rmSync(join(app, REVIEW_CACHE, "deps/react-a1.js.map")),
  ],
  [
    "is damaged",
    () =>
      write(`${REVIEW_CACHE}/deps/react-a1.js.map`, '{ "sources": [null] }'),
  ],
])("counts every workspace package when a map %s (F2)", async (_, damage) => {
  damage();
  expect(await start()).toBe(false);
  write("../../packages/ui/index.js", "22");
  expect(await start()).toBe(true);
});

describe("with the copies of the real Vite (F2)", () => {
  /** Vite prepares these packages as it does when Storybook starts. */
  async function prepareReally(...include: string[]): Promise<void> {
    const config = await resolveConfig(
      {
        ...{ root: app, configFile: false, logLevel: "silent" },
        cacheDir: join(app, REVIEW_CACHE),
        optimizeDeps: { include, noDiscovery: true },
      },
      "serve",
    );
    await optimizeDeps(config, true);
  }
  function linked(name: string, code: string, isModule = false): void {
    const folder = `../../packages/${name}`;
    installed(folder, name, code, isModule);
    symlinkSync(
      join(app, folder),
      join(root, "node_modules", name),
      "junction",
    );
  }
  function installed(
    folder: string,
    name: string,
    code: string,
    isModule = false,
    dependencies = {},
  ): void {
    write(
      `${folder}/package.json`,
      JSON.stringify({
        ...{ name, main: "index.js", dependencies },
        ...(isModule && { type: "module" }),
      }),
    );
    write(`${folder}/index.js`, code);
  }

  beforeEach(() => {
    linked("tokens", 'export const gap = "OLD";\n', true);
    linked("unused", "exports.unused = 1;\n");
  });

  it("prepares them after an edit of a workspace package inside another one", async () => {
    linked("kit", 'exports.kit = require("tokens").gap;\n');
    await prepareReally("kit");
    await start();
    write("../../packages/tokens/index.js", 'export const gap = "NEW";\n');
    expect(await start()).toBe(true);
    expect(await start()).toBe(false);
  });

  it.each([
    ["requires it", 'exports.common = require("tokens").gap;\n', false],
    [
      "has only a value of it, which no map names",
      'import { gap } from "tokens";\nexport const common = `gap ${gap}`;\n',
      true,
    ],
  ])(
    "prepares them after an edit of a linked package when an installed one %s",
    async (_, code, isModule) => {
      installed("../../node_modules/common", "common", code, isModule, {
        tokens: "*",
      });
      await prepareReally("common");
      await start();
      write("../../packages/tokens/index.js", 'export const gap = "NEW";\n');
      expect(await start()).toBe(true);
      expect(await start()).toBe(false);
    },
  );

  it("prepares nothing after an edit of a workspace package that no copy has", async () => {
    installed("../../node_modules/alone", "alone", "exports.alone = 1;\n");
    await prepareReally("alone");
    await start();
    write("../../packages/tokens/index.js", 'export const gap = "NEW";\n');
    write("../../packages/unused/index.js", "exports.unused = 2;\n");
    expect(await start()).toBe(false);
  });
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
