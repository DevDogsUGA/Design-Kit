import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readBundle, type ReviewBundle } from "../../src/bundle/bundle-file";
import { findPlaywright, openCamera } from "../../src/bundle/camera";
import { readImages } from "../../src/bundle/images-file";
import { encodePng } from "../../src/bundle/png";
import { readTestReport } from "../../src/bundle/test-report";
import { runCli } from "../../src/cli/index";
import { pictureOf } from "../unit/image-samples";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

/** The root of a repository. The app is in `apps/web`. */
let root: string;
let app: string;
let out: string;
let printed: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-bundle-")));
  app = join(root, "apps/web");
  out = join(root, "out");
  mkdirSync(join(root, ".git"));
  printed = "";
  vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", "1");
  vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    printed += String(text);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function write(path: string, text: string, folder = app) {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), text);
}

const story = (
  title: string,
  name: string,
  importPath: string,
  tags: string[] = [],
) => {
  const id = `${title.toLowerCase().replaceAll("/", "-")}--${name.toLowerCase()}`;
  return { id, type: "story", title, name, importPath, tags };
};
const ENTRIES = [
  story("UI/Button", "Plain", "./src/components/ui/button.stories.tsx", [
    "proposed",
  ]),
  story("UI/Button", "Loud", "./src/components/ui/button.stories.tsx", [
    "proposed",
  ]),
  story("Card", "Plain", "./src/components/card.stories.tsx"),
  {
    ...story("Intro", "Docs", "./src/intro.mdx", ["unattached-mdx"]),
    type: "docs",
  },
];
const BUTTON_PROPS = {
  size: {
    name: "size",
    description: "The height.",
    type: { required: false, raw: "", name: "enum", value: ["sm", "lg"] },
    table: { type: { summary: "x" }, defaultValue: { summary: '"sm"' } },
  },
  onClick: { name: "onClick", type: { name: "function" }, control: "x" },
};

function writeProject() {
  write("package.json", '{ "name": "@acme/web" }');
  write("src/app.css", ":root { --background: white; }");
  write("src/components/ui/button.tsx", "export const Button = () => null;");
  write(
    "src/components/ui/button.stories.tsx",
    'import { Button } from "./button";\nexport default { component: Button };\nexport const Plain = {};\n',
  );
  write(
    "src/components/card.tsx",
    'import { Button } from "./ui/button";\nexport const Card = Button;',
  );
  write(
    "src/components/card.stories.tsx",
    'import { Card } from "./card";\nexport default { component: Card };\nexport const Plain = {};\n',
  );
  write("src/intro.mdx", "# Intro");
  write(
    "design-kit.json",
    JSON.stringify({
      schemaVersion: 1,
      kitVersion: "0.5.0",
      framework: "vite",
      colorSchemes: ["light", "dark"],
      paths: {
        draft: "src/components/ui-draft",
        ui: "src/components/ui",
        components: "src/components",
        routes: "src/routes",
        hooks: "src/hooks",
        theme: "src/app.css",
        foundations: "src/design",
      },
    }),
  );
  write(
    "components.json",
    JSON.stringify({
      style: "new-york",
      tailwind: { css: "src/app.css" },
      aliases: {
        components: "@/components",
        ui: "@/components/ui",
        utils: "@/lib/utils",
      },
    }),
  );
  write("tsconfig.json", '{ "compilerOptions": {} }');
}

