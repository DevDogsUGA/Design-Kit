/**
 * Compares the imports that `add`, `update` and `promote` write with what the
 * installed Vite and TypeScript load for them. An alias is right only when all of
 * them find the component through it: TypeScript, and the dev server and a build
 * of both the app and its Storybook.
 */
import { rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { ts } from "ts-morph";
import { afterAll, describe, expect, it } from "vitest";
import { createWorkingImports } from "../../src/cli/add";
import { resolveProjectPaths } from "../../src/core/paths";
import { createSourceReader } from "../../src/review/sources";
import {
  APP_CONFIG,
  filesInBuild,
  filesInReview,
  pathIn,
  removeApps,
  resolveInVite,
  writeApp,
} from "./vite-app";

afterAll(removeApps);

const BUTTON = "src/ui/button.tsx";
const DRAFT = "src/drafts/card.tsx";
const UI = "./src/ui/*.tsx";
const LEGACY = "./src/legacy/*.tsx";

interface Maps {
  imports?: Record<string, unknown>;
  paths?: Record<string, string[]>;
}

const appWith = ({ imports, paths = {} }: Maps) =>
  writeApp({
    // With this field, Vite looks for "#ui" nowhere else.
    "package.json": JSON.stringify({ imports }),
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths } }),
    [BUTTON]: "export const Button = 1;\n",
    "src/legacy/button.tsx": "export const Button = 2;\n",
    [DRAFT]: "export const Card = 1;\n",
  });

function resolveInTypeScript(
  dir: string,
  specifier: string,
  { paths = {} }: Maps,
): string | null {
  const { resolvedModule } = ts.resolveModuleName(
    specifier,
    join(dir, DRAFT),
    {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      paths,
    },
    { ...ts.sys, getCurrentDirectory: () => dir },
  );
  return resolvedModule
    ? pathIn(dir, resolve(resolvedModule.resolvedFileName))
    : null;
}

const CONDITIONS = [
  "production",
  "development",
  "browser",
  "import",
  "module",
  "storybook",
  "stories",
  "test",
] as const;

describe("an alias in a written import", () => {
  /** Each condition alone, with the component on either side of it. */
  const pairs = CONDITIONS.flatMap((condition): Record<string, unknown>[] => [
    { [condition]: LEGACY, default: UI },
    { [condition]: UI, default: LEGACY },
    { [condition]: UI, default: UI },
    { [condition]: UI },
    { [condition]: null, default: UI },
    // The first condition that matches wins, so the other one never does.
    { default: UI, [condition]: LEGACY },
  ]);
  const entries: unknown[] = [
    UI,
    LEGACY,
    ...pairs,
    { development: UI, production: UI },
    { development: UI, production: LEGACY },
    { development: LEGACY, production: UI, default: UI },
    { browser: { production: LEGACY, default: UI }, default: UI },
    { import: { development: UI, default: UI }, default: LEGACY },
    { production: "./src/ui/*", default: UI },
    { production: "./src/ui/*.js", default: UI },
    [{ production: LEGACY }, UI],
  ];
  const cases: [specifier: string, maps: Maps][] = [
    ...entries.map((entry): [string, Maps] => [
      "#ui/button",
      { imports: { "#ui/*": entry } },
    ]),
    [
      "#ui/button",
      {
        imports: {
          "#ui/*": UI,
          "#ui/button": {
            production: "./src/legacy/button.tsx",
            default: "./src/ui/button.tsx",
          },
        },
      },
    ],
    [
      "#ui/button",
      {
        imports: {
          "#ui/*": "#kit/*",
          "#kit/*": { production: LEGACY, default: UI },
        },
      },
    ],
    // TypeScript finds the TSX file for both, and Vite only for one.
    [
      "#ui/button",
      {
        imports: {
          "#ui/*": { development: "./src/ui/*.ts", default: UI },
        },
      },
    ],
    // The same alias in both files.
    ["#ui/button", { imports: { "#ui/*": UI }, paths: { "#ui/*": [UI] } }],
    ["#ui/button", { imports: { "#ui/*": UI }, paths: { "#ui/*": [LEGACY] } }],
    ["#ui/button", { imports: { "#ui/*": LEGACY }, paths: { "#ui/*": [UI] } }],
    [
      "#ui/button",
      { imports: { "#ui/*": "./src/gone/*.tsx" }, paths: { "#ui/*": [UI] } },
    ],
    [
      "#ui/button",
      { imports: { "#ui/*": { development: UI } }, paths: { "#ui/*": [UI] } },
    ],
    [
      "#ui/button",
      {
        imports: { "#ui/*": { production: LEGACY } },
        paths: { "#ui/*": [UI] },
      },
    ],
    // Only in tsconfig.json.
    ["~/ui/button", { paths: { "~/ui/*": ["./src/ui/*.ts"] } }],
    [
      "#ui/button",
      {
        imports: { "#lib/*": "./src/lib/*.ts" },
        paths: { "#ui/*": ["./src/ui/*"] },
      },
    ],
    [
      "~/ui/button",
      {
        imports: { "#lib/*": "./src/lib/*.ts" },
        paths: { "~/*": ["./src/*"] },
      },
    ],
    ["#ui/button", { paths: { "#ui/*": ["./src/ui/*"] } }],
    ["~/ui/button", { paths: { "~/*": ["./src/*"] } }],
    ["~/ui/button", { paths: { "~/ui/*": ["./src/gone/*", "./src/ui/*"] } }],
    ["~/ui/button", { paths: { "~/ui/*": ["./src/legacy/*", "./src/ui/*"] } }],
    [
      "~/ui/button",
      {
        paths: {
          "~/*": ["./src/*"],
          "~/ui/button": [LEGACY.replace("*", "button")],
        },
      },
    ],
  ];

  /** What a command writes in the draft, from both functions that write one. */
  const writtenIn = (dir: string, specifier: string): string[] => {
    const imports = createWorkingImports(resolveProjectPaths(dir, APP_CONFIG), {
      aliases: { ui: specifier.replace("/button", "") },
      resolved: { ui: "src/ui", components: null, hooks: null, utils: null },
    });
    const from = join(dir, "src/drafts");
    return [
      imports.link(specifier, join(dir, BUTTON), from),
      imports.specifier("ui", "button", from),
    ];
  };

  it.each(cases)("leads %s to the component: %j", async (specifier, maps) => {
    const dir = appWith(maps);
    const inApp = await resolveInVite(dir, specifier, DRAFT, "app");
    const inBook = await resolveInVite(dir, specifier, DRAFT, "storybook");
    const inTypes = resolveInTypeScript(dir, specifier, maps);
    const isRight = [
      ...Object.values(inApp),
      ...Object.values(inBook),
      inTypes,
    ].every((file) => file === BUTTON);
    const expected = isRight ? specifier : "../ui/button";
    expect(
      writtenIn(dir, specifier),
      JSON.stringify({ inApp, inBook, inTypes }),
    ).toEqual([expected, expected]);
  });

  // When the target is not there, Rolldown reads the entry again without
  // `production` and finds the component. That ends when someone adds the target.
  it.each(["./src/gone/*.tsx", "@acme/ui/*"])(
    "is a relative import when a build names %s, which is not there",
    async (production) => {
      const maps = { imports: { "#ui/*": { production, default: UI } } };
      const dir = appWith(maps);
      const { inBuild } = await resolveInVite(dir, "#ui/button", DRAFT, "app");
      expect(inBuild).toBe(BUTTON);
      expect(new Set(writtenIn(dir, "#ui/button"))).toEqual(
        new Set(["../ui/button"]),
      );
    },
  );
});

