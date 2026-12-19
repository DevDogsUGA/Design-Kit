import { execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { DEFAULT_PATHS } from "../../src/core/config";
import { KIT_VERSION } from "../../src/core/version";
import {
  assertContrast,
  assertStoryCoverage,
  checkContrast,
  checkStoryCoverage,
  createStorybookTestProject,
  defineDesignKitTests,
  reportApca,
} from "../../src/vitest";
import { readMetaTags } from "../../src/vitest/story-meta";

const REPOSITORY = resolve(import.meta.dirname, "../..");
const UI = DEFAULT_PATHS.ui;
const DRAFT = DEFAULT_PATHS.draft;

let dir: string;

beforeEach(() => {
  dir = makeDirectory();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function makeDirectory(): string {
  // The real path, because macOS puts its temporary folder behind a symlink.
  return realpathSync(mkdtempSync(join(tmpdir(), "design-kit-vitest-")));
}

function write(path: string, content = "", root = dir): void {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function writeConfig(
  { exclude, kitVersion = KIT_VERSION } = {} as {
    exclude?: string[];
    kitVersion?: string;
  },
  root = dir,
): void {
  const config = {
    schemaVersion: 1,
    kitVersion,
    framework: "vite",
    paths: { ...DEFAULT_PATHS, theme: "app.css" },
    ...(exclude ? { storyCoverage: { exclude } } : {}),
  };
  write("design-kit.json", JSON.stringify(config), root);
  mkdirSync(join(root, UI), { recursive: true });
}

function story(...tags: string[]): string {
  return `
    import preview from "#.storybook/preview";
    const meta = preview.meta({ title: "ui/X", tags: ${JSON.stringify(["autodocs", ...tags])} });
    export default meta;
    export const Default = meta.story();
  `;
}

function writeComponent(folder: string, name: string, tag: string, root = dir) {
  write(`${folder}/${name}.tsx`, "", root);
  write(`${folder}/${name}.stories.tsx`, story(tag), root);
}

describe("contrast", () => {
  const css = `:root { --error: #ff6467; --menu: #333241; --text: #ffffff; }
    @theme inline { --color-error: var(--error); }`;
  const text = { foreground: "text", background: "menu", use: "Menu text" };
  const error = { foreground: "error", background: "menu", use: "Menu error" };

  it("reads CSS files relative to rootDir", () => {
    write("a.css", ":root { --text: #ffffff; }");
    write("styles/b.css", "@theme { --color-menu: #333241; }");
    const options = {
      rootDir: dir,
      cssFiles: ["a.css", "styles/b.css"],
      pairs: [text],
    };
    expect(assertContrast(options)).toEqual(checkContrast(options));
    expect(checkContrast(options).rows).toMatchObject([
      { scope: "base", foreground: "#ffffff", background: "#333241" },
    ]);
  });

  it("needs either css or cssFiles", () => {
    expect(() => checkContrast({ pairs: [] })).toThrow(
      /either cssFiles or css/,
    );
    expect(() => checkContrast({ css, cssFiles: [], pairs: [] })).toThrow(
      /either cssFiles or css/,
    );
  });

  it("reports a low ratio and throws only from assertContrast", () => {
    const options = { css, pairs: [text, error] };
    expect(checkContrast(options).rows.map((row) => row.pass)).toEqual([
      true,
      false,
    ]);
    expect(() => assertContrast(options)).toThrow(
      `Color contrast has 1 failure:
  - "Menu error" in scope "base": error (#ff6467) on menu (#333241) measures 4.34:1. The minimum is 4.5:1.`,
    );
    expect(() =>
      assertContrast({ css, pairs: [{ ...error, minimum: 3 }] }),
    ).not.toThrow();
  });

  it("lists low ratios, missing tokens, and collisions in one error", () => {
    let message = "";
    try {
      assertContrast({
        css,
        pairs: [error, { ...text, foreground: "nope" }],
        disallowed: [
          {
            foreground: "color-error",
            background: "--menu",
            reason: "Too dim",
          },
          { foreground: "gone", background: "menu", reason: "Old" },
        ],
      });
    } catch (caught) {
      message = (caught as Error).message;
    }
    expect(message).toContain("Color contrast has 4 failures");
    expect(message).toContain("measures 4.34:1");
    expect(message).toContain('Token "nope" does not exist');
    expect(message).toContain('Token "gone" does not exist');
    expect(message).toContain(
      "error on menu is also a disallowed pair. Reason: Too dim",
    );
  });

  it("accepts a disallowed pair with a low ratio that pairs does not use", () => {
    const { foreground, background } = error;
    const disallowed = [{ foreground, background, reason: "Too dim" }];
    const report = assertContrast({ css, pairs: [text], disallowed });
    expect(report.disallowed[0]!.ratio).toBeCloseTo(4.3451, 4);
  });
});

describe("reportApca", () => {
  afterEach(() => {
    vi.doUnmock("colorjs.io");
    vi.resetModules();
  });

  it("returns signed values and accepts low ones", async () => {
    const pairs = [
      { foreground: "#000000", background: "#ffffff", use: "Dark on light" },
      { foreground: "#ffffff", background: "#000000", use: "Light on dark" },
      { foreground: "#ffffff", background: "#ffffff", use: "Invisible" },
    ];
    const rows = await reportApca({ css: "", pairs });
    expect(rows.map((row) => Math.round(row.lc))).toEqual([106, -108, 0]);
    expect(rows[0]).toMatchObject({ scope: "base", pair: pairs[0] });
  });

  it("explains how to install colorjs.io when it is missing", async () => {
    vi.doMock("colorjs.io", () => {
      throw new Error("Cannot find package 'colorjs.io'");
    });
    await expect(reportApca({ css: "", pairs: [] })).rejects.toThrow(
      "npm install --save-dev colorjs.io",
    );
  });
});

describe("story coverage", () => {
  const rulesOf = (exclude?: string[]) =>
    checkStoryCoverage({ rootDir: dir, exclude }).failures.map(
      ({ file, rule }) => [file, rule],
    );

  beforeEach(() => writeConfig());

  it("passes when every component has a story with the right tag", () => {
    writeComponent(UI, "button", "agreed");
    writeComponent(DRAFT, "tabs", "proposed");
    write(`${UI}/button.test.tsx`);
    write(`${UI}/index.ts`);
    write(`${UI}/parts/icon.tsx`);
    expect(assertStoryCoverage({ rootDir: dir })).toEqual({
      components: 2,
      excluded: [],
      failures: [],
    });
  });

  it("reports a missing story in both folders", () => {
    write(`${UI}/button.tsx`);
    write(`${DRAFT}/tabs.tsx`);
    expect(rulesOf()).toEqual([
      [`${UI}/button.tsx`, "missing-story"],
      [`${DRAFT}/tabs.tsx`, "missing-story"],
    ]);
  });

  it("reports the wrong status tag", () => {
    writeComponent(UI, "button", "proposed");
    writeComponent(DRAFT, "tabs", "agreed");
    writeComponent(DRAFT, "toast", "open");
    expect(rulesOf()).toEqual([
      [`${UI}/button.stories.tsx`, "wrong-status"],
      [`${DRAFT}/tabs.stories.tsx`, "wrong-status"],
      [`${DRAFT}/toast.stories.tsx`, "wrong-status"],
    ]);
  });

  it("reports no status tag and two status tags", () => {
    write(`${UI}/a.tsx`);
    write(`${UI}/a.stories.tsx`, story());
    write(`${UI}/b.tsx`);
    write(`${UI}/b.stories.tsx`, story("agreed", "proposed"));
    expect(rulesOf()).toEqual([
      [`${UI}/a.stories.tsx`, "status-count"],
      [`${UI}/b.stories.tsx`, "status-count"],
    ]);
  });

  it("reports a component name in both folders", () => {
    writeComponent(UI, "button", "agreed");
    writeComponent(DRAFT, "Button", "proposed");
    expect(rulesOf()).toEqual([[`${DRAFT}/Button.tsx`, "duplicate-name"]]);
  });

  it("accepts an excluded component and reports stale entries", () => {
    write(`${UI}/button.tsx`);
    writeComponent(UI, "card", "agreed");
    writeConfig({
      exclude: [`${UI}/button.tsx`, `${UI}/card.tsx`, `${UI}/gone.tsx`],
    });
    const report = checkStoryCoverage({ rootDir: dir });
    expect(report.excluded).toEqual([`${UI}/button.tsx`]);
    expect(report.failures).toEqual([
      {
        file: `${UI}/card.tsx`,
        rule: "stale-exclude",
        message: expect.stringContaining("has a story now"),
      },
      {
        file: `${UI}/gone.tsx`,
        rule: "stale-exclude",
        message: expect.stringContaining("No component"),
      },
    ]);
    expect(rulesOf([])).toEqual([[`${UI}/button.tsx`, "missing-story"]]);
  });

  it("reports unreadable tags and a missing ui folder", () => {
    write(`${DRAFT}/tabs.stories.tsx`, "export default { tags: makeTags() };");
    rmSync(join(dir, UI), { recursive: true });
    expect(rulesOf()).toEqual([
      [UI, "missing-folder"],
      [`${DRAFT}/tabs.stories.tsx`, "unreadable-meta"],
    ]);
  });

  it("lists every failure in one error", () => {
    write(`${UI}/a.tsx`);
    writeComponent(UI, "b", "open");
    expect(() => assertStoryCoverage({ rootDir: dir })).toThrow(
      /2 failures:[^]*a\.tsx: .*\(missing-story\)[^]*b\.stories\.tsx: .*\(wrong-status\)/,
    );
  });

  it("throws without a design-kit.json", () => {
    rmSync(join(dir, "design-kit.json"));
    expect(() => checkStoryCoverage({ rootDir: dir })).toThrow(/init/);
  });
});

describe("readMetaTags", () => {
  it.each([
    [
      "factory",
      `const meta = preview.meta({ tags: ["agreed"] }); export default meta;`,
    ],
    [
      "factory without export",
      `const meta = preview.meta({ tags: ["agreed"] });`,
    ],
    ["inline factory", `export default preview.meta({ tags: ["agreed"] });`],
    [
      "satisfies",
      `const meta = { tags: ["agreed"] } satisfies Meta<typeof X>; export default meta;`,
    ],
    ["as", `export default { "tags": ["agreed"] as const } as Meta;`],
    [
      "type annotation",
      `const meta: Meta = { tags: ["agreed"] }; export { meta as default };`,
    ],
    [
      "constants",
      `const shared = ["agreed"]; const tags = [...shared]; export default { tags };`,
    ],
    [
      "negated tag",
      `export default { tags: ["proposed", "!proposed", "agreed"] };`,
    ],
    [
      "story tags",
      `const meta = preview.meta({ tags: ["agreed"] }); export default meta;
       export const A = meta.story({ tags: ["!agreed", "open"] });`,
    ],
    [
      "comment",
      `// tags: ["open"]\nexport default { tags: [/* "open" */ "agreed"] };`,
    ],
  ])("reads the %s form", (_name, source) => {
    expect([...readMetaTags(source, "x.stories.tsx")]).toEqual(["agreed"]);
  });

  it.each([
    ["no meta", "export const A = {};"],
    [
      "a meta from another file",
      `import meta from "./meta"; export default meta;`,
    ],
    ["a computed tag", "export default { tags: [`${status}`] };"],
    ["circular constants", "const a = b; const b = a; export default a;"],
  ])("throws for %s", (_name, source) => {
    expect(() => readMetaTags(source, "x.stories.tsx")).toThrow();
  });
});

describe("defineDesignKitTests", () => {
  const healthy = makeDirectory();
  writeConfig({}, healthy);
  writeComponent(UI, "button", "agreed", healthy);
  write("app.css", ":root { --text: #fff; --page: #000; }", healthy);
  afterAll(() => rmSync(healthy, { recursive: true, force: true }));

  // Registers two real tests in this block.
  defineDesignKitTests({
    rootDir: healthy,
    cssFiles: ["app.css"],
    pairs: [{ foreground: "text", background: "page", use: "Text" }],
  });

  it("registers failing tests and prints the drift notice to stderr", async () => {
    writeConfig({ kitVersion: "0.0.1" });
    write(`${UI}/button.tsx`);
    write("app.css", ":root { --text: #111; --page: #000; }");
    write(
      "kit.test.ts",
      `import { defineDesignKitTests } from ${JSON.stringify(pathToFileURL(join(REPOSITORY, "src/vitest/index.ts")).href)};
       defineDesignKitTests({
         rootDir: ${JSON.stringify(dir)},
         cssFiles: ["app.css"],
         pairs: [{ foreground: "text", background: "page", use: "Text" }],
       });`,
    );
    const { output, stderr } = await runVitest(dir);
    const report = JSON.parse(output) as {
      testResults: {
        assertionResults: {
          title: string;
          status: string;
          failureMessages: string[];
        }[];
      }[];
    };
    expect(report.testResults[0]!.assertionResults).toMatchObject([
      {
        title: "Design-Kit color contrast",
        status: "failed",
        failureMessages: [expect.stringContaining("The minimum is 4.5:1")],
      },
      {
        title: "Design-Kit story coverage",
        status: "failed",
        failureMessages: [expect.stringContaining("missing-story")],
      },
    ]);
    expect(stderr).toContain("npx --no design-kit update");
  }, 60_000);
});

/** Runs Vitest on `root` in its own process. A failing run is not an error. */
function runVitest(root: string): Promise<{ output: string; stderr: string }> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !name.startsWith("VITEST") && name !== "DESIGN_KIT_NO_UPDATE_CHECK",
    ),
  );
  const cli = join(REPOSITORY, "node_modules/vitest/vitest.mjs");
  const file = join(root, "report.json");
  return new Promise((done) => {
    execFile(
      process.execPath,
      [
        cli,
        "run",
        "--root",
        root,
        "--reporter=json",
        `--outputFile.json=${file}`,
      ],
      { cwd: root, env },
      (_error, _stdout, stderr) =>
        done({ output: readFileSync(file, "utf8"), stderr }),
    );
  });
}

describe("createStorybookTestProject", () => {
  /** Writes an ES module package whose default export records its options. */
  function install(name: string, entry = "."): void {
    write(
      `node_modules/${name}/package.json`,
      JSON.stringify({
        name,
        type: "module",
        exports: { [entry]: "./index.js" },
      }),
    );
    write(
      `node_modules/${name}/index.js`,
      `export default (options) => ({ name: ${JSON.stringify(name)}, options });`,
    );
  }

  beforeEach(() => {
    write("package.json", "{}");
    install("@vitejs/plugin-react");
    install("@storybook/addon-vitest", "./vitest-plugin");
    mkdirSync(join(dir, "node_modules/@vitest"), { recursive: true });
    symlinkSync(
      realpathSync(join(REPOSITORY, "node_modules/@vitest/browser-playwright")),
      join(dir, "node_modules/@vitest/browser-playwright"),
      "junction",
    );
  });

  const pluginsOf = (project: Record<string, unknown>) =>
    Promise.all(project.plugins as unknown[]);

  it("returns a standalone Chromium project without Tailwind's Vite plugin", async () => {
    const project = createStorybookTestProject({ rootDir: dir });
    expect(project).toMatchObject({
      extends: false,
      root: dir,
      resolve: { alias: [] },
      test: {
        name: "storybook",
        browser: {
          enabled: true,
          headless: true,
          provider: { name: "playwright" },
          instances: [{ browser: "chromium" }],
        },
      },
    });
    expect(await pluginsOf(project)).toEqual([
      { name: "@vitejs/plugin-react" },
      {
        name: "@storybook/addon-vitest",
        options: { configDir: join(dir, ".storybook") },
      },
    ]);
  });

  it("adds @tailwindcss/vite when it is installed, then extra plugins", async () => {
    install("@tailwindcss/vite");
    const project = createStorybookTestProject({
      rootDir: dir,
      configDir: "config/storybook",
      plugins: [{ name: "cn" }],
    });
    expect(await pluginsOf(project)).toMatchObject([
      { name: "@vitejs/plugin-react" },
      { name: "@tailwindcss/vite" },
      { name: "cn" },
      { options: { configDir: join(dir, "config/storybook") } },
    ]);
  });

  it("matches an alias to a file exactly and an alias to a folder by prefix", async () => {
    const project = createStorybookTestProject({
      rootDir: dir,
      alias: { "~": join(dir, "src"), cn: join(dir, "src/lib/cn.ts") },
    });
    expect(project.resolve).toEqual({
      alias: [
        { find: "~", replacement: join(dir, "src") },
        { find: /^cn$/, replacement: join(dir, "src/lib/cn.ts") },
      ],
    });
    await pluginsOf(project);
  });

  it("leaves a plugin error for Vite to report", async () => {
    write(
      "node_modules/@storybook/addon-vitest/index.js",
      'export default () => { throw new Error("no main.ts"); };',
    );
    const project = createStorybookTestProject({ rootDir: dir });
    // Node reports an unhandled rejection by now if nothing catches it.
    await new Promise((done) => setTimeout(done, 50));
    await expect(pluginsOf(project)).rejects.toThrow("no main.ts");
  });

  it("names a required package that is missing", () => {
    rmSync(join(dir, "node_modules/@storybook"), { recursive: true });
    expect(() => createStorybookTestProject({ rootDir: dir })).toThrow(
      /needs "@storybook\/addon-vitest\/vitest-plugin".*design-kit init/,
    );
  });

  it("matches non-JS file aliases such as .css exactly", async () => {
    const project = createStorybookTestProject({
      rootDir: dir,
      alias: { style: "/tmp/style.css" },
    });
    expect(project.resolve).toEqual({
      alias: [{ find: /^style$/, replacement: "/tmp/style.css" }],
    });
  });
});

describe("Gate 1 regression checks (spreads and token collisions)", () => {
  it("resolves object spreads in source order and rejects self-referential tag arrays", () => {
    write(
      "design-kit.json",
      JSON.stringify({
        schemaVersion: 1,
        kitVersion: "0.1.0",
        framework: "vite",
        paths: {
          draft: "src/components/ui-draft",
          ui: "src/components/ui",
          components: "src/components",
          routes: "src/routes",
          hooks: "src/hooks",
          theme: "src/styles/app.css",
          foundations: "src/design",
        },
      }),
    );
    write("src/components/ui/a.tsx", "export const A = () => null;");
    write(
      "src/components/ui/a.stories.tsx",
      'const override = { tags: ["open"] }; export default { tags: ["agreed"], ...override };',
    );
    write("src/components/ui/b.tsx", "export const B = () => null;");
    write(
      "src/components/ui/b.stories.tsx",
      "const tags = [...tags]; export default { tags };",
    );
    const report = checkStoryCoverage({ rootDir: dir });
    expect(report.failures.map((f) => `${f.file}:${f.rule}`)).toEqual([
      "src/components/ui/a.stories.tsx:wrong-status",
      "src/components/ui/b.stories.tsx:unreadable-meta",
    ]);
  });

  it("does not report a collision between --link and --color-link when both exist", () => {
    const css =
      ":root { --bg: #000000; --link: #ffffff; --color-link: #111111; }";
    expect(() =>
      assertContrast({
        css,
        pairs: [{ foreground: "--link", background: "bg", use: "Link" }],
        disallowed: [
          {
            foreground: "--color-link",
            background: "bg",
            reason: "Too dark on black",
          },
        ],
      }),
    ).not.toThrow();
  });
});
