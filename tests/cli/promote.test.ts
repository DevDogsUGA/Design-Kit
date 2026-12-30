import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type * as JsoncParser from "jsonc-parser";
import { parse as parseJsonc } from "jsonc-parser";
import { check } from "prettier";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addExclude,
  type PromoteDeps,
  type PromoteOptions,
  removeExcludes,
  runPromote,
} from "../../src/cli/promote";
import { runAdd } from "../../src/cli/add";
import type { CommandResult } from "../../src/core/cli-types";
import { DEFAULT_PATHS, readDesignKitConfig } from "../../src/core/config";
import { renderFallbackStory } from "../../src/core/stories";
import {
  type CommandOutput,
  type RunCommand,
  sha256,
} from "../../src/core/transaction";
import { parseApproval } from "../../src/review/approval-file";
import { mergeDevices } from "../../src/review/project";
import { checkStoryCoverage } from "../../src/vitest/story-coverage";
import { readMetaTags } from "../../src/vitest/story-meta";

const fault = vi.hoisted(() => ({
  /** When set, every edit of a JSON file returns this text. */
  editedJson: null as string | null,
  /** Runs after each asynchronous read of a file. */
  afterRead: null as ((path: string) => void) | null,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    readFile: async (path: string, options?: BufferEncoding) => {
      const content = await actual.readFile(path, options);
      fault.afterRead?.(path);
      return content;
    },
  };
});
vi.mock("jsonc-parser", async (importOriginal) => {
  const actual = await importOriginal<typeof JsoncParser>();
  return {
    ...actual,
    applyEdits: (...args: Parameters<typeof actual.applyEdits>) =>
      fault.editedJson ?? actual.applyEdits(...args),
  };
});

const DRAFT = DEFAULT_PATHS.draft;
const UI = DEFAULT_PATHS.ui;
const OK: CommandOutput = { status: 0, signal: null, stdout: "", stderr: "" };

const REGISTERED_MAIN =
  'export default { addons: ["@storybook/addon-vitest"] };\n';

const REGISTERED_PROJECT =
  'import { createStorybookTestProject } from "@devdogsuga/design-kit/vitest";\nexport default { test: { projects: [createStorybookTestProject({ rootDir: "." })] } };\n';

let dir: string;
/** What `git config user.name` prints. */
let gitName: CommandOutput;

beforeEach(() => {
  gitName = { ...OK, stdout: "Ada\n" };
  dir = mkdtempSync(join(tmpdir(), "design-kit-promote-"));
  write("package.json", {
    name: "app",
    packageManager: "pnpm@12.21.0",
  });
  write(".storybook/main.ts", REGISTERED_MAIN);
  write("vitest.config.ts", REGISTERED_PROJECT);
  configure();
});
afterEach(() => {
  fault.editedJson = null;
  fault.afterRead = null;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function configure(
  ui = UI,
  alias = "~/components/ui",
  aliases: Record<string, string[]> = {},
): void {
  write("tsconfig.json", {
    compilerOptions: { paths: { "~/*": ["./src/*"], ...aliases } },
  });
  write("components.json", {
    style: "radix-nova",
    tailwind: { css: "src/app.css" },
    aliases: { components: "~/components", ui: alias, hooks: "~/hooks" },
  });
  write("design-kit.json", {
    schemaVersion: 1,
    kitVersion: "0.1.0",
    framework: "vite",
    paths: { ...DEFAULT_PATHS, ui, theme: "src/app.css" },
  });
}

function write(path: string, content: unknown): void {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    typeof content === "string"
      ? content
      : `${JSON.stringify(content, null, 2)}\n`,
  );
}

const read = (path: string) => readFileSync(join(dir, path), "utf8");
const exists = (path: string) => existsSync(join(dir, path));

function readTree(): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true }).map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [path, entry.isDirectory() ? "" : readFileSync(path, "utf8")];
    }),
  );
}

const story = (name: string, tags = '"autodocs", "proposed"', rest = "") =>
  `import preview from "#.storybook/preview";\nimport { X } from "./${name}";\n\nconst meta = preview.meta({\n  component: X,\n  tags: [${tags}], // status\n});\nexport default meta;\nexport const Default = meta.story();\n${rest}`;

function draft(name: string, code = "export const X = () => null;\n"): void {
  write(`${DRAFT}/${name}.tsx`, code);
  write(`${DRAFT}/${name}.stories.tsx`, story(name));
}

function promote(
  components: string | readonly string[],
  options: Partial<PromoteOptions> = {},
  deps: PromoteDeps = {},
): Promise<CommandResult> {
  return runPromote(
    {
      cwd: dir,
      components: [components].flat(),
      yes: true,
      json: true,
      dryRun: false,
      withDeps: false,
      skipChecks: false,
      ...options,
    },
    {
      log: () => {},
      ...deps,
      // The tests look at the checks, so Git answers here.
      runCommand: (command, args, given) =>
        command === "git"
          ? gitName
          : (deps.runCommand?.(command, args, given) ?? OK),
    },
  );
}

const ids = (result: CommandResult) => result.diagnostics.map(({ id }) => id);

/** Runs a command that must refuse, and checks that no file changed. */
async function expectRefusal(
  action: () => Promise<CommandResult>,
  exitCode: number,
  expectedIds: string[],
): Promise<CommandResult> {
  const before = readTree();
  const result = await action();
  expect(result).toMatchObject({
    command: "promote",
    ok: false,
    exitCode,
    moved: [],
    updated: [],
    created: [],
  });
  expect(ids(result)).toEqual(expectedIds);
  expect(readTree()).toEqual(before);
  return result;
}

describe("a component of another type than .tsx", () => {
  const PLAIN_STORY = (file: string) =>
    `import X from "./${file}";\nexport default { component: X, tags: ["proposed"] };\nexport const Default = {};\n`;
  const files: Record<string, (path: string) => string> = {
    vue: (path) =>
      `<script setup lang="ts">\nimport { size } from "${path}";\n</script>\n<template><p>{{ size }}</p></template>\n`,
    svelte: (path) =>
      `<script>\nimport { size } from "${path}";\n</script>\n<p>{size}</p>\n`,
    astro: (path) =>
      `---\nimport { size } from "${path}";\n---\n<p>{size}</p>\n`,
    jsx: (path) =>
      `import { size } from "${path}";\nexport default () => size;\n`,
  };

  it.each(Object.keys(files))(
    "moves a .%s file and rewrites its imports",
    async (type) => {
      write("src/components/ui-draft/parts/deep.ts", "");
      write("src/lib/size.ts", "export const size = 1;\n");
      write(`${DRAFT}/card.${type}`, files[type]!("./../../lib/size"));
      write(`${DRAFT}/card.stories.js`, PLAIN_STORY(`card.${type}`));
      write(
        `src/routes/page.${type}`,
        files[type]!(`../components/ui-draft/card.${type}`),
      );
      write(`${UI}/index.ts`, "");
      const result = await promote("card");
      expect(result).toMatchObject({ ok: true, exitCode: 0 });
      expect(read(`${UI}/card.${type}`)).toBe(files[type]!("./../../lib/size"));
      expect(exists(`${DRAFT}/card.${type}`)).toBe(false);
      expect(read(`${UI}/card.stories.js`)).toContain('"agreed"');
      expect(read(`src/routes/page.${type}`)).toBe(
        files[type]!(`../components/ui/card.${type}`),
      );
      const isScript = type === "jsx";
      expect(read(`${UI}/index.ts`)).toBe(
        isScript ? 'export * from "./card";\n' : "",
      );
      expect(result.nextSteps.join("\n").includes("no export")).toBe(!isScript);
    },
  );

  it("rewrites an import that another folder makes wrong", async () => {
    configure("src/ui", "~/ui");
    write("src/lib/size.ts", "export const size = 1;\n");
    write(`${DRAFT}/card.vue`, files.vue!("../../lib/size"));
    write(`${DRAFT}/card.stories.ts`, PLAIN_STORY("card.vue"));
    expect((await promote("card")).ok).toBe(true);
    expect(read("src/ui/card.vue")).toBe(files.vue!("../lib/size"));
  });

  it("leaves a separate dotted component and its story in the draft folder", async () => {
    write(`${DRAFT}/card.vue`, "<template><p /></template>\n");
    write(`${DRAFT}/card.stories.ts`, PLAIN_STORY("card.vue"));
    write(`${DRAFT}/card.compact.vue`, "<template><i /></template>\n");
    write(`${DRAFT}/card.compact.stories.ts`, PLAIN_STORY("card.compact.vue"));
    for (const name of ["card.module.css", "card.test.ts"])
      write(`${DRAFT}/${name}`, "");
    expect((await promote("card")).ok).toBe(true);
    expect(read(`${DRAFT}/card.compact.stories.ts`)).toBe(
      PLAIN_STORY("card.compact.vue"),
    );
    expect(exists(`${DRAFT}/card.compact.vue`)).toBe(true);
    expect(exists(`${UI}/card.compact.vue`)).toBe(false);
    expect(exists(`${UI}/card.compact.stories.ts`)).toBe(false);
    expect(read(`${UI}/card.stories.ts`)).toContain('"agreed"');
    for (const name of ["card.module.css", "card.test.ts"])
      expect(exists(`${UI}/${name}`)).toBe(true);
  });

  it.each(["vue", "svelte"])(
    "uses Sass resolution inside a .%s component",
    async (type) => {
      configure("src/ui", "~/ui");
      write("src/lib/size.ts", "export const size = 1;\n");
      const style =
        '<style lang="scss">@use "./card.tokens" as tokens; p { color: tokens.$ink }</style>\n';
      write(`${DRAFT}/card.${type}`, files[type]!("../../lib/size") + style);
      write(`${DRAFT}/card.stories.ts`, PLAIN_STORY(`card.${type}`));
      write(`${DRAFT}/card.tokens.scss`, "$ink: red;\n");

      expect((await promote("card")).ok).toBe(true);
      expect(read(`src/ui/card.${type}`)).toBe(
        files[type]!("../lib/size") + style,
      );
      expect(read("src/ui/card.tokens.scss")).toBe("$ink: red;\n");
    },
  );

  it("stops when a .vue file imports another draft", async () => {
    write(`${DRAFT}/card.vue`, files.vue!("./badge.vue"));
    write(`${DRAFT}/card.stories.ts`, PLAIN_STORY("card.vue"));
    write(`${DRAFT}/badge.vue`, "<template><i /></template>\n");
    await expectRefusal(() => promote("card"), 1, ["promote.draft-dependency"]);
  });

  it("checks the tags of a second story that it moves", async () => {
    draft("card");
    const extra = `${DRAFT}/card.compact.stories.tsx`;
    write(
      extra,
      read(`${DRAFT}/card.stories.tsx`) +
        '\nexport const Open = { tags: ["open"] };',
    );
    const result = await promote("card");
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "promote.open-question", file: extra }),
      ]),
    );
    expect(exists(extra)).toBe(true);
  });

  it("names a JSX helper that belongs to a separate component", async () => {
    draft("card", 'import "./card.parts";');
    write(`${DRAFT}/card.parts.tsx`, "export const Parts = () => null;");
    const result = await promote("card");
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "promote.draft-dependency",
          fix: expect.stringMatching(
            /a component of its own.*Rename it to card\.parts\.ts /,
          ),
        }),
      ]),
    );
  });

  it("names a sheet that belongs to another draft", async () => {
    write(
      `${DRAFT}/card.vue`,
      '<template><p /></template>\n<style lang="scss">\n@use "./card.compact" as c;\n</style>\n',
    );
    write(`${DRAFT}/card.stories.ts`, PLAIN_STORY("card.vue"));
    write(`${DRAFT}/card.compact.vue`, "<template><p /></template>\n");
    write(`${DRAFT}/card.compact.stories.ts`, PLAIN_STORY("card.compact.vue"));
    write(`${DRAFT}/card.compact.scss`, "$ink: red;");
    const { diagnostics } = await expectRefusal(() => promote("card"), 1, [
      "promote.draft-dependency",
    ]);
    expect(diagnostics[0]?.message).toContain("card.compact.scss");
  });

  it("leaves a sheet used by two drafts and reports its import", async () => {
    draft("card");
    draft("second");
    write(`${DRAFT}/card.module.scss`, '@use "./shared";');
    write(`${DRAFT}/second.module.scss`, '@use "./shared";');
    write(`${DRAFT}/_shared.scss`, "$ink: red;");
    await expectRefusal(() => promote("card"), 1, ["promote.draft-dependency"]);
  });

  it.each([
    ["scss", '@use "./shared";', "_shared.scss"],
    ["pcss", '@import "./shared.pcss";', "shared.pcss"],
  ])(
    "moves an imported .%s sheet if no other draft uses it",
    async (type, text, sheet) => {
      draft("card");
      write(`${DRAFT}/card.module.${type}`, text);
      write(`${DRAFT}/${sheet}`, "p {}");
      expect((await promote("card")).ok).toBe(true);
      expect(read(`${UI}/card.module.${type}`)).toBe(text);
      expect(read(`${UI}/${sheet}`)).toBe("p {}");
      expect(exists(`${DRAFT}/${sheet}`)).toBe(false);
    },
  );

  it("moves an unknown type as it is, and says so", async () => {
    const text = 'import "../ui-draft/theme.dart";\r\nclass Card {}\n';
    write(`${DRAFT}/card.dart`, text);
    write(`${DRAFT}/card.stories.js`, PLAIN_STORY("card.dart"));
    const result = await promote("card");
    expect(result.ok).toBe(true);
    expect(read(`${UI}/card.dart`)).toBe(text);
    expect(result.nextSteps.join("\n")).toContain(
      `did not check their imports`,
    );
  });

  it("refuses two files of the same rank", async () => {
    write(`${DRAFT}/card.vue`, "");
    write(`${DRAFT}/card.tsx`, "");
    write(`${DRAFT}/card.stories.ts`, PLAIN_STORY("card.vue"));
    const result = await expectRefusal(() => promote("card"), 1, [
      "promote.several-components",
    ]);
    expect(result.diagnostics[0]!.message).toContain("card.tsx and card.vue");
  });

  it("refuses a draft when ui has the name with another type", async () => {
    write(`${DRAFT}/card.vue`, "");
    write(`${DRAFT}/card.stories.ts`, PLAIN_STORY("card.vue"));
    write(`${UI}/card.tsx`, "");
    await expectRefusal(() => promote("card"), 4, ["promote.target-exists"]);
  });

  it("refuses a case-only collision across extensions", async () => {
    write(`${UI}/Card.vue`, "");
    write(`${DRAFT}/card.tsx`, "export default () => null;");
    write(`${DRAFT}/card.stories.ts`, PLAIN_STORY("card"));
    const config: unknown = JSON.parse(read("design-kit.json"));
    if (typeof config !== "object" || config === null)
      throw new Error("Expected a config object");
    write("design-kit.json", {
      ...config,
      storyCoverage: { exclude: [`${UI}/Card.vue`] },
    });
    const result = await expectRefusal(() => promote("card"), 4, [
      "promote.target-exists",
    ]);
    expect(result.diagnostics[0]!.message).toContain("Card.vue");
  });

  it("takes an excluded .vue file off the list", async () => {
    write(`${UI}/card.vue`, "");
    write(`${UI}/card.stories.ts`, PLAIN_STORY("card.vue"));
    const config = JSON.parse(read("design-kit.json")) as object;
    write("design-kit.json", {
      ...config,
      storyCoverage: { exclude: [`${UI}/card.vue`] },
    });
    expect((await promote("card")).ok).toBe(true);
    expect(read("design-kit.json")).not.toContain("card.vue");
    expect(read(`${UI}/card.stories.ts`)).toContain('"agreed"');
  });
});