/** A program in the place of Storybook. It writes what a build writes. */
function writeStorybook({
  entries = ENTRIES as object[],
  docgen = {
    components: { "ui-button": { id: "ui-button", argTypes: BUTTON_PROPS } },
  } as unknown,
  hasScript = true,
  program = "",
} = {}) {
  write(
    "node_modules/storybook/package.json",
    JSON.stringify({
      name: "storybook",
      exports: { "./internal/bin/dispatcher": "./bin.cjs" },
    }),
  );
  const index = {
    v: 5,
    entries: Object.fromEntries(
      entries.map((entry) => ["id" in entry ? entry.id : "", entry]),
    ),
  };
  write(
    "node_modules/storybook/bin.cjs",
    `
const { mkdirSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const [, , command, flag, out] = process.argv;
if (command !== "build" || flag !== "--output-dir") process.exit(9);
console.log("Building");
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "services/core/docgen"), { recursive: true });
const origin = process.env.DESIGN_KIT_BUNDLE_ORIGIN;
writeFileSync(join(out, "iframe.html"), ${hasScript} ? '<meta name="design-kit-bundle" content="' + origin + '">' : "");
writeFileSync(join(out, "index.html"), "manager in " + process.env.NODE_ENV);
writeFileSync(join(out, "index.json"), ${JSON.stringify(JSON.stringify(index))});
writeFileSync(join(out, "services/core/docgen/a.json"), ${JSON.stringify(JSON.stringify(docgen))});
${program}
`,
  );
}

async function bundle(...flags: string[]) {
  printed = "";
  const code = await runCli([
    "bundle",
    ...["--cwd", app, "--json", "--out", out],
    ...flags,
  ]);
  const result: unknown = JSON.parse(printed);
  return { code, result };
}
function written(): ReviewBundle {
  const reading = readBundle(readFileSync(join(out, "review.json"), "utf8"));
  if (reading.kind !== "read") throw new Error(reading.error);
  return reading.bundle;
}
const diagnostic = (id: string, message = "") => ({
  result: {
    diagnostics: [{ id, message: expect.stringContaining(message) }],
  },
});

