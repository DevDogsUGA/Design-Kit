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
import type { PlaywrightProviderOptions } from "@vitest/browser-playwright";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Reporter } from "vitest/node";
import { DEFAULT_PATHS } from "../../src/core/config";
import { KIT_VERSION } from "../../src/core/version";
import {
  assertContrast,
  assertStoryCoverage,
  checkContrast,
  checkStoryCoverage,
  type ContrastPair,
  createStorybookTestProject,
  defineDesignKitTests,
  type DisallowedPair,
  reportApca,
} from "../../src/vitest";
import { readMetaTags } from "../../src/vitest/story-meta";
import { readStoryRunReport, type StoryRun } from "../../src/vitest/story-run";

const REPOSITORY = resolve(import.meta.dirname, "../..");
const UI = DEFAULT_PATHS.ui;
const DRAFT = DEFAULT_PATHS.draft;

/** #ff6467 in another notation. */
const OKLCH_BAD = "oklch(0.702184 0.189226 22.2279)";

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
  { exclude, kitVersion = KIT_VERSION, colorSchemes } = {} as {
    exclude?: string[];
    kitVersion?: string;
    colorSchemes?: string[];
  },
  root = dir,
): void {
  const config = {
    schemaVersion: 1,
    kitVersion,
    framework: "vite",
    paths: { ...DEFAULT_PATHS, theme: "app.css" },
    ...(exclude ? { storyCoverage: { exclude } } : {}),
    ...(colorSchemes ? { colorSchemes } : {}),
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

  describe("@import", () => {
    const ink = { foreground: "ink", background: "paper", use: "Body text" };

    it("reads tokens from the files that the entry imports", () => {
      write("src/theme/tokens.css", ":root { --paper: #ffffff; }");
      write(
        "src/theme/palette.css",
        `@import url("./tokens.css");\n:root { --ink: #111111; }`,
      );
      write(
        "src/globals.css",
        [
          '@import "tailwindcss";',
          '@import "tw-animate-css";',
          '@import "shadcn/tailwind.css";',
          "@import './theme/palette.css';",
          '@import "./print.css" print;',
          "@theme inline { --color-ink: var(--ink); }",
        ].join("\n"),
      );
      write("src/print.css", ":root { --ink: #ffffff; }");
      const options = {
        rootDir: dir,
        cssFiles: ["src/globals.css"],
        pairs: [ink],
      };
      expect(assertContrast(options).rows).toMatchObject([
        { scope: "base", foreground: "#111111", background: "#ffffff" },
      ]);
      expect(checkContrast(options)).toEqual(assertContrast(options));
    });

    it("lets the importing file override an imported token", () => {
      write("palette.css", ":root { --ink: #ffffff; --paper: #ffffff; }");
      write("globals.css", '@import "./palette.css";\n:root { --ink: #000; }');
      expect(
        checkContrast({ rootDir: dir, cssFiles: ["globals.css"], pairs: [ink] })
          .rows[0],
      ).toMatchObject({ foreground: "#000000", background: "#ffffff" });
    });

    it("reads a file again when the caller lists it after the importer", () => {
      write("palette.css", ":root { --ink: #ffffff; --paper: #ffffff; }");
      write("globals.css", '@import "./palette.css";\n:root { --ink: #000; }');
      // The caller applies the palette last, so it wins, as in a browser.
      expect(
        checkContrast({
          rootDir: dir,
          cssFiles: ["globals.css", "palette.css"],
          pairs: [ink],
        }).rows[0],
      ).toMatchObject({ foreground: "#ffffff" });
    });

    it("lets the second import of a, b, a win", () => {
      write("a.css", ":root { --ink: #ffffff; }");
      write("b.css", ":root { --ink: #000000; --paper: #ffffff; }");
      write(
        "globals.css",
        '@import "./a.css";\n@import "./b.css";\n@import "./a.css";',
      );
      expect(
        checkContrast({ rootDir: dir, cssFiles: ["globals.css"], pairs: [ink] })
          .rows[0],
      ).toMatchObject({ foreground: "#ffffff", background: "#ffffff" });
    });

    it("ignores an @import after a style rule", () => {
      write("palette.css", ":root { --ink: #111111; --paper: #ffffff; }");
      write("late.css", ":root { --ink: #ffffff; }");
      write(
        "globals.css",
        '@import "./palette.css";\nbody { margin: 0; }\n@import "./late.css";',
      );
      expect(
        checkContrast({ rootDir: dir, cssFiles: ["globals.css"], pairs: [ink] })
          .rows[0],
      ).toMatchObject({ foreground: "#111111" });
    });

    it("throws for a theme stylesheet imported into a cascade layer", () => {
      write("b.css", ":root { --ink: #111111; --paper: #ffffff; }");
      write("globals.css", '@import "./b.css" layer(theme);');
      expect(() =>
        checkContrast({
          rootDir: dir,
          cssFiles: ["globals.css"],
          pairs: [ink],
        }),
      ).toThrow(/Unsupported layered @import "\.\/b\.css"/);
    });

    it("stops at a folder symlink that points back to its own folder", () => {
      write(
        "globals.css",
        '@import "./self/globals.css";\n:root { --ink: #111111; --paper: #fff; }',
      );
      symlinkSync(dir, join(dir, "self"), "junction");
      expect(
        checkContrast({ rootDir: dir, cssFiles: ["globals.css"], pairs: [ink] })
          .rows[0],
      ).toMatchObject({ foreground: "#111111" });
    });

    it.each([
      ['@import "./palette.css?inline";', "palette.css"],
      ['@import "./my\\ palette.css";', "my palette.css"],
      ['@import "palette.css";', "palette.css"],
    ])("reads tokens through %s", (rule, file) => {
      write(file, ":root { --ink: #111111; --paper: #ffffff; }");
      write("globals.css", rule);
      expect(
        assertContrast({
          rootDir: dir,
          cssFiles: ["globals.css"],
          pairs: [ink],
        }).rows,
      ).toMatchObject([{ foreground: "#111111", background: "#ffffff" }]);
    });

    it.each(["style", "import"])(
      "reads tokens from a package stylesheet with the %s condition",
      (condition) => {
        write(
          "node_modules/brand-kit/package.json",
          JSON.stringify({
            name: "brand-kit",
            type: "module",
            exports: { "./palette.css": { [condition]: "./dist/palette.css" } },
          }),
        );
        write(
          "node_modules/brand-kit/dist/palette.css",
          ":root { --ink: #111111; --paper: #ffffff; }",
        );
        write("globals.css", '@import "brand-kit/palette.css";');
        expect(
          assertContrast({
            rootDir: dir,
            cssFiles: ["globals.css"],
            pairs: [ink],
          }).rows,
        ).toMatchObject([{ foreground: "#111111", background: "#ffffff" }]);
      },
    );

    it("reads tokens from a package stylesheet", () => {
      write(
        "node_modules/@devdogsuga/sdk/package.json",
        JSON.stringify({ name: "@devdogsuga/sdk" }),
      );
      write(
        "node_modules/@devdogsuga/sdk/brand/palette.css",
        ":root { --ink: #111111; --paper: #ffffff; }",
      );
      write("globals.css", '@import "@devdogsuga/sdk/brand/palette.css";');
      expect(
        assertContrast({
          rootDir: dir,
          cssFiles: ["globals.css"],
          pairs: [ink],
        }).rows,
      ).toMatchObject([{ foreground: "#111111", background: "#ffffff" }]);
    });

    it("survives a cycle and skips a missing import", () => {
      write("a.css", '@import "./b.css";\n:root { --ink: #111111; }');
      write(
        "b.css",
        '@import "./a.css";\n@import "./gone.css";\n:root { --paper: #fff; }',
      );
      expect(
        assertContrast({ rootDir: dir, cssFiles: ["a.css"], pairs: [ink] })
          .rows,
      ).toMatchObject([{ foreground: "#111111", background: "#ffffff" }]);
    });

    it("throws for a missing file in cssFiles", () => {
      expect(() =>
        checkContrast({ rootDir: dir, cssFiles: ["missing.css"], pairs: [] }),
      ).toThrow(/ENOENT/);
    });

    it("reports APCA for tokens in imported files", async () => {
      write("palette.css", ":root { --ink: #000000; --paper: #ffffff; }");
      write("globals.css", '@import "./palette.css";');
      const rows = await reportApca({
        rootDir: dir,
        cssFiles: ["globals.css"],
        pairs: [ink],
      });
      expect(rows.map((row) => Math.round(row.lc))).toEqual([106]);
    });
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

  describe("disallowed colors", () => {
    const theme = `:root {
      --bad: #ff6467; --raised: #333241; --error: var(--bad);
      --panel: var(--raised); --other: #ff6468; --page: #101010;
      --faint: #ffffff70; --veil: #33324180;
    }`;
    const bad = { foreground: "bad", background: "raised", reason: "Too dim" };
    const check = (
      foreground: string,
      background = "raised",
      disallowed = bad,
      backdrop?: string,
    ) =>
      assertContrast({
        css: theme,
        pairs: [{ foreground, background, backdrop, use: "Error", minimum: 1 }],
        disallowed: [disallowed],
      });

    it.each([
      ["#FF6467", "raised"],
      ["error", "raised"],
      ["var(--bad)", "raised"],
      ["var(--nope, #ff6467)", "panel"],
      ["rgb(255 100 103)", "#333241"],
      ["hsl(358.83871 100% 69.60784%)", "raised"],
      [OKLCH_BAD, "raised"],
    ])("rejects %s on %s", (foreground, background) => {
      expect(() => check(foreground, background)).toThrow(
        `Color contrast has 1 failure:
  - "Error" in scope "base": ${foreground} on ${background} has the same colors (#ff6467 on #333241) as the disallowed pair bad on raised. Reason: Too dim`,
      );
    });

    it("matches a named color", () => {
      const white = { ...bad, foreground: "#ffffff" };
      expect(() => check("White", "raised", white)).toThrow(/same colors/);
    });

    it("compares translucent colors after compositing", () => {
      const gray = { ...bad, foreground: "#797979", background: "page" };
      expect(() => check("faint", "page", gray)).toThrow(
        "(#797979 on #101010)",
      );
      expect(() =>
        check("#797979", "page", { ...gray, foreground: "faint" }),
      ).toThrow("(#797979 on #101010)");
      // The same foreground has another color on another background.
      expect(() => check("faint", "raised", gray)).not.toThrow();
      expect(() => check("bad", "veil", bad, "raised")).toThrow(
        "(#ff6467 on #333241)",
      );
    });

    it("accepts a different foreground or background", () => {
      expect(() => check("other")).not.toThrow();
      expect(() => check("bad", "page")).not.toThrow();
      expect(() => check("raised", "bad")).not.toThrow();
    });

    it("reports a pair it cannot measure once", () => {
      expect(() => check("nope")).toThrow(/has 1 failure:[^]*Token "nope"/);
      expect(() =>
        check("bad", "raised", { ...bad, background: "veil" }),
      ).toThrow(/has 1 failure:[^]*needs an opaque background/);
    });
  });

  describe("custom property case", () => {
    const check = (foreground: string, disallowed: string) =>
      assertContrast({
        css: ":root { --Ink: #222; --ink: #000; --page: #fff; }",
        pairs: [{ foreground, background: "page", use: "Body" }],
        disallowed: [
          { foreground: disallowed, background: "page", reason: "Too dark" },
        ],
      });

    it.each([
      ["var(--Ink)", "var(--ink)"],
      ["var(--ink)", "var(--Ink)"],
      ["--Ink", "--ink"],
      ["Ink", "ink"],
      ["var(--Gone, var(--Ink))", "var(--Gone, var(--ink))"],
    ])("keeps %s apart from %s", (foreground, disallowed) => {
      expect(() => check(foreground, disallowed)).not.toThrow();
    });

    it.each([
      ["var(--Ink)", "var(--Ink)"],
      ["VAR( --Ink )", "var( --Ink )"],
      ["#ABCDEF", "#abcdef"],
      ["Black", "BLACK"],
    ])("treats %s and %s as one name", (foreground, disallowed) => {
      expect(() => check(foreground, disallowed)).toThrow(
        `${foreground} on page is also a disallowed pair. Reason: Too dark`,
      );
    });

    it("keeps missing names apart", () => {
      expect(() => check("Gone", "gone")).toThrow(/has 2 failures:/);
      expect(() => check("Gone", "Gone")).toThrow(/has 3 failures:/);
    });

    it("keeps --color-ink: var(--Ink) apart from --ink", () => {
      expect(() =>
        assertContrast({
          css: ":root { --Ink: #222; --ink: #000; --page: #fff; --color-ink: var(--Ink); }",
          pairs: [{ foreground: "color-ink", background: "page", use: "Body" }],
          disallowed: [
            { foreground: "ink", background: "page", reason: "Too dark" },
          ],
        }),
      ).not.toThrow();
    });
  });

  describe("disallowed scopes", () => {
    const css = `
      :root { --kind: #ffffff; --selected: #454454; }
      .build { --kind: #38bdf8; }
      .cosmic { --kind: #ff9ecb; }`;
    const scopes = {
      build: [":root", ".build"],
      cosmic: [":root", ".cosmic"],
    };
    const check = (
      foreground: string,
      pairScopes?: string[],
      disallowedScopes: string[] | undefined = ["build"],
    ) =>
      assertContrast({
        css,
        scopes,
        pairs: [
          {
            foreground,
            background: "selected",
            use: "Kind",
            minimum: 1,
            scopes: pairScopes,
          },
        ],
        disallowed: [
          {
            foreground: "kind",
            background: "selected",
            reason: "Too dim",
            scopes: disallowedScopes,
          },
        ],
      });

    it("ignores a pair that shares no scope", () => {
      expect(() => check("kind", ["cosmic"])).not.toThrow();
      expect(() => check("#38bdf8", ["cosmic"])).not.toThrow();
    });

    it("rejects a pair in the scope that both cover", () => {
      const named =
        '"Kind" in scope "build": kind on selected is also a disallowed pair. Reason: Too dim';
      expect(() => check("kind")).toThrow(named);
      expect(() => check("kind", ["build", "cosmic"])).toThrow(named);
      expect(() => check("#38bdf8")).toThrow(
        '"Kind" in scope "build": #38bdf8 on selected has the same colors (#38bdf8 on #454454) as the disallowed pair kind on selected.',
      );
    });

    it("compares colors within one scope", () => {
      // The disallowed token is pink in "cosmic", where the pair is not listed.
      expect(() => check("#ff9ecb")).not.toThrow();
      expect(() => check("#ff9ecb", ["build"], ["cosmic"])).not.toThrow();
    });

    it("lists every scope of one collision in one failure", () => {
      expect(() => check("kind", undefined, ["build", "cosmic"])).toThrow(
        /has 1 failure:\n {2}- "Kind" in scopes "build", "cosmic": kind on/,
      );
    });

    it("reports an unknown disallowed scope", () => {
      expect(() => check("kind", undefined, ["biuld"])).toThrow(
        /has 1 failure:[^]*Disallowed pair "kind" on "selected": The theme has no scope "biuld"/,
      );
    });
  });
});

describe("templates/contrast.ts", () => {
  /** The colors that `shadcn init` writes for the neutral light theme. */
  const STOCK = {
    background: "oklch(1 0 0)",
    foreground: "oklch(0.145 0 0)",
    card: "oklch(1 0 0)",
    "card-foreground": "oklch(0.145 0 0)",
    popover: "oklch(1 0 0)",
    "popover-foreground": "oklch(0.145 0 0)",
    primary: "oklch(0.205 0 0)",
    "primary-foreground": "oklch(0.985 0 0)",
    secondary: "oklch(0.97 0 0)",
    "secondary-foreground": "oklch(0.205 0 0)",
    muted: "oklch(0.97 0 0)",
    "muted-foreground": "oklch(0.556 0 0)",
    accent: "oklch(0.97 0 0)",
    "accent-foreground": "oklch(0.205 0 0)",
    destructive: "oklch(0.577 0.245 27.325)",
    border: "oklch(0.922 0 0)",
    input: "oklch(0.922 0 0)",
    ring: "oklch(0.708 0 0)",
  };
  const check = async (colors: Record<string, string>) => {
    const template = (await import(
      pathToFileURL(join(REPOSITORY, "templates/contrast.ts")).href
    )) as {
      contrastPairs: ContrastPair[];
      disallowedPairs: DisallowedPair[];
    };
    const css = `:root {\n${Object.entries(colors)
      .map(([name, value]) => `  --${name}: ${value};\n`)
      .join("")}}\n`;
    return () =>
      assertContrast({
        css,
        pairs: template.contrastPairs,
        disallowed: template.disallowedPairs,
      });
  };

  // The stock theme has the same value for --border and --input. Three of its
  // colors are too faint for the minimums, so the template reports only those.
  it("forbids no pair of the stock shadcn light theme", async () => {
    expect(STOCK.border).toBe(STOCK.input);
    const run = await check(STOCK);
    let message = "";
    try {
      run();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain("disallowed");
    expect(message.match(/^ {2}- .*$/gm)).toEqual([
      expect.stringContaining("muted-foreground (#737373) on muted"),
      expect.stringContaining("input (#e5e5e5) on background"),
      expect.stringContaining("ring (#a1a1a1) on background"),
    ]);
  });

  it("passes when those three colors are darker and --border equals --input", async () => {
    const darker = "oklch(0.6 0 0)";
    const run = await check({
      ...STOCK,
      "muted-foreground": "oklch(0.5 0 0)",
      border: darker,
      input: darker,
      ring: darker,
    });
    expect(run).not.toThrow();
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

  it("checks a .stories.ts file like a .stories.tsx file", () => {
    for (const [folder, name, tag] of [
      [UI, "button", "agreed"],
      [UI, "card", "proposed"],
      [UI, "input", "proposed"],
      [DRAFT, "tabs", "proposed"],
      [DRAFT, "toast", "agreed"],
    ] as const) {
      write(`${folder}/${name}.tsx`);
      write(`${folder}/${name}.stories.ts`, story(tag));
    }
    const report = checkStoryCoverage({
      rootDir: dir,
      exclude: [`${UI}/card.tsx`],
    });
    expect(report).toMatchObject({
      components: 5,
      excluded: [`${UI}/card.tsx`],
      failures: [
        { file: `${UI}/input.stories.ts`, rule: "wrong-status" },
        { file: `${DRAFT}/toast.stories.ts`, rule: "wrong-status" },
      ],
    });
    expect(rulesOf([`${UI}/button.tsx`]).at(-1)).toEqual([
      `${UI}/button.tsx`,
      "stale-exclude",
    ]);
  });

  it("reports two story files of one component once", () => {
    writeComponent(UI, "button", "agreed");
    write(`${UI}/button.stories.ts`, story("proposed"));
    writeComponent(DRAFT, "tabs", "agreed");
    write(`${DRAFT}/tabs.stories.ts`, "");
    for (const exclude of [[], [`${UI}/button.tsx`, `${DRAFT}/tabs.tsx`]]) {
      const report = checkStoryCoverage({ rootDir: dir, exclude });
      expect(report.excluded).toEqual([]);
      expect(report.failures).toEqual([
        {
          file: `${UI}/button.stories.ts`,
          rule: "duplicate-story",
          message: expect.stringContaining("button.stories.tsx"),
        },
        {
          file: `${DRAFT}/tabs.stories.ts`,
          rule: "duplicate-story",
          message: expect.stringContaining("same Storybook ID"),
        },
      ]);
    }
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
        message:
          "The component is agreed now. Remove the entry from the story coverage exclude list.",
      },
      {
        file: `${UI}/gone.tsx`,
        rule: "stale-exclude",
        message: expect.stringContaining("No component"),
      },
    ]);
    expect(rulesOf([])).toEqual([[`${UI}/button.tsx`, "missing-story"]]);
  });

  it.each(["proposed", "open"])(
    "accepts an excluded ui component with the tag %s",
    (tag) => {
      writeComponent(UI, "button", tag);
      writeComponent(UI, "card", tag);
      const report = checkStoryCoverage({
        rootDir: dir,
        exclude: [`./${UI}/button.tsx`],
      });
      expect(report.excluded).toEqual([`${UI}/button.tsx`]);
      // The entry covers only its own component.
      expect(report.failures).toMatchObject([
        { file: `${UI}/card.stories.tsx`, rule: "wrong-status" },
      ]);
    },
  );

  it.each([
    ["no status tag", story(), "status-count"],
    ["two status tags", story("proposed", "agreed"), "status-count"],
    [
      "unreadable tags",
      "export default { tags: makeTags() };",
      "unreadable-meta",
    ],
  ])(
    "reports only the story of an excluded ui component with %s",
    (_, content, rule) => {
      write(`${UI}/button.tsx`);
      write(`${UI}/button.stories.tsx`, content);
      const report = checkStoryCoverage({
        rootDir: dir,
        exclude: [`${UI}/button.tsx`],
      });
      expect(report.excluded).toEqual([]);
      expect(report.failures).toMatchObject([
        { file: `${UI}/button.stories.tsx`, rule },
      ]);
    },
  );

  it("reports an excluded draft that has a story, and a story without its component", () => {
    writeComponent(DRAFT, "tabs", "proposed");
    write(`${UI}/gone.stories.tsx`, story("proposed"));
    const report = checkStoryCoverage({
      rootDir: dir,
      exclude: [`${DRAFT}/tabs.tsx`, `${UI}/gone.tsx`],
    });
    expect(report.excluded).toEqual([]);
    expect(report.failures).toMatchObject([
      { file: `${UI}/gone.stories.tsx`, rule: "wrong-status" },
      {
        file: `${DRAFT}/tabs.tsx`,
        rule: "stale-exclude",
        message: expect.stringContaining("has a story now"),
      },
      {
        file: `${UI}/gone.tsx`,
        rule: "stale-exclude",
        message: expect.stringContaining("No component"),
      },
    ]);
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

describe("story coverage of other types than .tsx", () => {
  const failures = () =>
    checkStoryCoverage({ rootDir: dir }).failures.map(
      ({ file, rule }) => `${file} ${rule}`,
    );
  beforeEach(() => writeConfig());

  it.each(["jsx", "vue", "svelte", "astro"])(
    "asks for a story of a .%s file",
    (type) => {
      write(`${UI}/card.${type}`);
      expect(checkStoryCoverage({ rootDir: dir })).toMatchObject({
        components: 1,
        failures: [
          {
            file: `${UI}/card.${type}`,
            rule: "missing-story",
            message: expect.stringContaining(
              `card.stories.${type === "jsx" ? "jsx" : "ts"}`,
            ),
          },
        ],
      });
      writeConfig({ exclude: [`${UI}/card.${type}`] });
      expect(failures()).toEqual([]);
      writeConfig();
      write(`${UI}/card.stories.js`, story("agreed"));
      expect(failures()).toEqual([]);
      write(`${DRAFT}/Card.tsx`);
      expect(failures()).toContain(`${DRAFT}/Card.tsx duplicate-name`);
    },
  );

  it.each(["ts", "js", "dart", "swift"])(
    "counts a .%s file only with a story",
    (type) => {
      write(`${UI}/card.${type}`);
      expect(checkStoryCoverage({ rootDir: dir })).toMatchObject({
        ...{ components: 0, failures: [] },
      });
      write(`${UI}/card.stories.ts`, story("proposed"));
      expect(checkStoryCoverage({ rootDir: dir }).components).toBe(1);
      expect(failures()).toEqual([`${UI}/card.stories.ts wrong-status`]);
    },
  );

  it("chooses none of two files of the same rank", () => {
    write(`${UI}/card.vue`);
    write(`${UI}/card.tsx`);
    write(`${UI}/card.stories.ts`, story("agreed"));
    const { failures: found } = checkStoryCoverage({ rootDir: dir });
    expect(found).toMatchObject([{ rule: "several-components" }]);
    expect(found[0]!.message).toContain("card.tsx and card.vue");
  });

  it("reports two stories of any of the four types", () => {
    write(`${UI}/card.vue`);
    write(`${UI}/card.stories.ts`, story("agreed"));
    write(`${UI}/card.stories.jsx`, story("agreed"));
    expect(failures()).toEqual([`${UI}/card.stories.jsx duplicate-story`]);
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

  /** Runs the contrast test alone, as Vitest would. */
  const runContrast = (
    css: string,
    colorSchemes?: string[],
    options: { scopes?: Record<string, string[]>; foreground?: string } = {},
  ) => {
    const { scopes, foreground = "text" } = options;
    write("app.css", css);
    writeConfig({ colorSchemes });
    const tests = new Map<string, () => void>();
    defineDesignKitTests({
      rootDir: dir,
      cssFiles: ["app.css"],
      pairs: [{ foreground, background: "page", use: "Text" }],
      scopes,
      test: (name, run) => tests.set(name, run),
    });
    tests.get("Design-Kit color contrast")!();
  };
  const LIGHT = ":root { --text: #000; --page: #fff; }\n";
  const BOTH = ["light", "dark"];

  it("measures a dark theme under :root.dark", () => {
    const css = `${LIGHT}:root.dark { --text: #333; --page: #222; }`;
    expect(() => runContrast(css, BOTH)).toThrow(/"Text" in scope "dark"/);
  });

  it.each([
    LIGHT,
    `${LIGHT}@media (prefers-color-scheme: dark) { :root { --page: #000; } }`,
    `${LIGHT}.night { --page: #000; }`,
    `${LIGHT}.dark { color-scheme: dark; }`,
  ])("fails when it finds no dark theme that the config lists: %#", (css) => {
    expect(() => runContrast(css, BOTH)).toThrow(
      /finds no dark theme.*pass scopes.*defineDesignKitTests\(\)/s,
    );
    // An app that passes scopes says itself what the test measures.
    expect(() =>
      runContrast(css, BOTH, { scopes: { base: [":root"] } }),
    ).not.toThrow();
  });

  it.each([[undefined], [["light"]], [["dark"]]])(
    "needs no dark selector with the color schemes %j",
    (colorSchemes) => {
      expect(() => runContrast(LIGHT, colorSchemes)).not.toThrow();
    },
  );

  it("leaves a missing config to the story coverage test", () => {
    write("app.css", LIGHT);
    let contrast = () => {};
    defineDesignKitTests({
      rootDir: dir,
      cssFiles: ["app.css"],
      pairs: [],
      test: (name, run) => {
        if (name.endsWith("contrast")) contrast = run;
      },
    });
    expect(contrast).not.toThrow();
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
    expect(stderr).toContain("npx --no -- design-kit update");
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

  const providerOptions = (options: {
    launchArgs?: string[];
    contextOptions?: Record<string, unknown>;
  }) => {
    const project = createStorybookTestProject({ rootDir: dir, ...options });
    const { browser } = project.test as {
      browser: { provider: { options: PlaywrightProviderOptions } };
    };
    return browser.provider.options;
  };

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

  describe("with a Storybook for another framework", () => {
    const setFramework = (framework: string) =>
      write(
        ".storybook/main.ts",
        `export default createStorybookMain({ framework: ${JSON.stringify(framework)} });\n`,
      );

    it("takes the plugins and the CSS options from the Vite config of the app", async () => {
      setFramework("@storybook/vue3-vite");
      write("vite.config.ts", "export default {};\n");
      const project = createStorybookTestProject({ rootDir: dir });
      expect(project.extends).toBe(join(dir, "vite.config.ts"));
      expect(await pluginsOf(project)).toEqual([
        expect.objectContaining({ name: "@storybook/addon-vitest" }),
      ]);
    });

    it("stands alone for React, and without a Vite config", async () => {
      setFramework("@storybook/vue3-vite");
      const projects = [createStorybookTestProject({ rootDir: dir })];
      write("vite.config.ts", "export default {};\n");
      setFramework("@storybook/react-vite");
      projects.push(createStorybookTestProject({ rootDir: dir }));
      for (const project of projects) {
        expect(project.extends).toBe(false);
        expect(await pluginsOf(project)).toHaveLength(2);
      }
    });
  });

  describe("in a run of design-kit review", () => {
    const run: StoryRun = {
      ...{ stories: ["ui-box--default"], width: 375, height: 812 },
      theme: "dark",
      report: "",
    };
    const start = (value: unknown) => {
      vi.stubEnv("DESIGN_KIT_STORY_RUN", JSON.stringify(value));
      return createStorybookTestProject({ rootDir: dir });
    };
    afterEach(() => vi.unstubAllEnvs());

    it("passes the size, the theme and the stories on, and turns axe off", async () => {
      const project = start(run);
      expect(project.test).toMatchObject({
        name: "storybook",
        setupFiles: [expect.stringMatching(/vitest-story-setup\.js$/)],
        provide: {
          "design-kit:story-run": run,
          "storybook/test-provided": { a11y: false },
        },
      });
      expect(await pluginsOf(project)).toMatchObject([
        { name: "@vitejs/plugin-react" },
        {
          options: {
            initialGlobals: { theme: "dark", designKitTheme: "dark" },
          },
        },
        { name: "design-kit:story-run" },
      ]);
    });

    it("sets no theme in an app that has one", async () => {
      const plugins = await pluginsOf(start({ ...run, theme: null }));
      expect(plugins[1]).toHaveProperty("options.initialGlobals", {
        designKitTheme: "none",
      });
    });

    it.each([{}, { ...run, width: "375" }, { ...run, theme: "blue" }, []])(
      "refuses the wrong value %j",
      (value) => {
        expect(() => start(value)).toThrow(/DESIGN_KIT_STORY_RUN/);
      },
    );

    it("writes the results, also an error outside of the tests", async () => {
      const report = join(dir, "report.json");
      const plugins = await pluginsOf(start({ ...run, report }));
      const reporters: Reporter[] = [];
      const { configureVitest } = plugins[2] as {
        configureVitest: (context: unknown) => void;
      };
      const context = { vitest: { config: { reporters } } };
      configureVitest(context);
      configureVitest(context);
      expect(reporters).toHaveLength(1);
      const applied = { width: 375, height: 812, theme: "dark" };
      const tests = [
        {
          meta: () => ({ storyId: "ui-box--default", designKit: applied }),
          result: () => ({ state: "failed", errors: [{ message: "No" }] }),
        },
        {
          meta: () => ({ storyId: "ui-box--open" }),
          result: () => ({ state: "skipped" }),
        },
        { meta: () => ({}), result: () => ({ state: "passed" }) },
      ];
      const modules = [
        { children: { allTests: () => tests }, errors: () => [] },
      ] as unknown as Parameters<NonNullable<Reporter["onTestRunEnd"]>>[0];
      await reporters[0]?.onTestRunEnd?.(
        modules,
        [{ name: "Error", message: "Late" }],
        "failed",
      );
      expect(readStoryRunReport(readFileSync(report, "utf8"))).toEqual({
        stories: [
          {
            ...{ id: "ui-box--default", state: "failed", errors: ["No"] },
            applied,
          },
          {
            ...{ id: "ui-box--open", state: "skipped", errors: [] },
            applied: null,
          },
        ],
        ...{ fileErrors: [], otherErrors: ["Late"], reason: "failed" },
      });
    });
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

  it("passes launchArgs to Chromium and leaves the list unchanged", () => {
    const launchArgs = ["--force-device-scale-factor=1.25"];
    const args = providerOptions({ launchArgs }).launchOptions!.args!;
    expect(args).toEqual(["--force-device-scale-factor=1.25"]);
    // The provider does this when a debugger is attached.
    args.push("--remote-debugging-port=9229");
    expect(launchArgs).toEqual(["--force-device-scale-factor=1.25"]);
  });

  it("sets no launch options without launchArgs", () => {
    expect(providerOptions({})).toEqual({});
    expect(providerOptions({ launchArgs: [] })).toEqual({});
  });

  it("passes contextOptions to the provider, beside the launch options", () => {
    const contextOptions = { locale: "en-US", reducedMotion: "reduce" };
    expect(providerOptions({ contextOptions })).toEqual({ contextOptions });
    expect(
      providerOptions({ contextOptions, launchArgs: ["--disable-gpu"] }),
    ).toEqual({ contextOptions, launchOptions: { args: ["--disable-gpu"] } });
  });

  it.each([
    [["--force-device-scale-factor=1.25"]],
    [["--disable-gpu", "--force-device-scale-factor", "1.25"]],
  ])("sets a null viewport on Vitest 4 for %j", (launchArgs) => {
    write(
      "node_modules/vitest/package.json",
      JSON.stringify({ name: "vitest", version: "4.1.0" }),
    );
    expect(providerOptions({ launchArgs }).contextOptions).toEqual({
      viewport: null,
    });
    expect(
      providerOptions({ launchArgs, contextOptions: { locale: "en-US" } })
        .contextOptions,
    ).toEqual({ viewport: null, locale: "en-US" });
  });

  // Playwright throws for a null viewport beside deviceScaleFactor or isMobile.
  it.each([
    { viewport: { width: 1280, height: 720 } },
    { viewport: undefined },
    { deviceScaleFactor: 2 },
    { isMobile: true },
  ])("sets no null viewport over %j", (contextOptions) => {
    const launchArgs = ["--force-device-scale-factor=1.25"];
    expect(
      providerOptions({ launchArgs, contextOptions }).contextOptions,
    ).toEqual(contextOptions);
  });

  it("sets no context options without contextOptions or a scale flag", () => {
    for (const options of [
      {},
      { contextOptions: {} },
      { launchArgs: ["--disable-gpu"] },
      { launchArgs: ["--force-device-scale-factor-x=1"] },
    ]) {
      expect(providerOptions(options)).not.toHaveProperty("contextOptions");
    }
  });

  describe("scale flag by Vitest version", () => {
    /** Installs a package.json for vitest without an exports map. */
    function installVitest(manifest: string | Record<string, unknown>): void {
      write(
        "node_modules/vitest/package.json",
        typeof manifest === "string"
          ? manifest
          : JSON.stringify({ name: "vitest", ...manifest }),
      );
    }

    const scale = (launchArgs: string[], contextOptions?: object) =>
      providerOptions({
        launchArgs,
        ...(contextOptions && {
          contextOptions: contextOptions as Record<string, unknown>,
        }),
      }).contextOptions;

    it.each(["5.0.0", "5.1.2", "6.0.0", "5.0.0-beta.1", "v5.2.0"])(
      "sets deviceScaleFactor and no null viewport on Vitest %s",
      (version) => {
        installVitest({ version });
        expect(scale(["--force-device-scale-factor=1.25"])).toEqual({
          deviceScaleFactor: 1.25,
        });
      },
    );

    it.each(["4.1.0", "4.0.0-beta.3", "3.2.4"])(
      "sets a null viewport on Vitest %s",
      (version) => {
        installVitest({ version });
        expect(scale(["--force-device-scale-factor=1.25"])).toEqual({
          viewport: null,
        });
      },
    );

    // A run without vitest in the app cannot be tested here: pnpm puts its own
    // vitest on NODE_PATH, and Node falls back to it.
    it.each([
      ["no version", {}],
      ["a version that is not a string", { version: 5 }],
      ["a version without a major", { version: "latest" }],
      ["invalid JSON", "{ not json"],
    ] as const)("falls back to a null viewport with %s", (_, manifest) => {
      installVitest(manifest);
      expect(scale(["--force-device-scale-factor=2"])).toEqual({
        viewport: null,
      });
    });

    it("falls back to a null viewport when vitest hides its package.json", () => {
      write(
        "node_modules/vitest/package.json",
        JSON.stringify({
          name: "vitest",
          version: "5.0.0",
          exports: { ".": "./index.js" },
        }),
      );
      expect(scale(["--force-device-scale-factor=2"])).toEqual({
        viewport: null,
      });
    });

    it("reads the value after the flag and keeps the last valid one", () => {
      installVitest({ version: "5.0.0" });
      expect(
        scale(["--disable-gpu", "--force-device-scale-factor", "1.5"]),
      ).toEqual({ deviceScaleFactor: 1.5 });
      expect(
        scale([
          "--force-device-scale-factor=2",
          "--force-device-scale-factor",
          "3",
        ]),
      ).toEqual({ deviceScaleFactor: 3 });
      expect(
        scale([
          "--force-device-scale-factor=2",
          "--force-device-scale-factor=abc",
        ]),
      ).toEqual({ deviceScaleFactor: 2 });
    });

    // Chromium reads a separate "1.25" as a page to open, and Playwright then
    // refuses to launch.
    it.each(["4.1.0", "5.0.0"])(
      "joins the flag and its value into one launch arg on Vitest %s",
      (version) => {
        installVitest({ version });
        const launchArgs = [
          "--disable-gpu",
          "--force-device-scale-factor",
          "1.25",
          "--lang=en-US",
          "--force-device-scale-factor",
          "--mute-audio",
        ];
        const copy = [...launchArgs];
        const options = providerOptions({ launchArgs });
        expect(options.launchOptions!.args).toEqual([
          "--disable-gpu",
          "--force-device-scale-factor=1.25",
          "--lang=en-US",
          "--force-device-scale-factor",
          "--mute-audio",
        ]);
        expect(launchArgs).toEqual(copy);
        expect(options.contextOptions).toEqual(
          version.startsWith("5")
            ? { deviceScaleFactor: 1.25 }
            : { viewport: null },
        );
      },
    );

    it("merges the scale with other context options", () => {
      installVitest({ version: "5.0.0" });
      expect(
        scale(["--force-device-scale-factor=1.25"], { locale: "en-US" }),
      ).toEqual({ deviceScaleFactor: 1.25, locale: "en-US" });
    });

    it.each([
      [["--force-device-scale-factor"]],
      [["--force-device-scale-factor="]],
      [["--force-device-scale-factor=0"]],
      [["--force-device-scale-factor=-1"]],
      [["--force-device-scale-factor=abc"]],
      [["--force-device-scale-factor=Infinity"]],
      [["--force-device-scale-factor=NaN"]],
      [["--force-device-scale-factor", "--disable-gpu"]],
      [["--force-device-scale-factor", " "]],
    ])("ignores the flag without a positive number: %j", (launchArgs) => {
      for (const version of ["4.1.0", "5.0.0"]) {
        installVitest({ version });
        expect(scale(launchArgs)).toBeUndefined();
      }
    });

    it.each([
      { viewport: { width: 1280, height: 720 } },
      { viewport: null },
      { viewport: undefined },
      { deviceScaleFactor: 2 },
      { isMobile: true },
    ])("keeps the caller's %j on Vitest 4 and 5", (contextOptions) => {
      for (const version of ["4.1.0", "5.0.0"]) {
        installVitest({ version });
        expect(
          scale(["--force-device-scale-factor=1.25"], contextOptions),
        ).toEqual(contextOptions);
      }
    });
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

  it("pre-bundles installed shadcn component packages and merges optimizeDeps", () => {
    write(
      "package.json",
      JSON.stringify({
        dependencies: {
          "radix-ui": "1.4.3",
          "@radix-ui/react-dialog": "1.1.0",
          "lucide-react": "0.500.0",
          "not-installed-package": "1.0.0",
        },
      }),
    );
    install("radix-ui");
    install("@radix-ui/react-dialog");
    install("lucide-react");

    const project = createStorybookTestProject({
      rootDir: dir,
      optimizeDeps: {
        include: ["custom-ui", "radix-ui"],
        exclude: ["lucide-react"],
      },
    });
    expect(project.optimizeDeps).toEqual({
      include: ["@radix-ui/react-dialog", "radix-ui", "custom-ui"],
      exclude: ["lucide-react"],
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