describe("preconditions", () => {
  it("exits 2 for a bad name or a bad config", async () => {
    await expectRefusal(() => promote(["../button", "a.b"]), 2, [
      "promote.invalid-name",
      "promote.invalid-name",
    ]);
    write("components.json", "{}");
    await expectRefusal(() => promote("button"), 2, ["components.invalid"]);
    write("design-kit.json", "{}");
    await expectRefusal(() => promote("button"), 2, ["config.invalid"]);
  });

  it("works without components.json, and writes relative imports", async () => {
    rmSync(join(dir, "components.json"));
    draft("button");
    write(
      "src/routes/home.tsx",
      'import { X } from "../components/ui-draft/button";\nimport { X as Y } from "~/components/ui-draft/button";\n',
    );
    expect(await promote("button")).toMatchObject({ ok: true, exitCode: 0 });
    expect(exists(`${UI}/button.tsx`)).toBe(true);
    expect(read("src/routes/home.tsx")).toBe(
      'import { X } from "../components/ui/button";\nimport { X as Y } from "../components/ui/button";\n',
    );
  });

  it("skips a component that is already approved", async () => {
    write(`${UI}/button.tsx`, "");
    const before = readTree();
    expect(await promote("button")).toMatchObject({
      ok: true,
      exitCode: 0,
      moved: [],
      skipped: [{ path: `${UI}/button.tsx`, reason: "already-approved" }],
    });
    expect(readTree()).toEqual(before);
  });

  it("exits 4 when a target file exists", async () => {
    draft("button");
    write(`${UI}/button.tsx`, "");
    await expectRefusal(() => promote("button"), 4, ["promote.target-exists"]);
    rmSync(join(dir, UI, "button.tsx"));
    write(`${UI}/button.stories.tsx`, "");
    const result = await expectRefusal(() => promote("button"), 4, [
      "promote.target-exists",
    ]);
    expect(result.diagnostics[0]?.file).toBe(`${UI}/button.stories.tsx`);
  });

  it.each([
    ["ts", "tsx"],
    ["tsx", "ts"],
  ])(
    "exits 4 when a .stories.%s draft meets a .stories.%s file in ui",
    async (from, to) => {
      write(`${DRAFT}/button.tsx`, "export const X = () => null;\n");
      write(`${DRAFT}/button.stories.${from}`, story("button"));
      write(`${UI}/button.stories.${to}`, "");
      const result = await expectRefusal(() => promote("button"), 4, [
        "promote.target-exists",
      ]);
      expect(result.diagnostics[0]?.file).toBe(`${UI}/button.stories.${to}`);
    },
  );

  it("promote.duplicate-story", async () => {
    draft("button");
    write(`${DRAFT}/button.stories.ts`, story("button"));
    const result = await expectRefusal(() => promote("button"), 4, [
      "promote.duplicate-story",
    ]);
    expect(result.diagnostics[0]).toMatchObject({
      file: `${DRAFT}/button.stories.tsx`,
      message: expect.stringContaining("button.stories.ts."),
    });
  });

  it("promote.no-draft", async () => {
    const result = await expectRefusal(() => promote(["button", "Tabs"]), 1, [
      "promote.no-draft",
      "promote.no-draft",
    ]);
    // `add` refuses "Tabs" until the file exists.
    expect(result.diagnostics.map(({ fix }) => fix)).toEqual([
      'Run "pnpm exec design-kit add button".',
      'Create the file, then run "pnpm exec design-kit add Tabs".',
    ]);
  });

  it("promote.no-story", async () => {
    write(`${DRAFT}/button.tsx`, "export const X = 1;\n");
    const result = await expectRefusal(() => promote("button"), 1, [
      "promote.no-story",
    ]);
    expect(result.diagnostics[0]?.fix).toContain(
      "pnpm exec design-kit add button",
    );
  });

  it.each([
    ['"autodocs"', "It has none"],
    ['"agreed"', 'It has "agreed"'],
    ['"open"', 'It has "open"'],
    ['"proposed", "agreed"', 'It has "proposed", "agreed"'],
    ["...getTags()", "cannot be read"],
  ])("promote.not-proposed for the tags %s", async (tags, message) => {
    draft("button");
    write(`${DRAFT}/button.stories.tsx`, story("button", tags));
    const result = await expectRefusal(() => promote("button"), 1, [
      "promote.not-proposed",
    ]);
    expect(result.diagnostics[0]?.message).toContain(message);
  });

  describe("promote.fallback-story", () => {
    const fallback = (name: string) =>
      renderFallbackStory(`${name}.tsx`, "export const X = () => null;\n")!;

    it.each([
      ["with its comment", (text: string) => text],
      ["from 0.1.0", (text: string) => text.replace(/^\/\/.*\n/, "")],
      [
        "with a default import and no comment",
        () =>
          renderFallbackStory(
            "button.tsx",
            "export default () => null;\n",
          )!.replace(/^\/\/.*\n/, ""),
      ],
    ])("refuses the fallback story %s", async (_, change) => {
      draft("button");
      write(`${DRAFT}/button.stories.tsx`, change(fallback("button")));
      for (const options of [{}, { dryRun: true }, { skipChecks: true }]) {
        const result = await expectRefusal(
          () => promote("button", options),
          4,
          ["promote.fallback-story"],
        );
        expect(result.diagnostics[0]).toMatchObject({
          severity: "error",
          file: `${DRAFT}/button.stories.tsx`,
          fix: expect.stringContaining("@design-kit-fallback-story"),
        });
      }
    });

    it("checks the drafts that --with-deps adds", async () => {
      draft("button");
      write(`${DRAFT}/button.stories.tsx`, fallback("button"));
      draft("dialog", 'import "./button";\nexport const X = 1;\n');
      const result = await expectRefusal(
        () => promote("dialog", { withDeps: true }),
        4,
        ["promote.fallback-story"],
      );
      expect(result.diagnostics[0]?.message).toContain("button");
    });

    it("exits 4 when there are other problems too", async () => {
      draft("button");
      write(`${DRAFT}/button.stories.tsx`, fallback("button"));
      await expectRefusal(() => promote(["missing", "button"]), 4, [
        "promote.no-draft",
        "promote.fallback-story",
      ]);
    });

    it("promotes the component after someone writes real stories", async () => {
      draft("button");
      write(
        `${DRAFT}/button.stories.tsx`,
        fallback("button")
          .replace(/^\/\/.*\n/, "")
          .replace("meta.story()", 'meta.story({ args: { label: "Save" } })'),
      );
      expect((await promote("button")).exitCode).toBe(0);
    });
  });

  it("promote.open-question", async () => {
    draft("button");
    write(
      `${DRAFT}/button.stories.tsx`,
      story(
        "button",
        undefined,
        'export const OnMobile = meta.story({ tags: ["!proposed", "open"] });\n',
      ),
    );
    const result = await expectRefusal(() => promote("button"), 1, [
      "promote.open-question",
    ]);
    expect(result.diagnostics[0]?.message).toContain("OnMobile");
  });

  it.each([
    'import { X as Y } from "./button";',
    'import { X as Y } from "~/components/ui-draft/button";',
    'export * from "./button";',
    'const load = () => import("./button");',
    'import type { Props } from "./button";',
  ])("promote.draft-dependency for %s", async (line) => {
    draft("button");
    draft("dialog", `${line}\nexport const X = 1;\n`);
    const result = await expectRefusal(() => promote("dialog"), 1, [
      "promote.draft-dependency",
    ]);
    expect(result.diagnostics[0]).toMatchObject({
      file: `${DRAFT}/dialog.tsx`,
      fix: expect.stringContaining("--with-deps"),
    });
  });

  it("finds draft imports in a sibling file", async () => {
    draft("button");
    draft("dialog");
    write(`${DRAFT}/dialog.test.tsx`, 'import "./button";\n');
    await expectRefusal(() => promote("dialog"), 1, [
      "promote.draft-dependency",
    ]);
  });

  it("finds draft imports in an MDX sibling, but not in its examples", async () => {
    draft("button");
    draft("card");
    draft("dialog");
    write(
      `${DRAFT}/dialog.docs.mdx`,
      'import { X } from "./button";\n\n# Dialog\n\n```tsx\nimport { X } from "./card";\n```\n',
    );
    const result = await expectRefusal(() => promote("dialog"), 1, [
      "promote.draft-dependency",
    ]);
    expect(result.diagnostics[0]).toMatchObject({
      file: `${DRAFT}/dialog.docs.mdx`,
      message: expect.stringContaining(`${DRAFT}/button.tsx`),
    });

    const promoted = await promote("dialog", { withDeps: true });
    expect(promoted.exitCode).toBe(0);
    expect(exists(`${UI}/button.tsx`)).toBe(true);
    expect(exists(`${DRAFT}/card.tsx`)).toBe(true);
    expect(read(`${UI}/dialog.docs.mdx`)).toContain(
      'import { X } from "./button";',
    );
  });

  it("refuses a shared draft file even with --with-deps", async () => {
    write(`${DRAFT}/shared.ts`, "export const a = 1;\n");
    draft("dialog", 'import { a } from "./shared";\nexport const X = a;\n');
    const result = await expectRefusal(
      () => promote("dialog", { withDeps: true }),
      1,
      ["promote.draft-dependency"],
    );
    expect(result.diagnostics[0]?.fix).toContain("not a component");
  });

  it.each([
    ["no config", {}],
    [
      "an empty addons list",
      { ".storybook/main.ts": "export default { addons: [] };\n" },
    ],
    [
      "a commented addon",
      {
        ".storybook/main.ts":
          'export default {\n  stories: ["../src/**/*.mdx"],\n  // addons: ["@storybook/addon-vitest"],\n  /* "@storybook/addon-vitest" */\n};\n',
      },
    ],
    [
      "factories that are imported but not called",
      {
        ".storybook/main.ts":
          'import { createStorybookMain } from "@devdogsuga/design-kit/storybook";\nexport default { addons: [] };\n',
        "vitest.config.ts":
          'import { createStorybookTestProject } from "@devdogsuga/design-kit/vitest";\nexport default {};\n',
      },
    ],
    [
      "a Vite config that only names the addon",
      {
        ".storybook/main.ts": REGISTERED_MAIN,
        "vite.config.ts":
          'export default { optimizeDeps: { exclude: ["@storybook/addon-vitest"] } };\n',
      },
    ],
    [
      "a Storybook config without the addon",
      { "vitest.config.ts": REGISTERED_PROJECT },
    ],
    [
      "an app without a Vitest config",
      { ".storybook/main.ts": REGISTERED_MAIN },
    ],
    [
      "a Vitest config without a storybook project",
      {
        ".storybook/main.ts": REGISTERED_MAIN,
        "vitest.config.ts":
          'export default { test: { projects: [{ test: { name: "unit" } }] } };\n',
      },
    ],
  ])("promote.tests-unavailable for %s", async (_label, files) => {
    draft("button");
    rmSync(join(dir, ".storybook"), { recursive: true });
    rmSync(join(dir, "vitest.config.ts"));
    // An installed addon is not a registered one.
    write("package.json", {
      name: "app",
      devDependencies: { "@storybook/addon-vitest": "11.0.7" },
    });
    for (const [path, content] of Object.entries(files)) write(path, content);
    const runCommand = vi.fn<RunCommand>(() => OK);
    const { diagnostics } = await expectRefusal(
      () => promote("button", {}, { runCommand }),
      1,
      ["promote.tests-unavailable"],
    );
    expect(diagnostics[0]?.fix).toContain("npx --no -- design-kit init");
    const hasMain =
      (files as Record<string, string>)[".storybook/main.ts"] ===
      REGISTERED_MAIN;
    expect(diagnostics[0]?.message).toContain(
      hasMain ? "No Vitest config" : ".storybook/main.*",
    );
    expect(runCommand).not.toHaveBeenCalled();
  });

  it("runs only ESLint when Storybook does not build with Vite", async () => {
    draft("button");
    rmSync(join(dir, "vitest.config.ts"));
    write(
      ".storybook/main.ts",
      'import { createStorybookMain } from "@devdogsuga/design-kit/storybook/base";\nexport default createStorybookMain({ framework: "@storybook/react-webpack5" });\n',
    );
    const runCommand = vi.fn<RunCommand>(() => OK);
    const result = await promote("button", {}, { runCommand });
    expect(result.ok).toBe(true);
    expect(exists(`${UI}/button.tsx`)).toBe(true);
    const commands = runCommand.mock.calls.map(([, args]) => args.join(" "));
    expect(commands.some((line) => line.includes("eslint"))).toBe(true);
    expect(commands.some((line) => line.includes("storybook"))).toBe(false);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        id: "promote.no-story-tests",
        severity: "warning",
        message: expect.stringContaining("@storybook/react-webpack5"),
      }),
    ]);
  });

  it.each([
    [
      ".storybook/main.ts",
      'export default { stories: ["../src/**/*.mdx"], addons: [{ name: "@storybook/addon-vitest" }] };\n',
    ],
    [
      ".storybook/main.ts",
      'import { createStorybookMain } from "@devdogsuga/design-kit/storybook";\nexport default createStorybookMain({ hasDarkMode: true });\n',
    ],
    [
      ".storybook/main.ts",
      'import { createStorybookMain } from "@devdogsuga/design-kit/storybook";\nexport default { ...createStorybookMain({ hasDarkMode: true }), viteFinal: (config) => config };\n',
    ],
    [
      ".storybook/main.ts",
      'import { createStorybookMain } from "@devdogsuga/design-kit/storybook/base";\nexport default createStorybookMain({ framework: "@storybook/vue3-vite" });\n',
    ],
    [
      ".storybook/main.ts",
      'import * as kit from "@devdogsuga/design-kit/storybook/base";\nexport default { ...kit.createStorybookMain({ framework: { name: "@storybook/html-vite" } }), staticDirs: [] };\n',
    ],
    [
      ".storybook/main.ts",
      'export default { addons: [dirname(fileURLToPath(import.meta.resolve("@storybook/addon-vitest/package.json")))] };\n',
    ],
    [
      ".storybook/main.ts",
      'export default { addons: ["@storybook/addon-vitest", ci && "other"].filter(Boolean) };\n',
    ],
    [
      "vitest.config.ts",
      'import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";\nconst stories = () => ({ plugins: [storybookTest()] });\nexport default { test: { projects: [stories()] } };\n',
    ],
    [
      "vitest.config.ts",
      'import * as kit from "@devdogsuga/design-kit/vitest";\nexport default { test: { projects: [kit.createStorybookTestProject({ rootDir: "." })] } };\n',
    ],
    [
      "vitest.config.ts",
      'export default { test: { projects: [{ plugins, test: { name: "storybook" } }] } };\n',
    ],
    [
      "vitest.config.ts",
      'import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";\nexport default { plugins: [storybookTest()] };\n',
    ],
    [
      "vite.config.ts",
      'import { createStorybookTestProject } from "@devdogsuga/design-kit/vitest";\nexport default { test: { projects: [createStorybookTestProject({ rootDir: "." })] } };\n',
    ],
  ])("accepts story tests that %s registers: %s", async (path, content) => {
    draft("button");
    // The other of the two files stays registered.
    rmSync(join(dir, path.startsWith(".") ? path : "vitest.config.ts"));
    write(path, content);
    expect((await promote("button")).exitCode).toBe(0);
  });

  it("accepts the config files that init writes", async () => {
    draft("button");
    write(
      ".storybook/main.ts",
      readFileSync(
        new URL(
          "../../fixtures/vinext-cloudflare/.storybook/main.ts",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    write(
      "vitest.config.ts",
      `import { defineConfig } from "vitest/config";
import { createStorybookTestProject } from "@devdogsuga/design-kit/vitest";
import { resolve } from "node:path";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    projects: [
      { extends: true, test: { name: "unit" } },
      createStorybookTestProject({
        rootDir: import.meta.dirname,
        alias: { "~": resolve(import.meta.dirname, "src") },
      }),
    ],
  },
});
`,
    );
    expect((await promote("button")).exitCode).toBe(0);
  });

  it.each([
    [
      "a module that it imports",
      {
        "vitest.config.ts":
          'import { stories } from "./config/stories";\nexport default { test: { projects: [stories] } };\n',
        "config/stories.ts":
          'import { createStorybookTestProject } from "@devdogsuga/design-kit/vitest";\nexport const stories = createStorybookTestProject({ rootDir: "." });\n',
      },
    ],
    [
      "a project file that it names",
      {
        "vitest.config.ts":
          'export default { test: { projects: ["./vitest.storybook.config.ts"] } };\n',
        "vitest.storybook.config.ts": REGISTERED_PROJECT,
      },
    ],
  ])("accepts a Vitest config with the project in %s", async (_, files) => {
    draft("button");
    for (const [path, content] of Object.entries(files)) write(path, content);
    expect((await promote("button")).exitCode).toBe(0);
  });

  describe("the Vitest project", () => {
    const KIT =
      'import { createStorybookTestProject } from "@devdogsuga/design-kit/vitest";\n';
    const PLUGIN =
      'import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";\n';
    const UNIT = '{ test: { name: "unit" } }';
    const STORIES = 'createStorybookTestProject({ rootDir: "." })';
    const unitOnly = `export default { test: { projects: [${UNIT}] } };\n`;
    const usesGlob = (glob: string) =>
      `export default { test: { projects: [${JSON.stringify(glob)}] } };\n`;

    it.each<[string, Record<string, string>]>([
      [
        "in a vite.config.ts that vitest.config.ts replaces",
        { "vite.config.ts": REGISTERED_PROJECT, "vitest.config.ts": unitOnly },
      ],
      [
        "in a vitest.config.js that vitest.config.ts replaces",
        {
          "vitest.config.js": REGISTERED_PROJECT,
          "vitest.config.ts": unitOnly,
        },
      ],
      [
        "in another property",
        {
          "vitest.config.ts": `${KIT}export default { extra: ${STORIES}, test: { projects: [${UNIT}] } };\n`,
        },
      ],
      [
        "in another property of test",
        {
          "vitest.config.ts": `${KIT}export default { test: { extra: ${STORIES}, projects: [${UNIT}] } };\n`,
        },
      ],
      [
        "only as a name in a nested object",
        {
          "vitest.config.ts": `export default { extra: { test: { name: "storybook" } }, test: { projects: [{ extra: { test: { name: "storybook" } }, test: { name: "unit" } }] } };\n`,
        },
      ],
      [
        "before a later test property",
        {
          "vitest.config.ts": `${KIT}export default { test: { projects: [${STORIES}] }, test: { projects: [${UNIT}] } };\n`,
        },
      ],
      [
        "before a later spread with test",
        {
          "vitest.config.ts": `${KIT}const base = { test: { projects: [${UNIT}] } };\nexport default { test: { projects: [${STORIES}] }, ...base };\n`,
        },
      ],
      [
        "before a later spread with projects",
        {
          "vitest.config.ts": `${KIT}const base = { projects: [${UNIT}] };\nexport default { test: { projects: [${STORIES}], ...base } };\n`,
        },
      ],
      [
        "in a spread that a later property replaces",
        {
          "vitest.config.ts": `${KIT}const base = { projects: [${STORIES}] };\nexport default { test: { ...base, projects: [${UNIT}] } };\n`,
        },
      ],
      [
        "in another export of an imported file",
        {
          "vitest.config.ts":
            'import { unit } from "./projects";\nexport default { test: { projects: [unit] } };\n',
          "projects.ts": `${KIT}export const stories = ${STORIES};\nexport const unit = ${UNIT};\nexport default stories;\n`,
        },
      ],
      [
        "in another export of a module namespace",
        {
          "vitest.config.ts":
            'import * as projects from "./projects";\nexport default { test: { projects: [projects.unit] } };\n',
          "projects.ts": `${KIT}export const stories = ${STORIES};\nexport const unit = ${UNIT};\n`,
        },
      ],
      [
        "as a plugin of a config whose projects do not inherit it",
        {
          "vitest.config.ts": `${PLUGIN}export default { plugins: [storybookTest()], test: { projects: [${UNIT}] } };\n`,
        },
      ],
      [
        "as an argument of another plugin",
        {
          "vitest.config.ts": `${PLUGIN}export default { plugins: [other({ nested: storybookTest() })] };\n`,
        },
      ],
      [
        "in the projects of an inline project",
        {
          "vitest.config.ts": `${KIT}export default { test: { projects: [{ test: { projects: [${STORIES}] } }] } };\n`,
        },
      ],
      [
        "in a file that no glob matches",
        {
          "vitest.config.ts": usesGlob("./vitest.*.config.ts"),
          "vitest.unit.config.ts": 'export default { test: { name: "unit" } };',
          "configs/vitest.stories.config.ts": REGISTERED_PROJECT,
        },
      ],
      [
        "in a file that a negated glob leaves out",
        {
          "vitest.config.ts":
            'export default { test: { projects: ["./vitest.*.config.ts", "!./vitest.stories.config.ts"] } };\n',
          "vitest.stories.config.ts": REGISTERED_PROJECT,
        },
      ],
      [
        "in node_modules",
        {
          "vitest.config.ts": usesGlob("**/vitest.config.ts"),
          "node_modules/x/vitest.config.ts": REGISTERED_PROJECT,
        },
      ],
      [
        "in values that refer to each other",
        {
          "vitest.config.ts":
            'import { b } from "./b";\nexport const a = [...b].filter(Boolean);\nconst list = list.filter(Boolean);\nexport default { test: { projects: [...a, ...list] } };\n',
          "b.ts":
            'import { a } from "./vitest.config";\nexport const b = [...a];\n',
        },
      ],
    ])("does not count %s", async (_, files) => {
      draft("button");
      for (const [path, content] of Object.entries(files)) write(path, content);
      expect(ids(await promote("button"))).toEqual([
        "promote.tests-unavailable",
      ]);
    });

    it.each<[string, Record<string, string>]>([
      [
        "a glob",
        {
          "vitest.config.ts": usesGlob("./vitest.*.config.ts"),
          "vitest.stories.config.ts": REGISTERED_PROJECT,
        },
      ],
      [
        "a glob for folders",
        {
          "vitest.config.ts": usesGlob("packages/*"),
          "packages/ui/vitest.config.ts": `${PLUGIN}export default { plugins: [storybookTest()], test: { name: "ui" } };\n`,
        },
      ],
      [
        "a recursive glob with braces",
        {
          "vitest.config.ts": usesGlob(
            "{apps,packages}/**/vite{,st}.config.ts",
          ),
          "packages/a/b/vite.config.ts": REGISTERED_PROJECT,
        },
      ],
      [
        "a folder",
        {
          "vitest.config.ts": usesGlob("packages/ui"),
          "packages/ui/vite.config.mts": REGISTERED_PROJECT,
        },
      ],
      [
        "a computed path",
        {
          "vitest.config.ts":
            'import { resolve } from "node:path";\nexport default { test: { projects: [resolve(import.meta.dirname, "vitest.stories.config.ts")] } };\n',
          "vitest.stories.config.ts": REGISTERED_PROJECT,
        },
      ],
      [
        "a default export from another file",
        {
          "vitest.config.ts": 'export { default } from "./shared.ts";\n',
          "shared.ts": REGISTERED_PROJECT,
        },
      ],
      [
        "a default export with another name",
        {
          "vitest.config.ts": 'export { config as default } from "./shared";\n',
          "shared.ts": 'export { default as config } from "./base";\n',
          "base.ts": REGISTERED_PROJECT,
        },
      ],
      [
        "a local default export",
        {
          "vitest.config.ts": `${KIT}const config = { test: { projects: [${STORIES}] } };\nexport { config as default };\n`,
        },
      ],
      [
        "a named import",
        {
          "vitest.config.ts":
            'import { stories as own } from "./projects";\nexport default { test: { projects: [own] } };\n',
          "projects.ts": 'export * from "./stories";\n',
          "stories.ts": `${KIT}const project = ${STORIES};\nexport { project as stories };\n`,
        },
      ],
      [
        "a name that both files use",
        {
          "vitest.config.ts": `import { stories } from "./projects";\nconst project = ${UNIT};\nexport default { test: { projects: [project, stories] } };\n`,
          "projects.ts": `${KIT}const project = ${STORIES};\nexport const stories = project;\n`,
        },
      ],
      [
        "a later spread",
        {
          "vitest.config.ts": `${KIT}const base = { test: { projects: [${STORIES}] } };\nexport default { test: { projects: [${UNIT}] }, ...base };\n`,
        },
      ],
      [
        "a later spread without projects",
        {
          "vitest.config.ts": `${KIT}const base = { css: true };\nexport default { test: { projects: [${STORIES}], ...base } };\n`,
        },
      ],
      [
        "mergeConfig",
        {
          "vitest.config.ts": `${KIT}import { defineConfig, mergeConfig } from "vitest/config";\nimport base from "./vite.config";\nexport default mergeConfig(base, defineConfig({ test: { projects: [${UNIT}] } }));\n`,
          "vite.config.ts": `${KIT}export default { test: { projects: [${STORIES}] } };\n`,
        },
      ],
      [
        "a config function",
        {
          "vitest.config.ts": `${KIT}import { defineConfig } from "vitest/config";\nexport default defineConfig(async ({ mode }) => {\n  const projects = [${UNIT}];\n  if (mode) return { test: { projects: [...projects, ${STORIES}] } };\n  return { test: { projects } };\n});\n`,
        },
      ],
      [
        "a function with arguments",
        {
          "vitest.config.ts": `${PLUGIN}const project = ({ name, plugins = [] }) => ({ plugins, test: { name } });\nexport default { test: { projects: [project({ name: "unit" }), project({ name: "ui", plugins: [storybookTest()] })] } };\n`,
        },
      ],
      [
        "a mapped list",
        {
          "vitest.config.ts": `${KIT}export default { test: { projects: ["a", "b"].map((rootDir) => createStorybookTestProject({ rootDir })) } };\n`,
        },
      ],
      [
        "a plugin that a project inherits",
        {
          "vitest.config.ts": `${PLUGIN}export default { plugins: [storybookTest()], test: { projects: [{ extends: true, test: { name: "ui" } }] } };\n`,
        },
      ],
      [
        "a plugin import with another name",
        {
          "vitest.config.ts":
            'import sb, { storybookTest as test } from "@storybook/addon-vitest/vitest-plugin";\nexport default { plugins: [ci ? sb() : test()] };\n',
        },
      ],
    ])("counts one that comes from %s", async (_, files) => {
      draft("button");
      for (const [path, content] of Object.entries(files)) write(path, content);
      expect(ids(await promote("button"))).toEqual([]);
    });

    it("uses only the Vitest config that the addon finds first", async () => {
      const root = dir;
      mkdirSync(join(root, ".git"));
      write("apps/web/package.json", "{}");
      for (const name of [
        ".storybook",
        "components.json",
        "design-kit.json",
        "tsconfig.json",
      ]) {
        renameSync(join(root, name), join(root, "apps/web", name));
      }
      write("apps/web/vitest.config.ts", unitOnly);
      try {
        dir = join(root, "apps/web");
        draft("button");
        expect(ids(await promote("button"))).toEqual([
          "promote.tests-unavailable",
        ]);
        // The addon prefers a config with this text to a closer one.
        dir = root;
        write(
          "vitest.config.ts",
          `${PLUGIN}export default { plugins: [storybookTest()] };\n`,
        );
        dir = join(root, "apps/web");
        expect(ids(await promote("button"))).toEqual([]);
      } finally {
        dir = root;
      }
    });
  });

  it.each<[string, Record<string, string>]>([
    [
      "the path helper of the Storybook template",
      {
        ".storybook/main.ts":
          'import { dirname, join } from "node:path";\nfunction getAbsolutePath(value: string) {\n  return dirname(require.resolve(join(value, "package.json")));\n}\nconst config = { addons: [getAbsolutePath("@storybook/addon-vitest")] };\nexport default config;\n',
      },
    ],
    [
      "an import",
      {
        ".storybook/main.ts":
          'import { addons } from "./addons";\nexport default { addons: [...addons] };\n',
        ".storybook/addons.ts":
          'export const addons = ["@storybook/addon-vitest"];\n',
      },
    ],
    [
      "another main file",
      {
        ".storybook/main.ts": 'export { default } from "../shared/main";\n',
        "shared/main.ts": REGISTERED_MAIN,
      },
    ],
  ])("accepts an addon from %s", async (_, files) => {
    draft("button");
    for (const [path, content] of Object.entries(files)) write(path, content);
    expect(ids(await promote("button"))).toEqual([]);
  });

  it.each<[string, Record<string, string>]>([
    [
      "another export of an imported file",
      {
        ".storybook/main.ts":
          'import { other } from "./addons";\nexport default { addons: other };\n',
        ".storybook/addons.ts":
          'export const addons = ["@storybook/addon-vitest"];\nexport const other = [];\n',
      },
    ],
    [
      "a factory whose addons the config replaces",
      {
        ".storybook/main.ts":
          'import { createStorybookMain } from "@devdogsuga/design-kit/storybook";\nexport default { ...createStorybookMain({}), addons: [] };\n',
      },
    ],
  ])("rejects an addon from %s", async (_, files) => {
    draft("button");
    for (const [path, content] of Object.entries(files)) write(path, content);
    expect(ids(await promote("button"))).toEqual(["promote.tests-unavailable"]);
  });

  it("accepts the Vitest config in a folder above the app, up to the git root", async () => {
    const root = dir;
    mkdirSync(join(root, ".git"));
    write("apps/web/package.json", "{}");
    for (const name of [
      ".storybook",
      "components.json",
      "design-kit.json",
      "tsconfig.json",
    ]) {
      renameSync(join(root, name), join(root, "apps/web", name));
    }
    try {
      dir = join(root, "apps/web");
      draft("button");
      expect((await promote("button")).exitCode).toBe(0);
      draft("card");
      mkdirSync(join(dir, ".git"));
      expect(ids(await promote("card"))).toEqual(["promote.tests-unavailable"]);
    } finally {
      dir = root;
    }
  });

  it("reports every problem at once", async () => {
    write(`${DRAFT}/button.tsx`, 'import "./card";\n');
    draft("card");
    await expectRefusal(() => promote(["button", "missing"]), 1, [
      "promote.no-story",
      "promote.no-draft",
      "promote.draft-dependency",
    ]);
  });
});

describe("--with-deps", () => {
  it("promotes imported drafts, and the drafts that those import", async () => {
    draft("label");
    draft("button", 'import "./label";\nexport const X = 1;\n');
    draft("dialog", 'import "./button";\nexport const X = 1;\n');
    draft("card");
    const result = await promote("dialog", { withDeps: true });
    expect(result.exitCode).toBe(0);
    expect(result.moved.map(({ to }) => to)).toEqual(
      ["dialog", "button", "label"].flatMap((name) => [
        `${UI}/${name}.stories.tsx`,
        `${UI}/${name}.tsx`,
      ]),
    );
    expect(read(`${UI}/dialog.tsx`)).toContain('import "./button";');
    expect(exists(`${DRAFT}/card.tsx`)).toBe(true);
  });

  it("checks the drafts that it adds", async () => {
    write(`${DRAFT}/button.tsx`, "export const X = 1;\n");
    draft("dialog", 'import "./button";\nexport const X = 1;\n');
    await expectRefusal(() => promote("dialog", { withDeps: true }), 1, [
      "promote.no-story",
    ]);
  });

  it("accepts drafts that import each other", async () => {
    draft("a", 'import "./b";\nexport const X = 1;\n');
    draft("b", 'import "./a";\nexport const X = 1;\n');
    expect((await promote(["a", "b"])).exitCode).toBe(0);
    expect(read(`${UI}/a.tsx`)).toContain('"./b"');
  });
});

describe("moving", () => {
  it("moves every sibling file and sets the agreed tag", async () => {
    draft("button");
    write(`${DRAFT}/button.css`, ".a {}\n");
    write(`${DRAFT}/button.test.tsx`, 'import { X } from "./button";\n');
    draft("button-group");
    const before = read(`${DRAFT}/button.stories.tsx`);
    const result = await promote("button");
    expect(result).toMatchObject({ ok: true, exitCode: 0, diagnostics: [] });
    expect(result.moved).toEqual(
      ["css", "stories.tsx", "test.tsx", "tsx"].map((extension) => ({
        from: `${DRAFT}/button.${extension}`,
        to: `${UI}/button.${extension}`,
      })),
    );
    expect(result.updated).toEqual([]);
    expect(readdirSync(join(dir, DRAFT)).sort()).toEqual([
      "button-group.stories.tsx",
      "button-group.tsx",
    ]);
    const after = read(`${UI}/button.stories.tsx`);
    expect(after).toBe(before.replace('"proposed"', '"agreed"'));
    expect([...readMetaTags(after, "x.tsx")]).toEqual(["autodocs", "agreed"]);
  });

  it("moves and checks a .stories.ts file", async () => {
    write(`${DRAFT}/button.tsx`, "export const X = () => null;\n");
    write(`${DRAFT}/button.stories.ts`, story("button"));
    const runCommand = vi.fn<RunCommand>(() => OK);
    const result = await promote("button", {}, { runCommand });
    expect(result).toMatchObject({ ok: true, exitCode: 0, diagnostics: [] });
    expect(result.moved.map(({ to }) => to)).toEqual([
      `${UI}/button.stories.ts`,
      `${UI}/button.tsx`,
    ]);
    expect(read(`${UI}/button.stories.ts`)).toBe(
      story("button", '"autodocs", "agreed"'),
    );
    expect(runCommand.mock.calls[1]?.[1].slice(-2)).toEqual([
      "run",
      `${UI}/button.stories.ts`,
    ]);
    expect(checkStoryCoverage({ rootDir: dir }).failures).toEqual([]);
  });

  it("rewrites imports in drafts, stories, tests, MDX, and pages", async () => {
    draft("button");
    write(`${DRAFT}/button.css`, ".a {}\n");
    draft(
      "dialog",
      `import { X as A } from "./button";
import type { Props } from "~/components/ui-draft/button";
import { X as B } from "./button.js";
import styles from "./button.css?inline";
export { X as C } from "./button";
const load = () => import("./button");
const computed = (name: string) => import(\`./\${name}\`);
import { cn } from "cn";
// "./button" in a comment stays
export const X = [A, B, styles, load, computed, cn];
`,
    );
    write(
      "src/components/hero.stories.tsx",
      'import { X } from "./ui-draft/button";\nimport { Y } from "~/components/ui-draft/dialog";\n',
    );
    write(
      "src/components/hero.test.tsx",
      'vi.mock("~/components/ui-draft/button");\nexport * from "~/components/ui-draft/button";\n',
    );
    write(
      "src/design/guide.mdx",
      'import { X } from "../components/ui-draft/button";\nimport * as Stories from "~/components/ui-draft/button.stories";\n\n<Meta of={Stories} />\n\nUse a button.\n',
    );
    write(
      "src/routes/index.tsx",
      'import { X } from "~/components/ui-draft/button";\n',
    );
    write(
      "node_modules/x/index.js",
      'import "../../src/components/ui-draft/button";\n',
    );

    const result = await promote("button");
    expect(result.updated).toEqual([
      "src/components/hero.stories.tsx",
      "src/components/hero.test.tsx",
      `${DRAFT}/dialog.tsx`,
      "src/design/guide.mdx",
      "src/routes/index.tsx",
    ]);
    expect(read(`${DRAFT}/dialog.tsx`))
      .toBe(`import { X as A } from "../ui/button";
import type { Props } from "~/components/ui/button";
import { X as B } from "../ui/button.js";
import styles from "../ui/button.css?inline";
export { X as C } from "../ui/button";
const load = () => import("../ui/button");
const computed = (name: string) => import(\`./\${name}\`);
import { cn } from "cn";
// "./button" in a comment stays
export const X = [A, B, styles, load, computed, cn];
`);
    expect(read("src/components/hero.stories.tsx")).toBe(
      'import { X } from "./ui/button";\nimport { Y } from "~/components/ui-draft/dialog";\n',
    );
    expect(read("src/components/hero.test.tsx")).toBe(
      'vi.mock("~/components/ui/button");\nexport * from "~/components/ui/button";\n',
    );
    expect(read("src/design/guide.mdx")).toBe(
      'import { X } from "../components/ui/button";\nimport * as Stories from "~/components/ui/button.stories";\n\n<Meta of={Stories} />\n\nUse a button.\n',
    );
    expect(read("src/routes/index.tsx")).toBe(
      'import { X } from "~/components/ui/button";\n',
    );
    expect(read("node_modules/x/index.js")).toContain("ui-draft");
  });

  it("rewrites tsconfig aliases that do not contain the file name", async () => {
    configure(UI, undefined, {
      Widget: [`./${DRAFT}/button.tsx`],
      WidgetStyles: [`./${DRAFT}/button.css`],
      "drafts/*": [`./${DRAFT}/*`],
    });
    draft("button");
    draft("card", 'import "Widget";\nexport const X = 1;\n');
    write(`${DRAFT}/button.css`, "");
    write(
      "src/index.ts",
      'export { X } from "Widget";\nimport "WidgetStyles";\nimport "drafts/button";\nimport "drafts/card";\n',
    );
    const result = await promote("button");
    expect(result.updated).toEqual([`${DRAFT}/card.tsx`, "src/index.ts"]);
    expect(read("src/index.ts")).toBe(
      'export { X } from "~/components/ui/button";\nimport "~/components/ui/button.css";\nimport "~/components/ui/button";\nimport "drafts/card";\n',
    );
    expect(read(`${DRAFT}/card.tsx`)).toContain(
      'import "~/components/ui/button";',
    );
  });

  // TypeScript adds no extension to an entry of "imports".
  it.each([
    [{ "#ui": `./${UI}/index.ts` }, "./components/ui/button"],
    [{ "#ui/*": `./${UI}/*` }, "./components/ui/button"],
    [{ "#ui/*": `./${UI}/*.tsx` }, "#ui/button"],
    [{ "#ui/*": `./${UI}/*.ts` }, "./components/ui/button"],
    [
      { "#ui/*": `./${UI}/*.tsx`, "#ui/button": "./src/legacy/button.tsx" },
      "./components/ui/button",
    ],
    // A build loads another file than the dev server.
    [
      {
        "#ui/*": {
          production: "./src/legacy/*.tsx",
          default: `./${UI}/*.tsx`,
        },
      },
      "./components/ui/button",
    ],
  ])("writes an import that works for %j", async (imports, expected) => {
    configure(UI, "#ui");
    write("package.json", {
      ...{ name: "app", packageManager: "pnpm@12.21.0", imports },
    });
    draft("button");
    write("src/legacy/button.tsx", "");
    write("src/app.tsx", 'import { X } from "~/components/ui-draft/button";\n');
    const plan = await promote("button", { dryRun: true });
    const result = await promote("button");
    expect(result.updated).toContain("src/app.tsx");
    expect(plan.updated).toEqual(result.updated);
    expect(read("src/app.tsx")).toBe(`import { X } from "${expected}";\n`);
  });

  it("follows imports of a draft through an entry in package.json", async () => {
    configure(UI, "#ui");
    write("package.json", {
      ...{ name: "app", packageManager: "pnpm@12.21.0" },
      imports: {
        "#ui/*": `./${UI}/*.tsx`,
        "#drafts/*": `./${DRAFT}/*.tsx`,
        "#icon": `./${DRAFT}/button.icon.ts`,
      },
    });
    draft("button");
    write(`${DRAFT}/button.icon.ts`, "export const icon = 1;\n");
    draft("card", 'import "#drafts/button";\nexport const X = 1;\n');
    write("src/app.tsx", 'import "#drafts/button";\nimport "#icon";\n');
    expect((await promote("card")).diagnostics).toContainEqual(
      expect.objectContaining({ id: "promote.draft-dependency" }),
    );
    await promote("button");
    expect(read("src/app.tsx")).toBe(
      'import "#ui/button";\nimport "./components/ui/button.icon";\n',
    );
    expect(read(`${DRAFT}/card.tsx`)).toContain('import "#ui/button";');
  });

  it("rewrites module code in MDX, and leaves examples and text alone", async () => {
    draft("button");
    const page = (specifier: string) => `---
title: Guide
---
import { X } from "${specifier}";
import {
  X as Y,

  type Props,
} from '${specifier}';
export { X as Z } from "${specifier}";

# Button

Write \`import { X } from "~/components/ui-draft/button"\` in a page.

\`\`\`tsx
import { X } from "~/components/ui-draft/button";

export * from "~/components/ui-draft/button";
\`\`\`

~~~~md
\`\`\`
~~~
import { X } from "~/components/ui-draft/button";
~~~~

- A list item

  \`\`\`tsx
import { X } from "~/components/ui-draft/button";
  \`\`\`

important: the import from "~/components/ui-draft/button" is text.

export const load = () => import("${specifier}");
\`\`\`tsx
import { X } from "~/components/ui-draft/button";
\`\`\`
import "${specifier}";
`;
    write("src/guide.mdx", page("~/components/ui-draft/button"));
    write(
      "src/crlf.mdx",
      page("~/components/ui-draft/button").replaceAll("\n", "\r\n"),
    );
    const result = await promote("button");
    expect(result.updated).toEqual(["src/crlf.mdx", "src/guide.mdx"]);
    expect(read("src/guide.mdx")).toBe(page("~/components/ui/button"));
    expect(read("src/crlf.mdx")).toBe(
      page("~/components/ui/button").replaceAll("\n", "\r\n"),
    );
  });

  it("updates relative imports when the folder depth changes", async () => {
    configure("src/ui", "~/ui");
    write(`src/ui/label.tsx`, "export const X = 1;\n");
    draft("card");
    draft(
      "dialog",
      'import { a } from "../../lib/a";\nimport { X as L } from "../../ui/label";\nimport { X as C } from "./card";\nimport { X as D } from "~/components/ui-draft/card";\nexport const X = [a, L, C, D];\n',
    );
    write(
      `${DRAFT}/dialog.css`,
      '@reference "../../app.css";\n@import "tailwindcss";\n.a { background: url("../../a.png"); }\n',
    );
    write(`${DRAFT}/shared.png`, "");
    write(
      `${DRAFT}/card.css`,
      ".a { background: url(../../a.png); mask: url(shared.png); }\n",
    );
    write(
      `${DRAFT}/card.icon.ts`,
      'export const icon = new URL("../../a.png", import.meta.url);\n',
    );
    await promote(["dialog", "card"]);
    expect(read("src/ui/card.css")).toBe(
      ".a { background: url(../a.png); mask: url(../components/ui-draft/shared.png); }\n",
    );
    expect(read("src/ui/card.icon.ts")).toBe(
      'export const icon = new URL("../a.png", import.meta.url);\n',
    );
    expect(read("src/ui/dialog.tsx")).toBe(
      'import { a } from "../lib/a";\nimport { X as L } from "./label";\nimport { X as C } from "./card";\nimport { X as D } from "~/ui/card";\nexport const X = [a, L, C, D];\n',
    );
    expect(read("src/ui/dialog.css")).toBe(
      '@reference "../app.css";\n@import "tailwindcss";\n.a { background: url("../a.png"); }\n',
    );
  });

  it("keeps the imports in Sass and Less, also to and from other files", async () => {
    configure("src/ui", "~/ui");
    draft("card");
    write(
      `${DRAFT}/card.module.scss`,
      `@use "../../styles/tones" as t;
@use "shared";
@use './parts';
@import "card.vars", "./card.vars.scss", "~/components/ui-draft/card.vars";
@import "../../themes/#{$name}";
@use "sass:math";
// @use "shared";
.a { background: url("../../a.png"), url(shared.png#b), url("#{$name}/b.png"); }
`,
    );
    write(`${DRAFT}/shared.png`, "");
    write(`${DRAFT}/card.vars.scss`, "");
    write(`${DRAFT}/_shared.scss`, "");
    write(`${DRAFT}/parts/_index.scss`, "");
    write("src/styles/_tones.scss", "");
    write(`${DRAFT}/card.print.sass`, "@import ../../styles/tones, shared\n");
    write(`${DRAFT}/card.less`, '@import (reference) "shared-less";\n');
    write(`${DRAFT}/shared-less.less`, "");
    // These two stay where they are.
    write(`${DRAFT}/dialog.scss`, '@use "card.vars" as *;\n');
    write("src/page.less", '@import "components/ui-draft/card";\n');
    const result = await promote("card");
    expect(result).toMatchObject({ ok: true, diagnostics: [] });
    expect(exists("src/ui/parts/_index.scss")).toBe(true);
    expect(exists("src/ui/_shared.scss")).toBe(true);
    expect(exists("src/ui/shared-less.less")).toBe(true);
    expect(read("src/ui/card.module.scss")).toBe(
      `@use "../styles/tones" as t;
@use "shared";
@use './parts';
@import "card.vars", "./card.vars.scss", "~/ui/card.vars";
@import "../../themes/#{$name}";
@use "sass:math";
// @use "shared";
.a { background: url("../a.png"), url(../components/ui-draft/shared.png#b), url("#{$name}/b.png"); }
`,
    );
    expect(read("src/ui/card.print.sass")).toBe(
      "@import ../styles/tones, shared\n",
    );
    expect(read("src/ui/card.less")).toBe(
      '@import (reference) "shared-less";\n',
    );
    expect(read(`${DRAFT}/dialog.scss`)).toBe(
      '@use "../../ui/card.vars" as *;\n',
    );
    expect(read("src/page.less")).toBe('@import "./ui/card";\n');
    expect(result.updated).toEqual([`${DRAFT}/dialog.scss`, "src/page.less"]);
  });

  it("keeps a path in Sass with spaces, escapes or percent codes", async () => {
    configure("src/ui", "~/ui");
    draft("card");
    write(
      `${DRAFT}/card.module.scss`,
      `@use "my dep" as a;
@use "my%20dep" as b;
.a { background: url("../../a (1).png"), url(../../a\\ \\(1\\).png), url("./gone\\ .png"); }
.b { background: url("card.a b.png"), url(card.a\\ b.png); }
`,
    );
    write(`${DRAFT}/card.a b.png`, "");
    write(`${DRAFT}/_my dep.scss`, "");
    await promote("card");
    expect(exists("src/ui/_my dep.scss")).toBe(true);
    expect(read("src/ui/card.module.scss")).toBe(
      `@use "my dep" as a;
@use "my%20dep" as b;
.a { background: url("../a (1).png"), url(../a%20%281%29.png), url("../components/ui-draft/gone%20.png"); }
.b { background: url("card.a b.png"), url(card.a\\ b.png); }
`,
    );
  });

  it("changes only a text that is an import in Sass", async () => {
    configure("src/ui", "~/ui");
    draft("card");
    write(
      `${DRAFT}/card.module.scss`,
      `@use "lib";
@import "only";
@mixin load-css($a) { content: $a; }
.a { @include load-css("shared"); @include lib.load-css("shared"); }
`,
    );
    for (const file of ["_lib.scss", "_only.import.scss", "_shared.scss"])
      write(`${DRAFT}/${file}`, "");
    await promote("card");
    expect(exists("src/ui/_lib.scss")).toBe(true);
    expect(exists("src/ui/_only.import.scss")).toBe(true);
    expect(exists(`${DRAFT}/_shared.scss`)).toBe(true);
    expect(read("src/ui/card.module.scss")).toBe(
      `@use "lib";
@import "only";
@mixin load-css($a) { content: $a; }
.a { @include load-css("shared"); @include lib.load-css("shared"); }
`,
    );
  });

  it("never creates ui/index.ts", async () => {
    draft("button");
    await promote("button");
    expect(exists(`${UI}/index.ts`)).toBe(false);
  });

  it.each([
    [
      'export * from "./alert";\nexport * from "./dialog";\n',
      'export * from "./alert";\nexport * from "./button";\nexport * from "./card";\nexport * from "./dialog";\n',
    ],
    ["", 'export * from "./button";\nexport * from "./card";\n'],
    [
      '// Approved components\nexport * from "./alert"',
      '// Approved components\nexport * from "./alert"\nexport * from "./button";\nexport * from "./card";\n',
    ],
    [
      'export * from "./button";\r\nexport * from "./dialog";\r\n',
      'export * from "./button";\r\nexport * from "./card";\r\nexport * from "./dialog";\r\n',
    ],
    [
      'export * from "../ui-draft/button";\nexport { X } from "./card";\n',
      'export * from "./button";\nexport { X } from "./card";\n',
    ],
  ])("adds sorted exports to ui/index.ts: %j", async (before, after) => {
    write(`${UI}/index.ts`, before);
    draft("button");
    draft("card");
    const result = await promote(["card", "button"]);
    expect(read(`${UI}/index.ts`)).toBe(after);
    expect(result.updated).toEqual([`${UI}/index.ts`]);
  });

  it("plans without writing or running a command", async () => {
    draft("button");
    draft("dialog", 'import "./button";\nexport const X = 1;\n');
    write(`${UI}/index.ts`, "");
    const before = readTree();
    const runCommand = vi.fn<RunCommand>(() => OK);
    const result = await promote("button", { dryRun: true }, { runCommand });
    expect(result).toMatchObject({
      ok: true,
      exitCode: 0,
      moved: [
        {
          from: `${DRAFT}/button.stories.tsx`,
          to: `${UI}/button.stories.tsx`,
        },
        { from: `${DRAFT}/button.tsx`, to: `${UI}/button.tsx` },
      ],
      updated: [`${DRAFT}/dialog.tsx`, `${UI}/index.ts`],
      diagnostics: [],
    });
    expect(runCommand).not.toHaveBeenCalled();
    expect(readTree()).toEqual(before);
  });
});

describe("the approval file of a promotion without a review", () => {
  const FILE = "design-approvals/components-ui-button.json";
  const STORY = `${UI}/button.stories.tsx`;
  const parse = (path = FILE) => {
    const found = parseApproval(read(path), basename(path, ".json"));
    if (!found.ok) throw new Error(found.reason);
    return found.approval;
  };

  it("says that nobody reviewed it, and has the hashes of the files", async () => {
    draft("button");
    const result = await promote("button");
    expect(result.created).toEqual([FILE]);
    expect(result.nextSteps).toEqual([
      `Open a pull request with this change. The move and its review are the approval record. ${FILE} says that nobody reviewed button in the studio. To review it there, run "pnpm exec design-kit review".`,
    ]);
    const { approvedAt, files, ...rest } = parse();
    expect(rest).toEqual({
      ...{ schemaVersion: 1, item: "components-ui-button", name: "button" },
      ...{ proposedBy: "Ada", reviewed: false, storyFile: STORY },
      ...{ decisions: [], variations: [], waived: [] },
      devices: mergeDevices(),
    });
    expect(Math.abs(Date.now() - Date.parse(approvedAt))).toBeLessThan(60_000);
    expect(files).toMatchObject({
      [STORY]: sha256(read(STORY)),
      [`${UI}/button.tsx`]: sha256(read(`${UI}/button.tsx`)),
    });
    expect(await check(read(FILE), { parser: "json" })).toBe(true);
  });

  it("writes one for each component", async () => {
    draft("icon");
    draft("button", 'import "./icon";\nexport const X = 1;\n');
    const result = await promote("button", { withDeps: true });
    expect(result.created).toEqual([
      FILE,
      "design-approvals/components-ui-icon.json",
    ]);
    expect(Object.keys(parse().files)).toContain(`${UI}/icon.tsx`);
    expect(result.nextSteps[0]).toContain(
      "say that nobody reviewed button and icon in the studio. To review them there,",
    );
  });

  it.each([
    ["without a name", { ...OK, status: 1 }],
    ["with an email address", { ...OK, stdout: "ada@example.invalid\n" }],
    ["without Git", { ...OK, status: null, error: new Error("ENOENT") }],
  ])("still promotes %s", async (_, output) => {
    gitName = output;
    draft("button");
    expect((await promote("button")).ok).toBe(true);
    expect(parse().proposedBy).toBe("Unknown");
  });

  it("lists the file in a dry run, and writes nothing", async () => {
    draft("button");
    const before = readTree();
    const result = await promote("button", { dryRun: true });
    expect(result.created).toEqual([FILE]);
    expect(readTree()).toEqual(before);
  });

  it("leaves a component that is in the folder already as it is", async () => {
    write(`${UI}/button.tsx`, "");
    expect((await promote("button")).created).toEqual([]);
    expect(exists(FILE)).toBe(false);
  });

  it("keeps an approval, also under another id or without its story", async () => {
    draft("button");
    const approval = {
      ...{ schemaVersion: 1, name: "Button", proposedBy: "Grace" },
      approvedAt: "2026-12-26T00:00:00.000Z",
      ...{ decisions: [], variations: [], waived: [] },
      ...{ devices: mergeDevices(), files: { [STORY]: sha256("old") } },
    };
    const first = "design-approvals/ui-button.json";
    for (const more of [{ storyFile: STORY }, {}]) {
      const text = JSON.stringify({ ...approval, item: "ui-button", ...more });
      write(first, text);
      const result = await promote("button", { dryRun: true });
      expect(result.created).toEqual([]);
    }
    const text = read(first);
    expect(await promote("button")).toMatchObject({ ok: true, created: [] });
    expect(read(first)).toBe(text);
    expect(exists(FILE)).toBe(false);
  });

  it("keeps a damaged file with the same name", async () => {
    draft("button");
    write(FILE, "{");
    expect(await promote("button")).toMatchObject({ ok: true, created: [] });
    expect(read(FILE)).toBe("{");
  });

  it("writes the file of an earlier promotion again", async () => {
    draft("button");
    await promote("button");
    const old = { ...parse(), item: "ui-button", proposedBy: "Grace" };
    rmSync(join(dir, FILE));
    write("design-approvals/ui-button.json", old);
    // Somebody makes the component a draft again.
    rmSync(join(dir, UI), { recursive: true });
    draft("button", "export const X = 2;\n");
    const result = await promote("button");
    expect(result.created).toEqual([]);
    expect(result.updated).toEqual(["design-approvals/ui-button.json"]);
    expect(exists(FILE)).toBe(false);
    const { proposedBy, files } = parse("design-approvals/ui-button.json");
    expect(proposedBy).toBe("Ada");
    expect(files[`${UI}/button.tsx`]).toBe(sha256(read(`${UI}/button.tsx`)));
  });

  it("leaves the file to Approve", async () => {
    draft("button");
    const result = await promote("button", {}, { isReviewed: true });
    expect(result).toMatchObject({ ok: true, created: [] });
    expect(result.nextSteps[0]).not.toContain("studio");
    expect(exists("design-approvals")).toBe(false);
  });
});

describe("design-review.json", () => {
  const designs = (id: string) => ({
    schemaVersion: 1,
    designs: [{ id: "round", name: "Round" }],
    items: [],
    decisions: [
      { id: "shape", name: "Shape", items: [id], options: { round: "A pill" } },
    ],
  });

  it.each([
    ["ui-draft-button", "ui-button"],
    ["components-ui-draft-button", "components-ui-button"],
  ])("warns when it names %s", async (id, next) => {
    draft("button");
    write("design-review.json", designs(id));
    const before = read("design-review.json");
    for (const dryRun of [true, false]) {
      const { ok, diagnostics } = await promote("button", { dryRun });
      expect(ok).toBe(true);
      expect(diagnostics).toEqual([
        {
          id: "promote.design-id",
          severity: "warning",
          message: `design-review.json names "${id}", which looks like the Storybook id of the draft. After the move the id is probably "${next}", and then the designs and decisions for the old id do not apply.`,
          file: "design-review.json",
          fix: `Look up the new id in Storybook, and replace "${id}" with it.`,
        },
      ]);
    }
    expect(read("design-review.json")).toBe(before);
  });

  it.each(["button", "ui-button", "ui-draft-button-group"])(
    "says nothing about %s",
    async (id) => {
      draft("button");
      write("design-review.json", designs(id));
      expect((await promote("button")).diagnostics).toEqual([]);
    },
  );

  it("says nothing about an id that the move does not change", async () => {
    write("design-kit.json", {
      ...readDesignKitConfig(dir),
      paths: {
        ...DEFAULT_PATHS,
        draft: "src/components",
        theme: "src/app.css",
      },
    });
    write("src/components/button.tsx", "export const X = () => null;\n");
    write("src/components/button.stories.tsx", story("button"));
    write("design-review.json", designs("button"));
    const { ok, diagnostics } = await promote("button");
    expect({ ok, diagnostics }).toEqual({ ok: true, diagnostics: [] });
  });
});

describe("storyCoverage.exclude", () => {
  const entry = (name: string, folder = UI) => `${folder}/${name}.tsx`;
  /** A config whose text has a `storyCoverage` key with the given value. */
  const writeCoverage = (coverage: string) => {
    const base = JSON.stringify(
      {
        schemaVersion: 1,
        kitVersion: "0.1.0",
        framework: "vite",
        paths: { ...DEFAULT_PATHS, theme: "src/app.css" },
      },
      null,
      2,
    );
    const text = base.replace(
      '  "framework"',
      `  // Keep this comment.\n  "storyCoverage": ${coverage},\n  "framework"`,
    );
    write("design-kit.json", text);
    return text;
  };

  it("removes each promoted component, and reports the file", async () => {
    draft("label");
    draft("button", 'import "./label";\nexport const X = 1;\n');
    write(entry("tabs"), "export const X = 1;\n");
    const before = writeCoverage(
      `{\n    "exclude": [\n      "${entry("button")}",\n      "${entry("tabs")}",\n      "${entry("label")}"\n    ]\n  }`,
    );
    const plan = await promote("button", { withDeps: true, dryRun: true });
    expect(plan.updated).toEqual(["design-kit.json"]);
    expect(read("design-kit.json")).toBe(before);

    const result = await promote("button", { withDeps: true });
    expect(result).toMatchObject({ ok: true, updated: ["design-kit.json"] });
    expect(read("design-kit.json")).toBe(
      before.replace(/\[[^\]]*\]/, `["${entry("tabs")}"]`),
    );
    expect(checkStoryCoverage({ rootDir: dir }).failures).toEqual([]);
  });

  it.each([1, 2, 3])(
    "leaves %i entries in the format of Prettier, and keeps comments",
    async (count) => {
      const kept = ["a", "b", "c"].slice(0, count).map((name) => entry(name));
      draft("button");
      const before = writeCoverage(
        `{\n    "exclude": [\n${[entry("button"), ...kept]
          .map((file) => `      "${file}"`)
          .join(",\n")}\n    ]\n  }`,
      );
      const isFormatted = (text: string) =>
        check(text, { filepath: "design-kit.json" });
      write("design-kit.json", `${before}\n`);
      expect((await promote("button")).exitCode).toBe(0);
      const text = read("design-kit.json");
      expect(readDesignKitConfig(dir).storyCoverage?.exclude).toEqual(kept);
      expect(text).toContain("  // Keep this comment.\n");
      expect(await isFormatted(text)).toBe(true);
    },
  );

  it("removes the key with the last entry", async () => {
    draft("button");
    const before = writeCoverage(`{ "exclude": ["${entry("button")}"] }`);
    await promote("button");
    expect(read("design-kit.json")).toBe(
      before.replace(/ {2}"storyCoverage".*\n/, ""),
    );
    expect(readDesignKitConfig(dir).storyCoverage).toBeUndefined();
  });

  it("removes a key at the end of the file, and keeps the other comments", async () => {
    draft("button");
    // "paths" is the last key, so its closing brace gets the comment.
    const base = read("design-kit.json").replace(
      /\n {2}\}\n\}\n$/,
      "\n  } // Folders.\n}\n",
    );
    expect(base).toContain("// Folders.");
    const text = base.replace(
      "  } // Folders.\n",
      `  }, // Folders.\n  // Baseline.\n  "storyCoverage": {\n    "exclude": [\n      "${entry("button")}"\n    ]\n  }\n`,
    );
    write("design-kit.json", text);
    expect((await promote("button")).exitCode).toBe(0);
    expect(read("design-kit.json")).toBe(
      base.replace("// Folders.\n", "// Folders.\n  // Baseline.\n"),
    );
  });

  const [a, b, c] = ["button", "card", "tabs"].map((name) => entry(name));
  it.each([
    ["the first of one line", "button", `["${a}", "${b}"]`, `["${b}"]`],
    ["the last of one line", "card", `["${a}", "${b}"]`, `["${a}"]`],
    [
      "the middle of one line",
      "card",
      `["${a}", "${b}", "${c}"]`,
      `["${a}", "${c}"]`,
    ],
    ["an entry before a comma", "card", `["${a}", "${b}",]`, `["${a}", ]`],
    [
      "an entry between comments",
      "card",
      `[\n  // First.\n  "${a}", // A.\n  "${b}", // B.\n  "${c}" // C.\n]`,
      `[\n  // First.\n  "${a}", // A.\n  "${c}" // C.\n]`,
    ],
    [
      "the last entry after a comment",
      "card",
      `[\n  "${a}", // A, the first.\n  "${b}" // B.\n]`,
      `[\n  "${a}" // A, the first.\n]`,
    ],
    [
      "a path in another spelling",
      "card",
      `["${a}", "./${b}", "${entry("card", DRAFT)}"]`,
      `["${a}"]`,
    ],
    [
      "an entry with a block comment before its comma",
      "button",
      `["${a}" /* note */, "${c}"]`,
      `["${c}"]`,
    ],
    [
      "an entry whose comma is on the next line",
      "button",
      `["${a}"\n, "${c}"]`,
      `["${c}"]`,
    ],
    [
      "the last entry below a line comment",
      "button",
      `["${c}", // tabs\n "${a}"]`,
      `["${c}" // tabs\n]`,
    ],
    [
      "an entry with a line comment before its comma",
      "button",
      `["${a}" // note\n, "${c}"]`,
      `["${c}"]`,
    ],
    [
      "an entry with a line comment after its comma",
      "button",
      `["${a}", // note\n "${c}"]`,
      `["${c}"]`,
    ],
    [
      "the last entry with a block comment",
      "button",
      `["${c}", "${a}" /* note */]`,
      `["${c}"]`,
    ],
    [
      "an entry before the comment of the next entry",
      "button",
      `["${a}", /* tabs */ "${c}"]`,
      `[/* tabs */ "${c}"]`,
    ],
    [
      "an entry, and keeps a comment on the line before its comma",
      "button",
      `["${a}"\n// tabs\n, "${c}"]`,
      `[\n// tabs\n"${c}"]`,
    ],
    [
      "the last entry after a line comment and a comma",
      "button",
      `["${c}" // tabs\n, "${a}"]`,
      `["${c}" // tabs\n]`,
    ],
    [
      "the middle of a list with leading commas",
      "button",
      `[\n  "${c}"\n  , "${a}"\n  , "${b}"\n]`,
      `[\n  "${c}"\n  , "${b}"\n]`,
    ],
    [
      "the end of a list with leading commas",
      "button",
      `[\n  "${c}"\n  , "${a}"\n]`,
      `["${c}"]`,
    ],
  ])("removes %s", async (_, name, list, expected) => {
    for (const eol of ["\n", "\r\n"]) {
      draft(name);
      const before = writeCoverage(`{ "exclude": ${list} }`);
      write("design-kit.json", before.replaceAll("\n", eol));
      expect((await promote(name)).exitCode).toBe(0);
      expect(read("design-kit.json")).toBe(
        before.replace(list, () => expected).replaceAll("\n", eol),
      );
      expect(() => readDesignKitConfig(dir)).not.toThrow();
      rmSync(join(dir, UI), { recursive: true });
    }
  });

  it.each([
    [
      "before its comma",
      `{ "exclude": ["${a}"] } /* baseline */`,
      '{ "exclude": [] } /* baseline */',
    ],
    [
      "above the list",
      `{\n    // Each entry needs a ticket.\n    "exclude": [\n      "${a}"\n    ]\n  }`,
      '{\n    // Each entry needs a ticket.\n    "exclude": []\n  }',
    ],
    [
      "in the list",
      `{\n    "exclude": [\n      // Each entry needs a ticket.\n      "${a}" // The button.\n    ]\n  }`,
      '{\n    "exclude": [\n      // Each entry needs a ticket.\n    ]\n  }',
    ],
  ])("keeps an empty list with a comment %s", async (_, coverage, expected) => {
    draft("button");
    const before = writeCoverage(coverage);
    expect((await promote("button")).exitCode).toBe(0);
    expect(read("design-kit.json")).toBe(before.replace(coverage, expected));
    expect(readDesignKitConfig(dir).storyCoverage).toEqual({ exclude: [] });
  });

  it("keeps the line break of a comment before the last key", async () => {
    draft("button");
    const base = read("design-kit.json").trimEnd().slice(0, -2);
    write(
      "design-kit.json",
      `${base}, // Folders.\n  "storyCoverage": { "exclude": ["${a}"] }}\n`,
    );
    expect((await promote("button")).exitCode).toBe(0);
    expect(read("design-kit.json")).toBe(`${base} // Folders.\n}\n`);
    expect(readDesignKitConfig(dir).storyCoverage).toBeUndefined();
  });

  it.each([
    ["does not parse", '{ "schemaVersion": 1, ', "CloseBraceExpected"],
    ["breaks the schema", '{ "schemaVersion": 1 }', "paths is missing."],
  ])("changes nothing when the new config %s", async (_, text, reason) => {
    draft("button");
    writeCoverage(`{ "exclude": ["${a}", "${c}"] }`);
    fault.editedJson = text;
    const run = vi.fn<RunCommand>(() => OK);
    for (const dryRun of [false, true]) {
      const result = await expectRefusal(
        () => promote("button", { dryRun }, { runCommand: run }),
        1,
        ["promote.failed"],
      );
      expect(result.diagnostics[0]).toMatchObject({
        file: "design-kit.json",
        message: expect.stringContaining(reason),
      });
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("leaves the file alone when no entry is promoted", async () => {
    draft("button");
    writeCoverage(
      `{ "exclude": ["${entry("button-group")}", "src/x/button.tsx"] }`,
    );
    const before = read("design-kit.json");
    expect((await promote("button")).updated).toEqual([]);
    expect(read("design-kit.json")).toBe(before);
  });

  it("restores the entry when a check fails", async () => {
    draft("button");
    writeCoverage(`{ "exclude": ["${entry("button")}"] }`);
    await expectRefusal(
      () =>
        promote(
          "button",
          {},
          {
            runCommand: () => {
              expect(read("design-kit.json")).not.toContain("storyCoverage");
              return { ...OK, status: 1 };
            },
          },
        ),
      1,
      ["promote.checks-failed"],
    );
  });
});

describe("addExclude", () => {
  const file = "src/components/ui/button.tsx";
  const long = ["a", "b"].map((name) => `src/components/ui/${name}-card.tsx`);
  it.each<[string, string]>([
    ["no list", '{\n  "schemaVersion": 1\n}\n'],
    [
      "an empty list",
      '{\n  "storyCoverage": { "exclude": [] },\n  "schemaVersion": 1\n}\n',
    ],
    [
      "a list on one line",
      '{\n  "storyCoverage": {\n    "exclude": ["src/components/ui/a.tsx"]\n  }\n}\n',
    ],
    [
      "a list that gets too long for one line",
      `{\n  "storyCoverage": {\n    "exclude": ["${long[0]}"]\n  }\n}\n`,
    ],
    [
      "a list with one entry on each line",
      `{\n  "storyCoverage": {\n    "exclude": [\n      "${long[0]}",\n      "${long[1]}"\n    ]\n  }\n}\n`,
    ],
    [
      "a list with a comment",
      `{\n  "storyCoverage": {\n    "exclude": [\n      // From before the studio.\n      "${long[0]}" // Old\n    ]\n  }\n}\n`,
    ],
  ])("adds an entry to %s", async (_, text) => {
    const listed = (json: string) =>
      (
        parseJsonc(json) as {
          storyCoverage?: { exclude?: string[] };
        }
      ).storyCoverage?.exclude ?? [];
    const next = addExclude(text, file);
    expect(listed(next)).toEqual([...listed(text), file]);
    expect(await check(next, { filepath: "design-kit.json" })).toBe(true);
    for (const comment of text.match(/\/\/.*/g) ?? [])
      expect(next).toContain(comment);
    expect(addExclude(next, file)).toBe(next);
    expect(listed(removeExcludes(next, [file]))).toEqual(listed(text));
  });
});

describe("a ui component in storyCoverage.exclude", () => {
  const BUTTON = `${UI}/button.tsx`;
  const STORY = `${UI}/button.stories.tsx`;

  function exclude(...entries: string[]): void {
    write("design-kit.json", {
      ...(JSON.parse(read("design-kit.json")) as object),
      storyCoverage: { exclude: entries },
    });
  }

  beforeEach(() => {
    write(BUTTON, "export const X = () => null;\n");
    write(STORY, story("button"));
    write(`${UI}/tabs.tsx`, "export const X = 1;\n");
    exclude(BUTTON, `${UI}/tabs.tsx`);
  });

  it("sets the agreed tag and removes the entry without moving a file", async () => {
    write(`${UI}/index.ts`, 'export * from "./tabs";\n');
    write(`${UI}/button.test.tsx`, "");
    const before = readTree();
    const runCommand = vi.fn<RunCommand>(() => {
      expect(read(STORY)).toContain('"agreed"');
      return OK;
    });
    const result = await promote("button", {}, { runCommand });
    expect(result).toMatchObject({
      ok: true,
      exitCode: 0,
      moved: [],
      created: ["design-approvals/components-ui-button.json"],
      deleted: [],
      skipped: [],
      updated: ["design-kit.json", STORY],
      diagnostics: [],
      nextSteps: [expect.stringContaining("The new status tag and its review")],
    });
    expect(
      runCommand.mock.calls.map(([, args]) => args.slice(2).join(" ")),
    ).toEqual([
      `eslint ${STORY} ${UI}/button.test.tsx ${BUTTON}`,
      `storybook tools test run ${STORY}`,
    ]);
    expect(readDesignKitConfig(dir).storyCoverage).toEqual({
      exclude: [`${UI}/tabs.tsx`],
    });
    const record = "design-approvals/components-ui-button.json";
    expect(readTree()).toEqual({
      ...before,
      [join(dir, "design-approvals")]: "",
      [join(dir, record)]: read(record),
      [join(dir, "design-kit.json")]: read("design-kit.json"),
      [join(dir, STORY)]: story("button", '"autodocs", "agreed"'),
    });
    expect(checkStoryCoverage({ rootDir: dir }).failures).toEqual([]);

    // The component is approved now, so a second run skips it.
    expect((await promote("button")).skipped).toEqual([
      { path: BUTTON, reason: "already-approved" },
    ]);
  });

  it("finds an entry in another spelling, and keeps comments", async () => {
    const config = read("design-kit.json").replace(
      `      "${BUTTON}",\n`,
      `      "./${BUTTON}", // Button.\n      // Tabs.\n`,
    );
    expect(config).toContain("// Tabs.");
    write("design-kit.json", config);
    expect((await promote("button")).exitCode).toBe(0);
    expect(read("design-kit.json")).toBe(
      config.replace(`      "./${BUTTON}", // Button.\n`, ""),
    );
  });

  it("plans without writing or running a command", async () => {
    const before = readTree();
    const runCommand = vi.fn<RunCommand>(() => OK);
    const result = await promote("button", { dryRun: true }, { runCommand });
    expect(result).toMatchObject({
      ok: true,
      moved: [],
      updated: ["design-kit.json", STORY],
    });
    expect(runCommand).not.toHaveBeenCalled();
    expect(readTree()).toEqual(before);
  });

  it("skips the checks and warns with --skip-checks", async () => {
    const runCommand = vi.fn<RunCommand>(() => OK);
    const result = await promote(
      "button",
      { skipChecks: true },
      { runCommand },
    );
    expect(result.ok).toBe(true);
    expect(ids(result)).toEqual(["promote.checks-skipped"]);
    expect(runCommand).not.toHaveBeenCalled();
    expect(read(STORY)).toContain('"agreed"');
  });

  it("exits 4 without a story", async () => {
    rmSync(join(dir, STORY));
    const result = await expectRefusal(() => promote("button"), 4, [
      "promote.missing-story",
    ]);
    expect(result.diagnostics[0]).toMatchObject({
      file: STORY,
      fix: expect.stringContaining("pnpm exec design-kit add button"),
    });
  });

  it("approves a .stories.ts file", async () => {
    const file = `${UI}/button.stories.ts`;
    rmSync(join(dir, STORY));
    write(file, story("button"));
    const runCommand = vi.fn<RunCommand>(() => OK);
    const result = await promote("button", {}, { runCommand });
    expect(result).toMatchObject({
      ok: true,
      exitCode: 0,
      updated: ["design-kit.json", file],
    });
    expect(read(file)).toBe(story("button", '"autodocs", "agreed"'));
    expect(exists(STORY)).toBe(false);
    expect(runCommand.mock.calls[1]?.[1].at(-1)).toBe(file);
    expect(checkStoryCoverage({ rootDir: dir }).failures).toEqual([]);
  });

  it("exits 4 for two story files", async () => {
    write(`${UI}/button.stories.ts`, story("button"));
    await expectRefusal(() => promote("button"), 4, [
      "promote.duplicate-story",
    ]);
  });

  it.each(["Button", "my_button"])(
    "adopts the file name %s with the commands that it names",
    async (name) => {
      rmSync(join(dir, UI), { recursive: true });
      const file = `${UI}/${name}.tsx`;
      write(file, "export default () => null;\n");
      write("src/app.css", "");
      exclude(file);
      const refused = await expectRefusal(() => promote(name), 4, [
        "promote.missing-story",
      ]);
      expect(refused.diagnostics[0]?.fix).toBe(
        `Run "pnpm exec design-kit add ${name}".`,
      );

      const added = await runAdd(
        {
          cwd: dir,
          components: [name],
          yes: true,
          json: true,
          dryRun: false,
          withStoryDeps: false,
          stories: true,
        },
        { log: () => {} },
      );
      const storyFile = `${UI}/${name}.stories.tsx`;
      expect(added).toMatchObject({ exitCode: 0, created: [storyFile] });
      await expectRefusal(() => promote(name), 4, ["promote.fallback-story"]);

      write(storyFile, story(name));
      expect((await promote(name)).exitCode).toBe(0);
      expect(readDesignKitConfig(dir).storyCoverage).toBeUndefined();
    },
  );

  it("exits 4 for the fallback story", async () => {
    write(STORY, renderFallbackStory("button.tsx", read(BUTTON))!);
    await expectRefusal(() => promote("button"), 4, ["promote.fallback-story"]);
  });

  it("exits 4 when the story is agreed already", async () => {
    write(STORY, story("button", '"agreed"'));
    const result = await expectRefusal(() => promote("button"), 4, [
      "promote.already-approved",
    ]);
    expect(result.diagnostics[0]?.fix).toContain(
      `remove ${BUTTON} from storyCoverage.exclude`,
    );
  });

  it.each([
    ['"autodocs"', "It has none"],
    ['"open"', 'It has "open"'],
    ['"proposed", "agreed"', 'It has "proposed", "agreed"'],
    ["...getTags()", "cannot be read"],
  ])("exits 1 for the tags %s, as for a draft", async (tags, message) => {
    write(STORY, story("button", tags));
    const result = await expectRefusal(() => promote("button"), 1, [
      "promote.not-proposed",
    ]);
    expect(result.diagnostics[0]?.message).toContain(message);
  });

  it("exits 1 for a story with an open question", async () => {
    write(
      STORY,
      story(
        "button",
        undefined,
        'export const OnMobile = meta.story({ tags: ["open"] });\n',
      ),
    );
    await expectRefusal(() => promote("button"), 1, ["promote.open-question"]);
  });

  it("exits 4 when a draft has the same name", async () => {
    draft("button");
    const result = await expectRefusal(() => promote("button"), 4, [
      "promote.target-exists",
      "promote.target-exists",
    ]);
    expect(result.diagnostics.map(({ file }) => file)).toEqual([STORY, BUTTON]);
  });

  it("skips a component that is not in the list", async () => {
    exclude(`${UI}/tabs.tsx`);
    const before = readTree();
    expect(await promote("button")).toMatchObject({
      ok: true,
      updated: [],
      skipped: [{ path: BUTTON, reason: "already-approved" }],
    });
    expect(readTree()).toEqual(before);
  });

  it.each([
    ["component", BUTTON, "export const X = 1;\n"],
    ["story", STORY, story("button")],
    ["MDX page", `${UI}/button.docs.mdx`, "\n# Button\n"],
  ])("refuses a draft that the %s imports", async (_, file, content) => {
    draft("label");
    write(file, `import { X as L } from "../ui-draft/label";\n${content}`);
    const result = await expectRefusal(() => promote("button"), 1, [
      "promote.draft-dependency",
    ]);
    expect(result.diagnostics[0]).toMatchObject({
      file,
      fix: expect.stringContaining("promote button --with-deps"),
    });
  });

  it("moves the imported drafts with --with-deps", async () => {
    draft("icon");
    draft("label", 'import "./icon";\nexport const X = 1;\n');
    write(`${UI}/index.ts`, "");
    write(
      BUTTON,
      'import "~/components/ui-draft/label";\nexport const X = 1;\n',
    );
    write(STORY, `import "../ui-draft/label";\n${story("button")}`);
    const runCommand = vi.fn<RunCommand>(() => OK);
    const result = await promote("button", { withDeps: true }, { runCommand });
    expect(result).toMatchObject({
      ok: true,
      updated: ["design-kit.json", STORY, BUTTON, `${UI}/index.ts`],
      nextSteps: [expect.stringContaining("The move and its review")],
    });
    expect(result.moved.map(({ to }) => to)).toEqual(
      ["label", "icon"].flatMap((name) => [
        `${UI}/${name}.stories.tsx`,
        `${UI}/${name}.tsx`,
      ]),
    );
    expect(read(BUTTON)).toContain('"~/components/ui/label"');
    // The story gets both the new import and the new tag.
    expect(read(STORY)).toBe(
      `import "./label";\n${story("button", '"autodocs", "agreed"')}`,
    );
    // Only the drafts are new in the folder.
    expect(read(`${UI}/index.ts`)).toBe(
      'export * from "./icon";\nexport * from "./label";\n',
    );
    expect(runCommand.mock.calls[1]?.[1].slice(-3)).toEqual([
      `${UI}/label.stories.tsx`,
      `${UI}/icon.stories.tsx`,
      STORY,
    ]);
    expect(checkStoryCoverage({ rootDir: dir }).failures).toEqual([]);
  });

  it("checks the drafts that --with-deps adds", async () => {
    draft("label");
    rmSync(join(dir, DRAFT, "label.stories.tsx"));
    write(BUTTON, 'import "../ui-draft/label";\nexport const X = 1;\n');
    await expectRefusal(() => promote("button", { withDeps: true }), 1, [
      "promote.no-story",
    ]);
  });

  it("promotes a draft in the same run", async () => {
    draft("card");
    const result = await promote(["button", "card"]);
    expect(result.moved.map(({ to }) => to)).toEqual([
      `${UI}/card.stories.tsx`,
      `${UI}/card.tsx`,
    ]);
    expect(result.updated).toEqual(["design-kit.json", STORY]);
  });

  it.each(["eslint", "storybook"])(
    "restores the tag, the entry, and the drafts when %s fails",
    async (tool) => {
      draft("label");
      write(BUTTON, 'import "../ui-draft/label";\nexport const X = 1;\n');
      await expectRefusal(
        () =>
          promote(
            "button",
            { withDeps: true },
            {
              runCommand: (_command, args) => {
                expect(read(STORY)).toContain('"agreed"');
                expect(read("design-kit.json")).not.toContain(BUTTON);
                expect(exists(`${UI}/label.tsx`)).toBe(true);
                return args.includes(tool) ? { ...OK, status: 1 } : OK;
              },
            },
          ),
        1,
        ["promote.checks-failed"],
      );
    },
  );

  it("restores every file when any write fails", async () => {
    const before = readTree();
    // The story, then design-kit.json.
    for (const failAt of [1, 2]) {
      let steps = 0;
      const beforeChange = () => {
        steps += 1;
        if (steps === failAt) throw new Error("disk full");
      };
      const result = await promote(
        "button",
        {},
        { transaction: { beforeChange } },
      );
      expect(ids(result)).toEqual(["promote.failed"]);
      expect(readTree()).toEqual(before);
    }
  });

  it("changes nothing when the new config is not valid", async () => {
    fault.editedJson = '{ "schemaVersion": 1 }';
    const runCommand = vi.fn<RunCommand>(() => OK);
    await expectRefusal(() => promote("button", {}, { runCommand }), 1, [
      "promote.failed",
    ]);
    expect(runCommand).not.toHaveBeenCalled();
  });
});

describe("checks", () => {
  it.each([
    ["npm@11.0.0", "npx --no --"],
    ["pnpm@12.21.0", "pnpm --config.verify-deps-before-run=false exec"],
    ["yarn@4.18.0", "yarn exec"],
    // `yarn storybook` would run the script. `--silent` keeps Yarn 1's banner
    // out of the output, and `--` keeps it from reading the flags.
    ["yarn@1.22.22", "yarn --silent exec --"],
    ["yarn@^1.22.22", "yarn --silent exec --"],
    ["bun@1.3.0", "bunx --no-install"],
  ])(
    "runs ESLint and the story tests with %s",
    async (packageManager, runner) => {
      write("package.json", { packageManager });
      draft("button");
      write(`${DRAFT}/button.css`, "");
      const runCommand = vi.fn<RunCommand>(() => {
        expect(exists(`${UI}/button.tsx`)).toBe(true);
        return OK;
      });
      await promote("button", {}, { runCommand });
      expect(
        runCommand.mock.calls.map(([command, args]) =>
          [command, ...args].join(" "),
        ),
      ).toEqual([
        `${runner} eslint ${UI}/button.stories.tsx ${UI}/button.tsx`,
        `${runner} storybook tools test run ${UI}/button.stories.tsx`,
      ]);
      expect(runCommand.mock.calls[0]?.[2]).toEqual({ cwd: dir });
    },
  );

  it.each([
    ["eslint", { ...OK, status: 1, stdout: "no-raw-colors" }],
    ["storybook", { ...OK, status: 1, stderr: "1 story failed" }],
    ["storybook", { ...OK, status: null, error: new Error("ENOENT") }],
    ["eslint", { ...OK, status: null, signal: "SIGTERM" as const }],
  ])("restores every file when %s fails with %j", async (tool, output) => {
    draft("button");
    draft("dialog", 'import "./button";\nexport const X = 1;\n');
    write("src/routes/index.tsx", 'import "~/components/ui-draft/button";\n');
    write(`${UI}/index.ts`, "");
    const result = await expectRefusal(
      () =>
        promote(
          "button",
          {},
          {
            runCommand: (_command, args) => (args.includes(tool) ? output : OK),
          },
        ),
      1,
      ["promote.checks-failed"],
    );
    expect(result.diagnostics[0]?.message).toContain(
      output.stdout || output.stderr || (output.error?.message ?? "SIGTERM"),
    );
  });

  it("keeps the edits that someone makes while ESLint runs", async () => {
    draft("button");
    write(`${UI}/old.tsx`, "export const Old = 1;\n");
    write("src/routes/index.tsx", 'import "~/components/ui-draft/button";\n');
    const result = await promote(
      "button",
      {},
      {
        runCommand: () => {
          write(`${UI}/old.tsx`, "// edited\n");
          write(`${UI}/new.tsx`, "// new\n");
          write("src/routes/index.tsx", "// edited\n");
          return { ...OK, status: 1 };
        },
      },
    );
    expect(ids(result)).toEqual(["promote.checks-failed", "promote.file-kept"]);
    expect(read(`${UI}/old.tsx`)).toBe("// edited\n");
    expect(read(`${UI}/new.tsx`)).toBe("// new\n");
    expect(read("src/routes/index.tsx")).toBe("// edited\n");
    expect(exists(`${UI}/button.tsx`)).toBe(false);
    expect(exists(`${DRAFT}/button.tsx`)).toBe(true);
    const { file, message } = result.diagnostics[1]!;
    expect(file).toBe("src/routes/index.tsx");
    expect(read(/is in (.+)\.$/.exec(message)![1]!)).toBe(
      'import "~/components/ui-draft/button";\n',
    );
  });

  it.each([
    ["a file that it updates", "src/routes/index.tsx"],
    ["a draft", `${DRAFT}/button.tsx`],
    ["the new path of a draft", `${UI}/button.tsx`],
  ])("changes nothing when someone saves %s meanwhile", async (_, path) => {
    draft("button");
    write("src/routes/index.tsx", 'import "~/components/ui-draft/button";\n');
    let saved: unknown;
    const result = await promote(
      "button",
      {},
      {
        beforeMove: async () => {
          write(path, "// saved now\n");
          // The folder of the lock is there only while the command runs.
          saved = Object.fromEntries(
            Object.entries(readTree()).filter(
              ([file]) => !file.includes(".design-kit"),
            ),
          );
        },
      },
    );
    expect(ids(result)).toEqual(["promote.files-changed"]);
    expect(result.diagnostics[0]?.message).toContain(`${path} changed while`);
    expect(readTree()).toEqual(saved);
  });

  describe("a module that the browser cannot load", () => {
    const STALE = {
      ...OK,
      status: 1,
      stderr:
        "TypeError: \u001b[31mFailed to fetch dynamically imported module\u001b[39m: http://localhost/x.js",
    };
    /** Returns one output per run of the tool, and OK for the other one. */
    const outputs = (tool: string, list: CommandOutput[]) => {
      const queue = [...list];
      return vi.fn<RunCommand>((_command, args) =>
        args.includes(tool) ? queue.shift()! : OK,
      );
    };
    const toolsOf = (run: ReturnType<typeof outputs>) =>
      run.mock.calls.map(([, args]) =>
        args.includes("eslint") ? "eslint" : "storybook",
      );

    it.each([
      ["a story", STALE],
      [
        "the test setup",
        {
          ...OK,
          status: 1,
          stdout: "Error: Failed to import test file /app/setup-file.js",
        },
      ],
    ])(
      "runs once more after %s did not load, and then passes",
      async (_, stale) => {
        draft("button");
        const runCommand = outputs("storybook", [stale, OK]);
        const log = vi.fn();
        const result = await promote("button", {}, { runCommand, log });
        expect(result).toMatchObject({ exitCode: 0, diagnostics: [] });
        expect(toolsOf(runCommand)).toEqual([
          "eslint",
          "storybook",
          "storybook",
        ]);
        expect(runCommand.mock.calls[2]).toEqual(runCommand.mock.calls[1]);
        expect(log).toHaveBeenLastCalledWith(
          expect.stringContaining("could not load a module"),
        );
      },
    );

    it.each([
      ["the same failure", STALE],
      ["another failure", { ...OK, status: 1, stdout: "1 story failed" }],
    ])("restores every file after %s in the second run", async (_, second) => {
      draft("button");
      const runCommand = outputs("storybook", [
        // Vitest may write the error to stdout.
        { ...STALE, stdout: STALE.stderr, stderr: "" },
        second,
        OK,
      ]);
      const { diagnostics } = await expectRefusal(
        () => promote("button", {}, { runCommand }),
        1,
        ["promote.checks-failed"],
      );
      expect(toolsOf(runCommand)).toEqual(["eslint", "storybook", "storybook"]);
      expect(diagnostics[0]?.message).toContain(
        second.stdout || "dynamically imported module",
      );
    });

    it.each([
      ["storybook", { ...OK, status: 1, stderr: "1 story failed" }, 2],
      ["eslint", STALE, 1],
    ])("does not run %s again for %j", async (tool, output, calls) => {
      draft("button");
      const runCommand = outputs(tool, [output, OK]);
      await expectRefusal(() => promote("button", {}, { runCommand }), 1, [
        "promote.checks-failed",
      ]);
      expect(runCommand).toHaveBeenCalledTimes(calls);
    });

    it("does not repeat a run that passes", async () => {
      draft("button");
      const runCommand = outputs("storybook", [{ ...STALE, status: 0 }, OK]);
      expect((await promote("button", {}, { runCommand })).exitCode).toBe(0);
      expect(runCommand).toHaveBeenCalledTimes(2);
    });
  });

  it("skips the checks and warns with --skip-checks", async () => {
    rmSync(join(dir, ".storybook"), { recursive: true });
    draft("button");
    const runCommand = vi.fn<RunCommand>(() => OK);
    const result = await promote(
      "button",
      { skipChecks: true },
      { runCommand },
    );
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        id: "promote.checks-skipped",
        severity: "warning",
      }),
    ]);
    expect(runCommand).not.toHaveBeenCalled();
    expect(exists(`${UI}/button.tsx`)).toBe(true);
  });

  it("restores every file when any write fails", async () => {
    draft("button");
    draft("dialog", 'import "./button";\nexport const X = 1;\n');
    write(`src/routes/index.tsx`, 'import "~/components/ui-draft/button";\n');
    const before = readTree();
    for (let failAt = 1; ; failAt += 1) {
      let steps = 0;
      const result = await promote(
        "button",
        {},
        {
          transaction: {
            beforeChange: () => {
              steps += 1;
              if (steps === failAt) throw new Error("disk full");
            },
          },
        },
      );
      if (result.ok) {
        // Two writes, two deletions, two updated files, and the approval file.
        expect(failAt).toBe(8);
        break;
      }
      expect(result).toMatchObject({ exitCode: 1, moved: [], updated: [] });
      expect(ids(result)).toEqual(["promote.failed"]);
      expect(readTree()).toEqual(before);
    }
  });

  it("keeps an approval that someone edits while the plan reads it", async () => {
    draft("button");
    const file = "design-approvals/ui-card.json";
    const approval = {
      schemaVersion: 1,
      item: "ui-card",
      name: "Card",
      proposedBy: "Ada",
      approvedAt: "2026-12-26T00:00:00.000Z",
      decisions: [],
      variations: [],
      devices: mergeDevices(),
      waived: [],
      files: { [`${DRAFT}/button.tsx`]: sha256(read(`${DRAFT}/button.tsx`)) },
    };
    write(file, JSON.stringify(approval));
    const edited = JSON.stringify({ ...approval, proposedBy: "Grace" });
    fault.afterRead = (path) => {
      if (path === join(dir, file)) write(file, edited);
    };
    const result = await promote("button", { skipChecks: true });
    expect(ids(result)).toEqual(["promote.files-changed"]);
    expect(result.diagnostics[0]?.message).toContain(file);
    expect(read(file)).toBe(edited);
    expect(exists(`${DRAFT}/button.tsx`)).toBe(true);
  });

  it("stops when someone saves the draft at its old place during the checks", async () => {
    draft("button");
    const result = await promote(
      "button",
      {},
      {
        runCommand: () => {
          write(`${DRAFT}/button.tsx`, "// edited\n");
          return OK;
        },
      },
    );
    expect(ids(result)).toEqual(["promote.files-changed", "promote.file-kept"]);
    expect(read(`${DRAFT}/button.tsx`)).toBe("// edited\n");
    expect(exists(`${UI}/button.tsx`)).toBe(false);
  });

  it("stops when a program saves the open draft during the checks", async () => {
    draft("button");
    const file = `${DRAFT}/button.tsx`;
    const descriptor = openSync(join(dir, file), "r+");
    let isSaved = false;
    const result = await promote(
      "button",
      {},
      {
        runCommand: () => {
          if (!isSaved) writeSync(descriptor, "// ed", 0);
          isSaved = true;
          return OK;
        },
      },
    );
    closeSync(descriptor);
    expect(ids(result)).toEqual(["promote.files-changed", "promote.file-kept"]);
    expect(result.diagnostics[0]?.message).toBe(
      `${file} changed during the checks, so nothing was promoted.`,
    );
    expect(read(file)).toMatch(/^\/\/ ed/);
    expect(exists(`${UI}/button.tsx`)).toBe(false);
  });

  it("names a file that someone deletes during the checks, and leaves it out", async () => {
    const ROUTE_FILE = "src/routes/index.tsx";
    draft("button");
    write(ROUTE_FILE, 'import "~/components/ui-draft/button";\n');
    const result = await promote(
      "button",
      {},
      {
        runCommand: () => {
          rmSync(join(dir, ROUTE_FILE), { force: true });
          return { ...OK, status: 1 };
        },
      },
    );
    expect(exists(ROUTE_FILE)).toBe(false);
    expect(exists(`${DRAFT}/button.tsx`)).toBe(true);
    const kept = result.diagnostics.find(
      ({ id }) => id === "promote.file-kept",
    );
    expect(kept?.file).toBe(ROUTE_FILE);
    expect(kept?.message).toMatch(
      `${ROUTE_FILE} was deleted, and Design-Kit did not do that, so it stays deleted. The version from before the command is in .design-kit/recovery/`,
    );
  });

  it("writes nothing to stdout", async () => {
    draft("button");
    const stdout = vi.spyOn(process.stdout, "write");
    const log = vi.spyOn(console, "log");
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    await promote("button", {}, { log: undefined });
    expect(stdout).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledTimes(2);
  });

  it("rejects an unused @storybook/addon-vitest string when addons is empty", async () => {
    draft("button");
    write(
      ".storybook/main.ts",
      'const unused = "@storybook/addon-vitest";\nexport default { addons: [{ name: "other", options: { note: "@storybook/addon-vitest" } }], env: { NOTE: "@storybook/addon-vitest" } };\nexport { unused };\n',
    );
    const result = await promote("button");
    expect(result.exitCode).toBe(1);
    expect(ids(result)).toEqual(["promote.tests-unavailable"]);
  });

  it("rejects addon subpath exports and repeated spreads that clear addons", async () => {
    for (const main of [
      'export default { addons: ["@storybook/addon-vitest/constants"] };\n',
      'const base = { addons: [] };\nexport default { ...base, addons: ["@storybook/addon-vitest"], ...base };\n',
    ]) {
      draft("button");
      write(".storybook/main.ts", main);
      const result = await promote("button");
      expect(result.exitCode).toBe(1);
      expect(ids(result)).toEqual(["promote.tests-unavailable"]);
    }
  });

  it("accepts shorthand and spread addons registrations in .storybook/main.ts", async () => {
    for (const main of [
      'const addons = ["@storybook/addon-vitest"];\nexport default { addons };\n',
      'const base = { addons: ["@storybook/addon-vitest"] };\nexport default { ...base };\n',
    ]) {
      draft("button");
      write(".storybook/main.ts", main);
      const result = await promote("button");
      expect(result.ok).toBe(true);
      rmSync(join(dir, `${UI}/button.tsx`));
      rmSync(join(dir, `${UI}/button.stories.tsx`));
    }
  });

  it("ignores imports inside multiline MDX comments and handles blockquote fences", async () => {
    draft("button");
    draft("commented");
    draft("live");
    write(
      `${DRAFT}/button.docs.mdx`,
      [
        "{/*",
        'import { Commented } from "./commented";',
        "*/",
        "}",
        "",
        "> ```tsx",
        '> import { Ignored } from "./commented";',
        "",
        'import { Live } from "./live";',
        "",
        "<Live />",
        "",
      ].join("\n"),
    );
    const result = await promote("button", { withDeps: true });
    expect(result.ok).toBe(true);
    const movedTargets = result.moved.map(({ to }) => to);
    expect(movedTargets).toContain(`${UI}/live.tsx`);
    expect(movedTargets).not.toContain(`${UI}/commented.tsx`);
  });
});