describe("design-kit bundle", () => {
  it("writes the built Storybook and what the review page needs to know", async () => {
    writeProject();
    writeStorybook();
    write(
      "design-review.json",
      '{ "schemaVersion": 1, "designs": [{ "id": "calm", "name": "Calm" }], "items": [], "decisions": [] }',
    );
    expect(await bundle("--head", HEAD, "--base", BASE)).toMatchObject({
      code: 0,
      result: {
        command: "bundle",
        ok: true,
        created: ["../../out/review.json", "../../out/storybook"],
        diagnostics: [],
      },
    });
    expect(readdirSync(out).sort()).toEqual(["review.json", "storybook"]);
    const file = written();
    expect(file).toMatchObject({
      designKitBundle: 1,
      head: HEAD,
      base: BASE,
      app: { name: "@acme/web", path: "apps/web" },
      colorSchemes: ["light", "dark"],
      devices: { phone: { width: expect.any(Number) } },
      design: { designs: [{ id: "calm", name: "Calm" }] },
      storyTests: null,
      problems: [],
      storybook: { files: 4 },
    });
    const button = "apps/web/src/components/ui/button.stories.tsx";
    expect(file.items.map(({ story, uses }) => [story, uses])).toEqual([
      [button, []],
      ["apps/web/src/components/card.stories.tsx", [button]],
      ["apps/web/src/intro.mdx", []],
    ]);
    expect(file.items[0]).toEqual({
      story: button,
      id: "ui-button",
      name: "Button",
      group: "UI components",
      kind: "component",
      status: "proposed",
      stories: [
        { id: "ui-button--plain", slug: "plain", name: "Plain" },
        { id: "ui-button--loud", slug: "loud", name: "Loud" },
      ],
      uses: [],
      files: expect.objectContaining({
        [button]: expect.stringMatching(/^[0-9a-f]{64}$/),
        "apps/web/src/components/ui/button.tsx": expect.any(String),
      }),
      props: {
        size: {
          description: "The height.",
          type: { name: "enum", value: ["sm", "lg"] },
          table: { defaultValue: { summary: '"sm"' } },
        },
        onClick: { type: { name: "function" } },
      },
    });
    expect(file.items[1]).toMatchObject({ props: null, status: null });
    expect(file.items[2]).toMatchObject({ kind: "docs" });
  });

  it("warns about a file that GitHub does not take", async () => {
    writeProject();
    const bytes = 100 * 1024 * 1024;
    // The files have holes, so they need no space on the disk.
    writeStorybook({
      program: `
const { truncateSync } = require("node:fs");
for (const [name, size] of [["film.mp4", ${bytes + 1}], ["short.mp4", ${bytes}]]) {
  writeFileSync(join(out, name), "");
  truncateSync(join(out, name), size);
}`,
    });
    const { code, result } = await bundle();
    expect(code).toBe(0);
    expect(result).toMatchObject({
      ok: true,
      diagnostics: [
        {
          ...{ id: "bundle.file-too-large", severity: "warning" },
          message: expect.stringContaining('"storybook/film.mp4" has 104.9 MB'),
        },
      ],
    });
  });

  it("gives the preview script the origin of the page, or its own", async () => {
    writeProject();
    writeStorybook();
    const page = () => readFileSync(join(out, "storybook/iframe.html"), "utf8");
    await bundle();
    expect(page()).toContain('content="own"');
    await bundle("--page-origin", "https://example.com");
    expect(page()).toContain('content="https://example.com"');
  });

  it("makes a production build, whatever the shell says", async () => {
    writeProject();
    writeStorybook();
    vi.stubEnv("NODE_ENV", "development");
    await bundle();
    expect(readFileSync(join(out, "storybook/index.html"), "utf8")).toBe(
      "manager in production",
    );
  });

  it.each([
    ["--page-origin", "https://example.com/pr/12"],
    ["--page-origin", "*"],
    ["--head", "main"],
    ["--base", "abc1234"],
  ])("refuses %s %s", async (...flags) => {
    writeProject();
    writeStorybook();
    expect(await bundle(...flags)).toMatchObject({
      code: 2,
      ...diagnostic("cli.invalid-arguments"),
    });
    expect(existsSync(out)).toBe(false);
  });

  it("needs --out, a project and Storybook", async () => {
    expect(await runCli(["bundle", "--cwd", app, "--json"])).toBe(2);
    write("package.json", "{}");
    expect(await bundle()).toMatchObject({
      code: 2,
      ...diagnostic("config.invalid"),
    });
    writeProject();
    expect(await bundle()).toMatchObject({
      code: 2,
      ...diagnostic("bundle.no-storybook"),
    });
    expect(existsSync(out)).toBe(false);
  });

  describe("the output folder", () => {
    beforeEach(() => {
      writeProject();
      writeStorybook();
    });
    const refused = { code: 4, ...diagnostic("bundle.folder-not-empty") };

    it("can be empty, or have the bundle of an earlier run", async () => {
      mkdirSync(out);
      expect(await bundle()).toMatchObject({ code: 0 });
      expect(await bundle("--head", HEAD)).toMatchObject({
        code: 0,
        result: {
          created: [],
          updated: ["../../out/review.json", "../../out/storybook"],
        },
      });
      expect(written().head).toBe(HEAD);
    });

    it.each([
      ["another file", "notes.txt"],
      ["a new file in storybook", "storybook/notes.txt"],
      ["a changed file in storybook", "storybook/index.html"],
    ])("is refused with %s", async (_, path) => {
      await bundle();
      write(path, "mine, and longer than before", out);
      const before = readFileSync(join(out, "review.json"), "utf8");
      expect(await bundle()).toMatchObject(refused);
      expect(readFileSync(join(out, path), "utf8")).toContain("mine");
      expect(readFileSync(join(out, "review.json"), "utf8")).toBe(before);
    });

    it.each([
      ["storybook/index.html", "manager", "MANAGER"],
      ["review.json", '"name":"Button"', '"name":"BUTTON"'],
    ])("is refused when %s has an edit of the same length", async (...edit) => {
      const [path, from, to] = edit;
      await bundle();
      const text = readFileSync(join(out, path), "utf8").replace(from, to);
      write(path, text, out);
      expect(text).toContain(to);
      expect(await bundle()).toMatchObject(refused);
      expect(readFileSync(join(out, path), "utf8")).toBe(text);
    });

    it("keeps its bundle until the next one is complete", async () => {
      await bundle("--head", HEAD);
      writeStorybook({ program: "process.exit(1);" });
      expect(await bundle()).toMatchObject({ code: 3 });
      expect(written().head).toBe(HEAD);
      expect(readdirSync(root).sort()).toEqual([".git", "apps", "out"]);
      // The first run still knows its files.
      writeStorybook();
      expect(await bundle()).toMatchObject({ code: 0 });
    });

    it("comes back after a killed run moved it away", async () => {
      await bundle("--head", HEAD);
      const note = join(root, "note");
      writeStorybook({
        program: `writeFileSync(${JSON.stringify(note)}, out); process.exit(1);`,
      });
      await bundle();
      const name = /\.design-kit-[^/\\]+/.exec(readFileSync(note, "utf8"))?.[0];
      const { pid } = spawnSync(process.execPath, ["--version"]);
      const left = join(
        root,
        (name ?? "").replace(/-\d+-[0-9a-f]{8}-/, `-${pid}-00000000-`),
      );
      mkdirSync(left);
      renameSync(out, join(left, "old"));
      // The build fails, and the old bundle is back all the same.
      expect(await bundle()).toMatchObject({
        code: 3,
        result: {
          diagnostics: [
            { id: "bundle.output-restored" },
            { id: "bundle.storybook-failed" },
          ],
        },
      });
      expect(written().head).toBe(HEAD);
      expect(existsSync(left)).toBe(false);
    });

    it.runIf(process.platform === "linux")(
      "cannot be a mount point",
      async () => {
        expect(await bundle("--out", "/proc")).toMatchObject({
          code: 2,
          ...diagnostic("bundle.out-is-mount-point", "volume of a container"),
        });
      },
    );

    it("is refused when someone changes it during the build", async () => {
      await bundle();
      const page = join(out, "storybook/index.html");
      writeStorybook({
        program: `writeFileSync(${JSON.stringify(page)}, "mine");`,
      });
      expect(await bundle()).toMatchObject({
        code: 4,
        result: {
          created: [],
          updated: [],
          diagnostics: [{ id: "bundle.folder-not-empty" }],
        },
      });
      expect(readFileSync(page, "utf8")).toBe("mine");
    });

    it("is refused with a Storybook that nobody described", async () => {
      write("storybook/index.html", "mine", out);
      expect(await bundle()).toMatchObject(refused);
      write("review.json", '{ "mine": true }', out);
      expect(await bundle()).toMatchObject(refused);
      expect(readFileSync(join(out, "storybook/index.html"), "utf8")).toBe(
        "mine",
      );
    });

    it.skipIf(process.platform === "win32")(
      "is refused when it is a link, or has one",
      async () => {
        await bundle();
        symlinkSync(join(root, ".git"), join(out, "storybook/link"));
        expect(await bundle()).toMatchObject(refused);
        rmSync(out, { recursive: true });
        mkdirSync(join(root, "other"));
        symlinkSync(join(root, "other"), out);
        expect(await bundle()).toMatchObject(refused);
        expect(readdirSync(join(root, "other"))).toEqual([]);
      },
    );

    it("holds nothing after a build that fails", async () => {
      writeStorybook({
        program: 'console.error("The config is broken."); process.exit(1);',
      });
      expect(await bundle()).toMatchObject({
        code: 3,
        ...diagnostic("bundle.storybook-failed", "The config is broken."),
      });
      expect(existsSync(out)).toBe(false);
      mkdirSync(out);
      expect(await bundle()).toMatchObject({ code: 3 });
      expect(readdirSync(out)).toEqual([]);
    });
  });

  it.skipIf(process.platform === "win32")(
    "stops Storybook and leaves nothing after a stop signal",
    async () => {
      writeProject();
      const started = join(root, "started");
      writeStorybook({
        program: `writeFileSync(${JSON.stringify(started)}, String(process.pid)); setInterval(() => {}, 1000);`,
      });
      const running = bundle();
      await vi.waitFor(() => readFileSync(started, "utf8"), 10_000);
      process.emit("SIGTERM");
      expect(await running).toMatchObject({
        code: 1,
        ...diagnostic("bundle.stopped"),
      });
      const pid = Number(readFileSync(started, "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
      expect(existsSync(out)).toBe(false);
    },
    20_000,
  );

  it("leaves out only what it cannot describe, and says so", async () => {
    writeProject();
    write("design-review.json", "{ }");
    writeStorybook({
      hasScript: false,
      entries: [
        ...ENTRIES,
        story("Outside", "Plain", "../../../elsewhere/x.stories.tsx"),
      ],
      docgen: {
        components: {
          "ui-button": {
            id: "ui-button",
            argTypes: { [`${"x".repeat(400)}`]: {} },
          },
        },
      },
    });
    const { code, result } = await bundle();
    expect(code).toBe(0);
    const { items, problems, design } = written();
    expect(design).toBeNull();
    expect(items.map(({ id }) => id)).toEqual([
      "ui-button",
      "card",
      "intro--docs",
    ]);
    expect(items[0]).toMatchObject({ props: null });
    expect(problems).toEqual([
      expect.stringContaining("cannot use Inspect"),
      expect.stringContaining("props of apps/web/src/components/ui/button"),
      expect.stringContaining("elsewhere/x.stories.tsx is not in the bundle"),
      expect.stringContaining("design-review.json is left out"),
    ]);
    expect(result).toMatchObject({
      ok: true,
      diagnostics: problems.map((message) => ({
        id: "bundle.incomplete",
        severity: "warning",
        message,
      })),
    });
  });

  it("says when Storybook wrote prop types that it does not know", async () => {
    writeProject();
    writeStorybook({ docgen: { other: 1 } });
    expect((await bundle()).code).toBe(0);
    expect(written().problems).toEqual([
      expect.stringContaining("prop types in a.json"),
    ]);
  });

  it("says when an import in Sass leads to no file", async () => {
    writeProject();
    write(
      "src/components/ui/button.tsx",
      'import "./button.scss";\nexport const Button = () => null;',
    );
    write("src/components/ui/button.scss", '@use "tones";\n');
    writeStorybook();
    expect((await bundle()).code).toBe(0);
    expect(written().problems).toEqual([
      expect.stringMatching(
        /^src\/components\/ui\/button\.scss imports "tones", and .*\. Nobody can approve the items that use it\.$/,
      ),
    ]);
  });

  it("adds the results of the story tests from a report", async () => {
    writeProject();
    writeStorybook();
    const report = join(root, "report.json");
    writeFileSync(
      report,
      JSON.stringify({
        testResults: [
          {
            assertionResults: [
              { status: "passed", meta: { storyId: "ui-button--plain" } },
              { status: "passed", meta: { storyId: "gone--plain" } },
              { status: "passed", meta: {} },
            ],
          },
        ],
      }),
    );
    expect((await bundle("--story-tests", report)).code).toBe(0);
    expect(written().storyTests).toEqual([
      { story: "ui-button--plain", result: "passed", errors: [] },
    ]);
  });

  it("reads the report before it builds", async () => {
    writeProject();
    writeStorybook();
    const report = join(root, "report.json");
    expect(await bundle("--story-tests", report)).toMatchObject({
      code: 2,
      ...diagnostic("bundle.story-tests-invalid", "ENOENT"),
    });
    writeFileSync(report, "{}");
    expect(await bundle("--story-tests", report)).toMatchObject({
      code: 2,
      ...diagnostic("bundle.story-tests-invalid", "not a JSON report"),
    });
    expect(existsSync(out)).toBe(false);
  });
});

describe("design-kit bundle --images", () => {
  let base: string;
  const withImages = () => bundle("--images", "--base-bundle", base);
  const images = () => {
    const reading = readImages(readFileSync(join(out, "images.json"), "utf8"));
    if (reading.kind !== "read") throw new Error(reading.error);
    return reading.images;
  };

  /**
   * In the place of Playwright. It asks the server of the command for the
   * picture of a story, as a browser asks for a page.
   */
  function writePlaywright(launch = "") {
    write(
      "node_modules/playwright/index.js",
      `
const page = () => {
  let picture;
  return {
    async goto(address) {
      const { origin, searchParams } = new URL(address);
      const asked = await fetch(origin + "/" + searchParams.get("id") + ".png");
      if (!asked.ok) throw new Error("No picture.");
      picture = Buffer.from(await asked.arrayBuffer());
    },
    waitForFunction: async () => ({ jsonValue: async () => "ready" }),
    evaluate: async () => ({ width: 100, height: 100 }),
    waitForTimeout: async () => {},
    screenshot: async () => picture,
  };
};
const context = {
  route: async () => {},
  clock: { setFixedTime: async () => {} },
  addInitScript: async () => {},
  newPage: async () => page(),
  close: async () => {},
};
exports.chromium = {
  async launch() {
    ${launch}
    return { isConnected: () => true, newContext: async () => context, close: async () => {} };
  },
};
`,
    );
  }
  /** Every story is a box of one color. */
  const storybookWith = (colors: Record<string, [number, number, number]>) =>
    writeStorybook({
      program: Object.entries(colors)
        .map(([id, color]) => {
          const box = { x: 40, y: 40, width: 20, height: 20, color };
          const file = encodePng(pictureOf(100, 100, [box]));
          return `writeFileSync(join(out, "${id}.png"), Buffer.from("${file.toString("base64")}", "base64"));`;
        })
        .join("\n"),
    });

  beforeEach(async () => {
    writeProject();
    const color: [number, number, number] = [200, 0, 0];
    storybookWith({ "ui-button--plain": color, "ui-button--loud": color });
    await bundle("--head", BASE);
    base = join(root, "base");
    cpSync(out, base, { recursive: true });
    rmSync(out, { recursive: true });
    write("src/components/ui/button.tsx", "export const Button = () => 1;");
    storybookWith({
      "ui-button--plain": [0, 0, 200],
      "ui-button--loud": color,
      "card--plain": color,
    });
  });

  it("adds the images of items with changed files", async () => {
    writePlaywright();
    expect(await withImages()).toMatchObject({
      code: 0,
      result: {
        created: [
          ...["../../out/review.json", "../../out/storybook"],
          ...["../../out/images.json", "../../out/images"],
        ],
        diagnostics: [
          {
            id: "bundle.images-incomplete",
            severity: "warning",
            message: expect.stringContaining(
              "card.stories.tsx, plain, dark: In the version before: No picture.",
            ),
          },
        ],
      },
    });
    const found = images();
    expect(found).toMatchObject({ head: null, base: BASE, leftOut: 0 });
    expect(
      found.images.map(({ variation, theme, state }) => [
        ...[variation, theme, state],
      ]),
    ).toEqual([
      // The first one of each item comes before the others.
      ["plain", "light", "changed"],
      ["plain", "light", "failed"],
      ["plain", "dark", "changed"],
      ["loud", "light", "same"],
      ["loud", "dark", "same"],
      ["plain", "dark", "failed"],
    ]);
    expect(readdirSync(join(out, "images"))).toHaveLength(8);
    expect(found.folder.files).toBe(8);
  });

  it("replaces the images of an earlier run, and removes them without --images", async () => {
    writePlaywright();
    await withImages();
    expect(await withImages()).toMatchObject({ code: 0 });
    expect(await bundle()).toMatchObject({ code: 0 });
    expect(readdirSync(out).sort()).toEqual(["review.json", "storybook"]);
  });

  it.each([
    ["a new file in images", "images/notes.txt"],
    ["a changed images.json", "images.json"],
    ["a changed image", "images/1-after.png"],
  ])("refuses a folder with %s", async (_, path) => {
    writePlaywright();
    await withImages();
    write(path, "mine", out);
    expect(await withImages()).toMatchObject({
      ...{ code: 4, ...diagnostic("bundle.folder-not-empty") },
    });
    expect(readFileSync(join(out, path), "utf8")).toBe("mine");
  });

  it("starts no browser when no file of an item changed", async () => {
    writePlaywright('throw new Error("It started.");');
    write("src/components/ui/button.tsx", "export const Button = () => null;");
    expect(await withImages()).toMatchObject({
      code: 0,
      result: { diagnostics: [] },
    });
    expect(images().images).toEqual([]);
  });

  it("takes images when only a public file changed that a component names", async () => {
    const git = (...args: string[]) =>
      expect(spawnSync("git", args, { cwd: root }).status).toBe(0);
    rmSync(join(root, ".git"), { recursive: true });
    git("init", "--quiet");
    writePlaywright();
    write(
      "src/components/ui/button.tsx",
      'export const Button = () => "/icons/one.png";',
    );
    write("public/icons/one.png", "one");
    write("public/icons/two.png", "one");
    git("add", "apps/web/public", "apps/web/src");
    rmSync(out, { recursive: true, force: true });
    await bundle("--head", BASE);
    rmSync(base, { recursive: true });
    cpSync(out, base, { recursive: true });

    write("public/icons/two.png", "two");
    expect(await withImages()).toMatchObject({ code: 0 });
    expect(images().images).toEqual([]);
    write("public/icons/one.png", "two");
    expect(await withImages()).toMatchObject({ code: 0 });
    // Card uses Button.
    expect(new Set(images().images.map(({ story }) => story))).toEqual(
      new Set([
        "apps/web/src/components/ui/button.stories.tsx",
        "apps/web/src/components/card.stories.tsx",
      ]),
    );
  });

  /** The bundle is complete in each case, and has no images. */
  it.each([
    [
      "the app has no Playwright",
      () => {
        // pnpm lets this process find the packages of the kit, so the app needs
        // its own ones, and those have no browser.
        for (const name of [
          "playwright",
          "@playwright/test",
          "playwright-core",
        ])
          write(`node_modules/${name}/index.js`, "");
      },
      "has no Playwright",
    ],
    [
      "there is no Chromium",
      () => writePlaywright('throw new Error("Executable doesn\'t exist");'),
      "Executable doesn't exist",
    ],
    [
      "there is no bundle of the base",
      () => rmSync(base, { recursive: true }),
      "no bundle of the base",
    ],
    [
      "the base is damaged",
      () => writeFileSync(join(base, "review.json"), "{}"),
      "In the base",
    ],
    [
      "the base has no Storybook",
      () => rmSync(join(base, "storybook"), { recursive: true }),
      "no built Storybook",
    ],
    [
      "the base has a link",
      () => {
        writePlaywright();
        // It leads to the folder that has the link, so nobody may follow it.
        symlinkSync(root, join(base, "storybook/link"));
      },
      "has a link in it",
    ],
  ])("still writes the bundle when %s", async (_, prepare, message) => {
    prepare();
    expect(await withImages()).toMatchObject({
      code: 0,
      ...diagnostic("bundle.no-images", message),
    });
    expect(readdirSync(out).sort()).toEqual(["review.json", "storybook"]);
  });

  describe("the camera", () => {
    const view = { viewMode: "story", theme: "light" } as const;
    async function open(launch = "") {
      writePlaywright(launch);
      const chromium = findPlaywright(app);
      if (!chromium) throw new Error("There is no Playwright.");
      const storybook = join(base, "storybook");
      return openCamera({
        ...{ chromium, storybooks: { base: storybook, head: storybook } },
        ...{ size: { width: 100, height: 100 }, closeTime: 20 },
      });
    }

    it("reads no file through a link", async () => {
      write("secret.png", "secret", root);
      symlinkSync(root, join(base, "storybook/link"));
      const camera = await open();
      const take = (id: string) => camera.take("base", { ...view, id });
      await expect(take("ui-button--plain")).resolves.toBeDefined();
      await expect(take("link/secret")).rejects.toThrow("No picture.");
      await camera.close();
    });

    it("uses a browser no more that did not stop", async () => {
      const camera = await open(`
        const never = () => new Promise(() => {});
        context.close = never;
        return { isConnected: () => true, newContext: async () => context, close: never };
      `);
      const take = () =>
        camera.take("head", { ...view, id: "ui-button--plain" });
      await expect(take()).resolves.toBeDefined();
      await expect(take()).rejects.toThrow("did not stop");
      await camera.close();
    });
  });

  it("takes no images of another commit than --base", async () => {
    writePlaywright();
    expect(
      await bundle("--images", "--base-bundle", base, "--base", HEAD),
    ).toMatchObject({
      code: 0,
      ...diagnostic("bundle.no-images", "another commit"),
    });
  });

  it("needs both flags, and two separate folders", async () => {
    for (const flags of [["--images"], ["--base-bundle", base]])
      expect(await bundle(...flags)).toMatchObject({
        code: 2,
        ...diagnostic("cli.invalid-arguments", "need each other"),
      });
    out = base;
    expect(await withImages()).toMatchObject({
      code: 2,
      ...diagnostic("bundle.folders-overlap"),
    });
    expect(existsSync(join(base, "review.json"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "finds that both folders are one through a link",
    async () => {
      symlinkSync(root, join(root, "link"));
      out = join(root, "link/base/new");
      expect(await withImages()).toMatchObject({
        code: 2,
        ...diagnostic("bundle.folders-overlap"),
      });
    },
  );
});

describe("readTestReport", () => {
  const test = (
    storyId: string,
    status: string,
    ...failureMessages: string[]
  ) => ({
    status,
    failureMessages,
    meta: { storyId },
  });
  const read = (...testResults: object[]) =>
    readTestReport(JSON.stringify({ testResults }), "/repo/app");

  it("joins the two themes of a story, and a failure wins", () => {
    expect(
      read(
        {
          assertionResults: [
            test("a--b", "failed", "Dark"),
            test("c--d", "skipped"),
          ],
        },
        { assertionResults: [test("a--b", "passed"), test("c--d", "passed")] },
        { assertionResults: [test("e--f", "todo")] },
      ),
    ).toEqual({
      ok: true,
      problems: [],
      tests: [
        { story: "a--b", result: "failed", errors: ["Dark"] },
        { story: "c--d", result: "passed", errors: [] },
        { story: "e--f", result: "skipped", errors: [] },
      ],
    });
  });

  it("shortens the errors", () => {
    const report = read({
      assertionResults: [
        test(
          "a--b",
          "failed",
          "\u001b[31mExpected 1\u001b[39m\nReceived 2\n    at /repo/app/a.ts:1:2",
          ...["1", "2", "3", "4", "5", "5"],
        ),
      ],
    });
    expect(report).toMatchObject({
      tests: [{ errors: ["Expected 1\nReceived 2", "1", "2", "3", "4"] }],
    });
  });

  it("reports a file that did not run", () => {
    expect(
      read({
        name: "/repo/app/src/a.stories.tsx",
        status: "failed",
        message: "Cannot find x",
        assertionResults: [],
      }),
    ).toMatchObject({
      tests: [],
      problems: ["src/a.stories.tsx did not run. Cannot find x"],
    });
  });
});