describe("the files of an item with an alias", () => {
  it.each([
    { production: LEGACY, default: UI },
    { development: LEGACY, default: UI },
    { default: UI, production: LEGACY },
    { storybook: LEGACY, default: UI },
  ])("are what Storybook loads in both modes for %j", async (entry) => {
    const item = "src/routes/page.ts";
    const files = {
      "package.json": JSON.stringify({ imports: { "#ui/*": entry } }),
      [BUTTON]: "export const Button = 1;\n",
      "src/legacy/button.tsx": "export const Button = 2;\n",
      [item]: 'import { Button } from "#ui/button";\nexport default Button;\n',
    };
    const dir = writeApp(files);
    const specifier = "#ui/button";
    const { inServer } = await resolveInVite(dir, specifier, item, "storybook");
    const loaded = new Set([
      ...(await filesInBuild(dir, [item]))[item]!,
      ...(inServer ? [inServer] : []),
    ]);
    const counted = (await filesInReview(dir, [item]))[item]!;
    expect(counted.filter((file) => file !== "package.json")).toEqual(
      [...loaded].sort(),
    );
  });

  it("need no build of a package that names its source for the dev server", async () => {
    const item = "src/routes/page.ts";
    const dir = writeApp({
      ".git/HEAD": "ref: refs/heads/main\n",
      "app/package.json": JSON.stringify({ imports: { "#sdk": "@acme/sdk" } }),
      [`app/${item}`]: 'export * from "@acme/sdk";\nexport * from "#sdk";\n',
      "app/node_modules/@acme/sdk/package.json": "{}",
      "sdk/package.json": JSON.stringify({
        name: "@acme/sdk",
        exports: { development: "./src/index.ts", default: "./dist/index.js" },
      }),
      "sdk/src/index.ts": "export const sdk = 1;\n",
    });
    rmSync(join(dir, "app/node_modules/@acme/sdk"), { recursive: true });
    symlinkSync(join(dir, "sdk"), join(dir, "app/node_modules/@acme/sdk"));
    const sources = await createSourceReader({
      appDir: join(dir, "app"),
      config: APP_CONFIG,
    }).read([{ id: "page", kind: "component", file: item }]);
    expect(sources.page?.missing).toBeUndefined();
    expect(Object.keys(sources.page!.files)).toContain("../sdk/src/index.ts");
  });
});
