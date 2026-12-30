import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, normalize } from "node:path";
import { ts } from "ts-morph";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AddDeps, runAdd } from "../../src/cli/add";
import { runDoctor } from "../../src/cli/doctor";
import type { ShadcnBase, StoryBase } from "../../src/core/bases";
import type {
  AddOptions,
  CommandResult,
  RunAddFn,
} from "../../src/core/cli-types";
import { DEFAULT_PATHS, readDesignKitConfig } from "../../src/core/config";
import {
  type CommandOutput,
  type RunCommand,
  sha256,
} from "../../src/core/transaction";
import {
  LUCIDE_REACT_VERSION,
  SHADCN_VERSION,
  storyRegistryUrl,
} from "../../src/core/upstream";
import { checkStoryCoverage } from "../../src/vitest/story-coverage";
import { readMetaTags } from "../../src/vitest/story-meta";

const DRAFT = DEFAULT_PATHS.draft;
const UI = DEFAULT_PATHS.ui;
const THEME = "src/app.css";
const THEME_CSS =
  "@theme {\n  --text-section: 2rem;\n}\n:root {\n  --card: #fff;\n}\n";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "design-kit-add-"));
  write(".git/HEAD", "ref: refs/heads/main\n");
  write("package.json", {
    name: "app",
    packageManager: "pnpm@12.21.0",
    dependencies: { react: "19.3.1" },
  });
  write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  write("tsconfig.json", {
    compilerOptions: { paths: { "~/*": ["./src/*"] } },
  });
  writeComponentsJson("radix-nova");
  write("design-kit.json", {
    schemaVersion: 1,
    kitVersion: "0.1.0",
    framework: "vite",
    paths: { ...DEFAULT_PATHS, theme: THEME },
  });
  write(THEME, THEME_CSS);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function writeComponentsJson(style: string): void {
  write("components.json", {
    style,
    tailwind: { css: THEME },
    aliases: {
      components: "~/components",
      ui: "~/components/ui",
      utils: "~/lib/cn",
      hooks: "~/hooks",
    },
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

const OK: CommandOutput = { status: 0, signal: null, stdout: "", stderr: "" };

const component = (name: string, imports = "") =>
  `import { cn } from "cn";\n${imports}\nfunction ${pascal(name)}() {\n  return <div className={cn("p-1")} />;\n}\n\nexport { ${pascal(name)} };\n`;
const pascal = (name: string) =>
  name.replace(/(^|-)(\w)/g, (_match, _dash, letter: string) =>
    letter.toUpperCase(),
  );

/** A story as a registry item brings it along. */
const includedStory =
  'import preview from "~/.storybook/preview";\nconst meta = preview.meta({ tags: ["autodocs"] });\nexport default meta;\nexport const Theirs = meta.story();\n';

/**
 * Stands in for the package manager. Each shadcn name maps to the files that
 * shadcn writes for it. Any other command is recorded and succeeds.
 */
function fakeCommands(
  items: Record<string, Record<string, string>>,
  onShadcn?: (names: string[]) => CommandOutput | void,
) {
  return vi.fn<RunCommand>((_command, args) => {
    const start = args.indexOf(`shadcn@${SHADCN_VERSION}`);
    if (start === -1) return OK;
    const names = args.slice(start + 2, args.indexOf("--path"));
    const output = onShadcn?.(names);
    if (output) return output;
    for (const name of names) {
      for (const [path, content] of Object.entries(items[name] ?? {})) {
        write(path.includes("/") ? path : `${DRAFT}/${path}`, content);
      }
    }
    return OK;
  });
}

const commandLines = (run: ReturnType<typeof fakeCommands>) =>
  run.mock.calls.map(([command, args]) => [command, ...args].join(" "));

const registryStory = (
  name: string,
  imports: readonly string[] = [],
  base: ShadcnBase = "radix",
) => ({
  registryDependencies: [name, ...imports],
  files: [
    {
      path: `registry/ui/${name}-story/${name}-${base}.stories.tsx`,
      target: `@ui/${name}.stories.tsx`,
      content: `import preview from "@/.storybook/preview";
import { ${pascal(name)} } from "@/components/ui/${name}";
${imports.map((other) => `import { ${pascal(other)} } from "@/components/ui/${other}";`).join("\n")}

const meta = preview.meta({
  id: "ui-${base}-${name}",
  component: ${pascal(name)},
  tags: ["autodocs"],
});
export default meta;
export const Default = meta.story();
`,
    },
  ],
});

/** Serves registry stories. Every other URL is a 404. */
function fakeFetch(
  stories: Record<string, unknown> = {},
  base: StoryBase = "radix",
) {
  return vi.fn<typeof fetch>(async (url) => {
    const name = Object.keys(stories).find(
      (key) => storyRegistryUrl(key, base) === String(url),
    );
    return name
      ? new Response(JSON.stringify(stories[name]))
      : new Response("", { status: 404 });
  });
}

function add(
  components: string | readonly string[],
  deps: AddDeps = {},
  options: Partial<AddOptions> = {},
): Promise<CommandResult> {
  return runAdd(
    {
      cwd: dir,
      components: [components].flat(),
      yes: true,
      json: true,
      dryRun: false,
      withStoryDeps: false,
      stories: true,
      ...options,
    },
    { log: () => {}, fetch: fakeFetch(), ...deps },
  );
}

const notCalled = () =>
  vi.fn<RunCommand>(() => {
    throw new Error("No command may run.");
  });

it("matches the RunAddFn contract", () => {
  const contract: RunAddFn = runAdd;
  expect(contract).toBe(runAdd);
});

describe("input", () => {
  it.each([
    "Button",
    "--overwrite",
    "../x",
    "a b",
    "button_x",
    "file:///x",
    "@",
  ])("refuses the name %j", async (name) => {
    const result = await add(["button", name], { runCommand: notCalled() });
    expect(result).toMatchObject({ ok: false, exitCode: 2 });
    expect(result.diagnostics.map(({ id }) => id)).toEqual([
      "add.invalid-name",
    ]);
  });

  it.each([UI, DRAFT])(
    "refuses a name that differs from the file in %s only in case",
    async (folder) => {
      write(`${folder}/button.tsx`, component("button"));
      write("design-kit.json", {
        ...(JSON.parse(read("design-kit.json")) as object),
        storyCoverage: { exclude: [`${folder}/button.tsx`] },
      });
      const result = await add("Button", { runCommand: notCalled() });
      expect(result).toMatchObject({ ok: false, exitCode: 2 });
      expect(result.diagnostics[0]?.id).toBe("add.invalid-name");
    },
  );

  it("exits 2 when a config file is missing or invalid", async () => {
    write("components.json", "{");
    expect((await add("Button")).diagnostics[0]?.id).toBe("components.invalid");
    expect((await add("../x")).diagnostics[0]?.id).toBe("add.invalid-name");
    expect((await add("button")).diagnostics[0]?.id).toBe("components.invalid");
    rmSync(join(dir, "design-kit.json"));
    const result = await add("button");
    expect(result).toMatchObject({ ok: false, exitCode: 2 });
    expect(result.diagnostics[0]?.id).toBe("config.invalid");
  });

  it.each([false, true])(
    "exits 2 when the theme paths differ, with dryRun %s",
    async (dryRun) => {
      write("components.json", {
        ...(JSON.parse(read("components.json")) as object),
        tailwind: { css: "src/other.css" },
      });
      write("src/other.css", THEME_CSS);
      const before = readTree();
      const result = await add(
        "button",
        { runCommand: notCalled() },
        { dryRun },
      );
      expect(result).toMatchObject({ ok: false, exitCode: 2 });
      expect(result.diagnostics).toEqual([
        expect.objectContaining({
          id: "config.invalid",
          message: expect.stringMatching(/src\/app\.css.*src\/other\.css/),
        }),
      ]);
      expect(readTree()).toEqual(before);
    },
  );

  it("accepts the same theme path in another form", async () => {
    write("components.json", {
      ...(JSON.parse(read("components.json")) as object),
      tailwind: { css: `./${THEME}` },
    });
    const run = fakeCommands({ button: { "button.tsx": component("button") } });
    expect((await add("button", { runCommand: run })).exitCode).toBe(0);
  });

  it("skips approved components and drafts that have a story", async () => {
    write(`${UI}/button.tsx`, "");
    write(`${DRAFT}/card.tsx`, "");
    write(`${DRAFT}/card.stories.tsx`, "");
    const before = readTree();
    const result = await add(["button", "card", "@acme/card"], {
      runCommand: notCalled(),
    });
    expect(result).toMatchObject({ ok: true, exitCode: 0, created: [] });
    expect(result.skipped).toEqual([
      { path: `${UI}/button.tsx`, reason: "approved" },
      { path: `${DRAFT}/card.tsx`, reason: "draft-exists" },
      { path: `${DRAFT}/card.tsx`, reason: "draft-exists" },
    ]);
    expect(readTree()).toEqual(before);
  });
});

describe("shadcn command", () => {
  it.each([
    [{ packageManager: "npm@11.0.0" }, undefined, "npx --yes"],
    [{ packageManager: "pnpm@12.21.0" }, undefined, "pnpm dlx"],
    [{ packageManager: "yarn@4.18.0" }, "__metadata:\n", "yarn dlx"],
    [{}, "# yarn lockfile v1\n", "npx --yes"],
    [{ packageManager: "bun@1.3.0" }, undefined, "bunx"],
  ])("uses the runner of %j", async (manifest, yarnLock, runner) => {
    write("package.json", manifest);
    rmSync(join(dir, "pnpm-lock.yaml"));
    if (yarnLock) write("yarn.lock", yarnLock);
    const run = fakeCommands({ button: { "button.tsx": component("button") } });
    expect((await add("button", { runCommand: run })).exitCode).toBe(0);
    expect(commandLines(run)).toEqual([
      `${runner} shadcn@${SHADCN_VERSION} add button --path ${DRAFT} --yes --overwrite`,
    ]);
    // Without `input` or `stdio`, runCommand closes stdin.
    expect(run.mock.calls[0]?.[2]).toEqual({ cwd: dir });
  });

  it("exits 3 and restores everything when a requested file is missing", async () => {
    const before = readTree();
    const run = fakeCommands({}, () => {
      write("package.json", "changed");
      write("pnpm-lock.yaml", "changed");
      write(`${DRAFT}/label.tsx`, component("label"));
      return { ...OK, stdout: "\u001b[31mitem not found\u001b[39m" };
    });
    const result = await add("button", { runCommand: run });
    expect(result).toMatchObject({ ok: false, exitCode: 3, created: [] });
    expect(result.diagnostics).toEqual([
      {
        id: "add.shadcn-failed",
        severity: "error",
        message:
          "shadcn did not add button.\nThe command exited with code 0.\nitem not found",
      },
    ]);
    expect(result.nextSteps).toEqual([
      expect.stringContaining('Run "pnpm install"'),
    ]);
    expect(readTree()).toEqual(before);
  });

  it.each([
    ["a failed exit", { ...OK, status: 1, stderr: "no network" }],
    ["a signal", { ...OK, status: null, signal: "SIGINT" as const }],
    ["a missing command", { ...OK, status: null, error: new Error("ENOENT") }],
  ])("exits 3 after %s, even when the file exists", async (_label, output) => {
    const before = readTree();
    const run = fakeCommands({}, () => {
      write(`${DRAFT}/button.tsx`, component("button"));
      return output;
    });
    const result = await add("button", { runCommand: run });
    expect(result.exitCode).toBe(3);
    expect(result.nextSteps).toEqual([]);
    expect(readTree()).toEqual(before);
  });

  it("accepts any new component for a URL, and gives it a fallback story", async () => {
    const url = "https://example.com/r/fancy.json";
    const fetch = fakeFetch();
    const run = fakeCommands({
      [url]: { "fancy-card.tsx": component("fancy-card") },
    });
    const result = await add(url, { runCommand: run, fetch });
    expect(result.created).toEqual([
      `${DRAFT}/fancy-card.stories.tsx`,
      `${DRAFT}/fancy-card.tsx`,
    ]);
    expect(fetch).not.toHaveBeenCalled();
    expect(readDesignKitConfig(dir).upstreamComponents).toEqual({
      "fancy-card": {
        hash: sha256(component("fancy-card")),
        shadcnVersion: SHADCN_VERSION,
        source: url,
      },
    });

    const empty = await add("https://example.com/none.json", {
      runCommand: fakeCommands({}),
    });
    expect(empty.exitCode).toBe(3);
  });

  it("runs shadcn's own registry apart from other sources", async () => {
    const run = fakeCommands({
      button: { "button.tsx": component("button") },
      "@acme/hero": { "hero.tsx": component("hero") },
    });
    const result = await add(["@acme/hero", "button"], { runCommand: run });
    expect(result.exitCode).toBe(0);
    expect(run).toHaveBeenCalledTimes(2);
    expect(readDesignKitConfig(dir).upstreamComponents).toEqual({
      button: recordOf("button"),
      hero: { ...recordOf("hero"), source: "@acme/hero" },
    });
  });

  const recordOf = (name: string) => ({
    hash: sha256(component(name)),
    shadcnVersion: SHADCN_VERSION,
  });

  it("records what each item brought, by the item that a person asked for", async () => {
    const url = "https://example.com/r/list.json";
    const items = {
      "@acme/hero": {
        "hero.tsx": component("hero"),
        "badge.tsx": component("badge"),
        "logo.tsx": component("logo"),
      },
      // shadcn writes no file again that is already the same.
      "@acme/badge": {},
      [url]: { "list.tsx": component("list"), "logo.tsx": "// Another.\n" },
    };
    const result = await add(Object.keys(items), {
      runCommand: fakeCommands(items),
    });
    expect(result).toMatchObject({ exitCode: 0, diagnostics: [] });
    expect(readDesignKitConfig(dir).upstreamComponents).toEqual({
      hero: { ...recordOf("hero"), source: "@acme/hero" },
      badge: { ...recordOf("badge"), source: "@acme/badge" },
      logo: { ...recordOf("logo"), source: "@acme/hero" },
      list: { ...recordOf("list"), source: url },
    });
  });

  it.each([
    ["https://example.com/r/hero.json?token=secret", "/r/hero.json"],
    ["https://example.com/r/hero.json#secret", "/r/hero.json"],
    ["https://me:secret@example.com/r/hero.json", "/r/hero.json"],
    ["https://example.com?token=secret", "/"],
  ])("records nothing for %s and says so", async (url, path) => {
    write("design-kit.json", {
      ...(JSON.parse(read("design-kit.json")) as object),
      // The file of this one is gone.
      upstreamComponents: { hero: recordOf("hero"), card: recordOf("card") },
    });
    const result = await add(url, {
      runCommand: fakeCommands({ [url]: { "hero.tsx": component("hero") } }),
    });
    expect(result).toMatchObject({
      exitCode: 0,
      diagnostics: [
        {
          id: "add.source-not-recorded",
          severity: "info",
          message: expect.stringContaining(`https://example.com${path} came`),
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(read("design-kit.json")).not.toContain("secret");
    expect(readDesignKitConfig(dir).upstreamComponents).toEqual({
      card: recordOf("card"),
    });
  });

  it("records a local file without a source", async () => {
    const file = "./registry/hero.json";
    const run = fakeCommands({ [file]: { "hero.tsx": component("hero") } });
    expect((await add(file, { runCommand: run })).exitCode).toBe(0);
    expect(commandLines(run)[0]).toContain(`add ${file} --path`);
    expect(readDesignKitConfig(dir).upstreamComponents).toEqual({
      hero: { ...recordOf("hero"), source: null },
    });
  });

  it("refuses the same name from a second registry", async () => {
    const run = fakeCommands({
      "@acme/hero": { "hero.tsx": component("hero") },
      "@other/hero": { "hero.tsx": "// Another.\n" },
    });
    await add("@acme/hero", { runCommand: run });
    const before = readTree();
    const result = await add("@other/hero", { runCommand: notCalled() });
    expect(result.skipped).toEqual([
      { path: `${DRAFT}/hero.tsx`, reason: "draft-exists" },
    ]);
    expect(readTree()).toEqual(before);
  });
});

describe("corrections", () => {
  it("restores a draft that shadcn overwrote", async () => {
    const edited = `${component("button")}// local edit\n`;
    write(`${DRAFT}/button.tsx`, edited);
    write(`${DRAFT}/button.stories.tsx`, "// local story\n");
    const run = fakeCommands({
      dialog: {
        "button.tsx": component("button"),
        "dialog.tsx": component(
          "dialog",
          'import { Button } from "~/components/ui/button";',
        ),
      },
    });
    const result = await add("dialog", { runCommand: run });
    expect(read(`${DRAFT}/button.tsx`)).toBe(edited);
    expect(read(`${DRAFT}/button.stories.tsx`)).toBe("// local story\n");
    expect(result.created).toEqual([
      `${DRAFT}/dialog.stories.tsx`,
      `${DRAFT}/dialog.tsx`,
    ]);
    // shadcn writes the ui alias, but this button is still a draft.
    expect(read(`${DRAFT}/dialog.tsx`)).toContain('from "./button"');
  });

  it.each([
    "./button",
    "~/components/ui-draft/button",
    "~/components/ui/button",
  ])(
    "removes a draft copy of an approved component imported as %s",
    async (specifier) => {
      write(`${UI}/button.tsx`, "// approved\n");
      const run = fakeCommands({
        "alert-dialog": {
          "button.tsx": component("button"),
          "alert-dialog.tsx": component(
            "alert-dialog",
            `import { Button } from "${specifier}";`,
          ),
        },
      });
      const result = await add("alert-dialog", { runCommand: run });
      expect(exists(`${DRAFT}/button.tsx`)).toBe(false);
      expect(exists(`${DRAFT}/button.stories.tsx`)).toBe(false);
      expect(read(`${UI}/button.tsx`)).toBe("// approved\n");
      expect(read(`${DRAFT}/alert-dialog.tsx`)).toContain(
        'import { Button } from "~/components/ui/button";',
      );
      expect(result.created).not.toContain(`${DRAFT}/button.tsx`);
      expect(Object.keys(readDesignKitConfig(dir).upstreamComponents!)).toEqual(
        ["alert-dialog"],
      );
    },
  );

  it.each(["./use-mobile", "~/components/ui-draft/use-mobile"])(
    "moves a hook imported as %s to the hooks folder",
    async (specifier) => {
      const run = fakeCommands({
        sidebar: {
          "use-mobile.ts": "export const useIsMobile = () => false;\n",
          "sidebar.tsx": component(
            "sidebar",
            `import { useIsMobile } from "${specifier}";`,
          ),
        },
      });
      const result = await add("sidebar", { runCommand: run });
      expect(exists(`${DRAFT}/use-mobile.ts`)).toBe(false);
      expect(read("src/hooks/use-mobile.ts")).toContain("useIsMobile");
      expect(read(`${DRAFT}/sidebar.tsx`)).toContain(
        'import { useIsMobile } from "~/hooks/use-mobile";',
      );
      expect(result.created).toEqual([
        `${DRAFT}/sidebar.stories.tsx`,
        `${DRAFT}/sidebar.tsx`,
        "src/hooks/use-mobile.ts",
      ]);
    },
  );

  it("keeps a hook that the project already has", async () => {
    write("src/hooks/use-mobile.tsx", "// local hook\n");
    const run = fakeCommands({
      sidebar: {
        "use-mobile.ts": "export const useIsMobile = () => false;\n",
        "sidebar.tsx": component(
          "sidebar",
          'import { useIsMobile } from "./use-mobile";',
        ),
      },
    });
    await add("sidebar", { runCommand: run });
    expect(read("src/hooks/use-mobile.tsx")).toBe("// local hook\n");
    expect(exists("src/hooks/use-mobile.ts")).toBe(false);
    expect(exists(`${DRAFT}/use-mobile.ts`)).toBe(false);
    expect(read(`${DRAFT}/sidebar.tsx`)).toContain('"~/hooks/use-mobile"');
  });

  it("writes the registry story under its own name with the right imports", async () => {
    const run = fakeCommands({ button: { "button.tsx": component("button") } });
    const result = await add("button", {
      runCommand: run,
      fetch: fakeFetch({ button: registryStory("button") }),
    });
    expect(result).toMatchObject({ exitCode: 0, diagnostics: [] });
    expect(result.created).toEqual([
      `${DRAFT}/button.stories.tsx`,
      `${DRAFT}/button.tsx`,
    ]);
    const story = read(`${DRAFT}/button.stories.tsx`);
    expect(story.split("\n").slice(0, 3)).toEqual([
      `// Source: ${storyRegistryUrl("button")} (MIT)`,
      'import preview from "#.storybook/preview";',
      'import { Button } from "./button";',
    ]);
    expect(story).toContain('id: "ui-radix-button"');
    expect([...readMetaTags(story, "x.tsx")]).toEqual(["autodocs", "proposed"]);
  });

  describe("an alias from imports in package.json", () => {
    const setImports = (imports: Record<string, unknown>) => {
      write("package.json", {
        name: "app",
        type: "module",
        packageManager: "pnpm@12.21.0",
        imports: { "#.storybook/*": "./.storybook/*.ts", ...imports },
        dependencies: { react: "19.3.1" },
      });
      write("components.json", {
        style: "radix-nova",
        tailwind: { css: THEME },
        aliases: { components: "~/components", ui: "#ui", utils: "~/lib/cn" },
      });
    };
    /** The file that TypeScript finds for an import of a draft. */
    const resolveType = (specifier: string) => {
      const { resolvedModule } = ts.resolveModuleName(
        specifier,
        join(dir, DRAFT, "dialog.stories.tsx"),
        {
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          jsx: ts.JsxEmit.ReactJSX,
        },
        ts.sys,
      );
      // TypeScript writes "/" on Windows too.
      return resolvedModule && normalize(resolvedModule.resolvedFileName);
    };

    it.each<[string, Record<string, unknown>]>([
      ["#ui/button", { "#ui/*": `./${UI}/*.tsx` }],
      [
        "#ui/button",
        {
          "#ui/*": {
            production: `./${UI}/*.tsx`,
            default: `./${UI}/*.tsx`,
          },
        },
      ],
      [
        "../ui/button",
        {
          "#ui/*": {
            production: "./src/legacy/*.tsx",
            default: `./${UI}/*.tsx`,
          },
        },
      ],
      ["#ui/button", { "#ui": `./${UI}/index.ts`, "#ui/*": `./${UI}/*.tsx` }],
      ["../ui/button", { "#ui/*": `./${UI}/*` }],
      ["../ui/button", { "#ui": `./${UI}` }],
      ["../ui/button", { "#ui": `./${UI}/index.ts` }],
      [
        "../ui/button",
        { "#ui": `./${UI}/index.ts`, "#ui/*.js": `./${UI}/*.tsx` },
      ],
      ["../ui/button", { "#ui/*": `./${UI}/*.ts` }],
      [
        "../ui/button",
        { "#ui/*": `./${UI}/*.tsx`, "#ui/button": "./src/legacy/button.tsx" },
      ],
    ])("imports %s with the imports %j", async (specifier, imports) => {
      setImports(imports);
      write(`${UI}/index.ts`, 'export * from "./button";\n');
      write(`${UI}/button.tsx`, component("button"));
      write("src/legacy/button.tsx", component("button"));
      // shadcn leaves an import that it cannot place.
      const source = component(
        "dialog",
        'import { Button } from "~/components/ui-draft/button";',
      );
      const run = fakeCommands({ dialog: { "dialog.tsx": source } });
      const result = await add("dialog", {
        runCommand: run,
        fetch: fakeFetch({ dialog: registryStory("dialog", ["button"]) }),
      });
      expect(result).toMatchObject({ exitCode: 0, diagnostics: [] });
      for (const file of ["dialog.tsx", "dialog.stories.tsx"])
        expect(read(`${DRAFT}/${file}`)).toContain(
          `import { Button } from "${specifier}";`,
        );
      expect(resolveType(specifier)).toBe(join(dir, UI, "button.tsx"));
    });

    it("corrects an import from shadcn that finds no file", async () => {
      setImports({
        "#ui/*": `./${UI}/*.ts`,
        "#hooks/*": "./src/hooks/*",
        "#lib/*": "./src/lib/*",
      });
      write("components.json", {
        style: "radix-nova",
        tailwind: { css: THEME },
        aliases: {
          ...{ components: "~/components", ui: "#ui" },
          ...{ hooks: "#hooks", utils: "#lib/helpers" },
        },
      });
      write("src/lib/helpers.ts", "export const cn = String;\n");
      write("src/hooks/use-x.ts", "export const useX = 1;\n");
      write(`${UI}/button.tsx`, component("button"));
      const source = component(
        "dialog",
        'import { Button } from "#ui/button";\nimport { useX } from "#hooks/use-x";\nimport { cn } from "cn";',
      );
      await add("dialog", {
        runCommand: fakeCommands({ dialog: { "dialog.tsx": source } }),
      });
      const text = read(`${DRAFT}/dialog.tsx`);
      for (const specifier of [
        "../ui/button",
        "../../hooks/use-x",
        "../../lib/helpers",
      ]) {
        expect(text).toContain(`from "${specifier}"`);
        expect(resolveType(specifier)).toBeDefined();
      }
    });

    it.each([true, false])(
      "stops before shadcn when shadcn cannot find the alias, with dryRun %s",
      async (dryRun) => {
        setImports({ "#ui/*.js": `./${UI}/*.tsx` });
        const before = readTree();
        const result = await add(
          "dialog",
          { runCommand: notCalled() },
          { dryRun },
        );
        expect(result).toMatchObject({ ok: false, exitCode: 2 });
        expect(result.diagnostics).toEqual([
          expect.objectContaining({
            id: "components.invalid",
            file: "components.json",
            message: expect.stringContaining(
              `Add the entry "#ui/*": "./${UI}/*.tsx"`,
            ),
          }),
        ]);
        expect(readTree()).toEqual(before);
      },
    );

    it("writes a story without shadcn, also when shadcn cannot find the alias", async () => {
      setImports({ "#ui/*.js": `./${UI}/*.tsx` });
      write(`${DRAFT}/dialog.tsx`, component("dialog"));
      const result = await add("dialog", { runCommand: notCalled() });
      expect(result).toMatchObject({
        exitCode: 0,
        created: [`${DRAFT}/dialog.stories.tsx`],
      });
    });
  });

  it("corrects a story that a registry item brings along", async () => {
    const run = fakeCommands({
      "@acme/hero": {
        "hero.tsx": component("hero"),
        "hero-radix.stories.tsx": includedStory,
      },
    });
    const result = await add("@acme/hero", { runCommand: run });
    expect(result.created).toEqual([
      `${DRAFT}/hero.stories.tsx`,
      `${DRAFT}/hero.tsx`,
    ]);
    const story = read(`${DRAFT}/hero.stories.tsx`);
    expect(story).toContain('from "#.storybook/preview"');
    expect(story).toContain("Theirs");
    expect([...readMetaTags(story, "x.tsx")]).toEqual(["autodocs", "proposed"]);
  });

  it.each([true, false])(
    "keeps a story from before the run, with stories %s",
    async (stories) => {
      const edited = "// edited story\n";
      write(`${DRAFT}/button.stories.tsx`, edited);
      const run = fakeCommands({
        button: {
          "button.tsx": component("button"),
          "button-radix.stories.tsx": includedStory,
        },
      });
      const result = await add("button", { runCommand: run }, { stories });
      expect(result).toMatchObject({ exitCode: 0, diagnostics: [] });
      expect(result.created).toEqual([`${DRAFT}/button.tsx`]);
      expect(result.updated).toEqual(["design-kit.json"]);
      expect(read(`${DRAFT}/button.stories.tsx`)).toBe(edited);
      expect(exists(`${DRAFT}/button-radix.stories.tsx`)).toBe(false);
    },
  );

  it("keeps an included story of the same name as an older one", async () => {
    const valid = includedStory.replace("Theirs", "Ours");
    write(`${DRAFT}/button.stories.tsx`, valid);
    const run = fakeCommands({
      button: {
        "button.tsx": component("button"),
        "button.stories.tsx": includedStory,
      },
    });
    await add("button", { runCommand: run });
    expect(read(`${DRAFT}/button.stories.tsx`)).toBe(valid);
  });

  it.each(["button.stories.tsx", "button-radix.stories.tsx"])(
    "drops an included %s when button.stories.ts exists",
    async (included) => {
      write(`${DRAFT}/button.stories.ts`, "// edited story\n");
      const run = fakeCommands({
        button: {
          "button.tsx": component("button"),
          [included]: includedStory,
        },
      });
      const result = await add("button", { runCommand: run });
      expect(result).toMatchObject({ exitCode: 0, diagnostics: [] });
      expect(result.created).toEqual([`${DRAFT}/button.tsx`]);
      expect(read(`${DRAFT}/button.stories.ts`)).toBe("// edited story\n");
    },
  );

  it("corrects an included .stories.ts file without adding another story", async () => {
    const run = fakeCommands({
      "@acme/hero": {
        "hero.tsx": component("hero"),
        "hero-radix.stories.ts": includedStory,
      },
    });
    const result = await add("@acme/hero", { runCommand: run });
    expect(result.created).toEqual([
      `${DRAFT}/hero.stories.ts`,
      `${DRAFT}/hero.tsx`,
    ]);
    expect(result.nextSteps[0]).toContain('promote hero"');
    expect([...readMetaTags(read(`${DRAFT}/hero.stories.ts`), "x.ts")]).toEqual(
      ["autodocs", "proposed"],
    );
  });

  it("keeps one story when a registry item brings both extensions", async () => {
    const run = fakeCommands({
      "@acme/hero": {
        "hero.tsx": component("hero"),
        "hero.stories.ts": includedStory,
        "hero.stories.tsx": includedStory,
      },
    });
    const result = await add("@acme/hero", { runCommand: run });
    expect(result.created).toEqual([
      `${DRAFT}/hero.stories.tsx`,
      `${DRAFT}/hero.tsx`,
    ]);
  });

  it.each([
    [component("hero"), [`${DRAFT}/hero.stories.tsx`], []],
    ["export const hero = 1;\n", [], ["add.no-component-export"]],
  ])(
    "replaces an unreadable .stories.ts file of %j",
    async (code, stories, warnings) => {
      const run = fakeCommands({
        "@acme/hero": {
          "hero.tsx": code,
          "hero.stories.ts": "export default { tags: makeTags() };\n",
        },
      });
      const result = await add("@acme/hero", { runCommand: run });
      expect(result.exitCode).toBe(0);
      expect(result.created).toEqual([...stories, `${DRAFT}/hero.tsx`]);
      expect(result.diagnostics.map(({ id }) => id)).toEqual([
        ...warnings,
        "add.story-unreadable",
      ]);
    },
  );

  it("replaces an included story that has a syntax error", async () => {
    const run = fakeCommands({
      "@acme/hero": {
        "hero.tsx": component("hero"),
        "hero.stories.tsx": "export const = ;\n",
      },
    });
    const result = await add("@acme/hero", { runCommand: run });
    expect(result).toMatchObject({
      exitCode: 0,
      diagnostics: [{ id: "add.story-unreadable" }],
    });
    expect(read(`${DRAFT}/hero.stories.tsx`)).toContain(
      'import { Hero } from "./hero";',
    );
  });

  it("removes the stories that a registry item brings with --no-stories", async () => {
    const run = fakeCommands({
      "@acme/hero": {
        "hero.tsx": component("hero"),
        "hero-radix.stories.tsx": includedStory,
      },
    });
    const result = await add(
      "@acme/hero",
      { runCommand: run },
      { stories: false },
    );
    expect(result.created).toEqual([`${DRAFT}/hero.tsx`]);
  });

  it.each([undefined, "astro"])(
    "writes no story for the framework %s, which has no plugin",
    async (framework) => {
      write("design-kit.json", {
        ...{ schemaVersion: 1, kitVersion: "0.1.0", framework },
        paths: { ...DEFAULT_PATHS, theme: THEME },
      });
      const result = await add("button", {
        runCommand: fakeCommands({
          button: { "button.tsx": component("button") },
        }),
      });
      expect(result.ok).toBe(true);
      expect(exists(`${DRAFT}/button.tsx`)).toBe(true);
      expect(exists(`${DRAFT}/button.stories.tsx`)).toBe(false);
      expect(result.nextSteps.join("\n")).toContain("no plugin");
    },
  );

  it("needs components.json, and changes nothing without it", async () => {
    rmSync(join(dir, "components.json"));
    const before = readTree();
    const run = fakeCommands({});
    const result = await add("button", { runCommand: run });
    expect(result).toMatchObject({ ok: false, exitCode: 2 });
    expect(result.diagnostics[0]).toMatchObject({
      id: "components.missing",
      message: expect.stringContaining("needs components.json"),
    });
    expect(run).not.toHaveBeenCalled();
    expect(readTree()).toEqual(before);
  });

  it("removes the story of an approved component", async () => {
    write(`${UI}/button.tsx`, "// approved\n");
    write(`${UI}/button.stories.tsx`, "// approved\n");
    const run = fakeCommands({
      dialog: {
        "button.tsx": component("button"),
        "button-radix.stories.tsx": includedStory,
        "dialog.tsx": component("dialog"),
      },
    });
    const result = await add("dialog", { runCommand: run });
    expect(result.created).toEqual([
      `${DRAFT}/dialog.stories.tsx`,
      `${DRAFT}/dialog.tsx`,
    ]);
  });

  it.each(["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"])(
    "keeps an existing src/lib/cn.%s",
    async (extension) => {
      const file = `src/lib/cn.${extension}`;
      write(file, "// edited\n");
      const run = fakeCommands({
        button: {
          "button.tsx": component("button"),
          "src/lib/cn.ts": "// theirs\n",
          [file]: "// theirs\n",
        },
      });
      const result = await add("button", { runCommand: run });
      expect(read(file)).toBe("// edited\n");
      expect(readdirSync(join(dir, "src/lib"))).toEqual([`cn.${extension}`]);
      expect(result.updated).toEqual(["design-kit.json"]);
    },
  );

  describe("a project with its own cn helper", () => {
    const onlyCn =
      'import { clsx } from "clsx";\nimport { twMerge } from "tailwind-merge";\nexport const cn = (...inputs: string[]) => twMerge(clsx(inputs));\n';
    const helper = `${onlyCn}export type ClassValue = string | undefined;\n`;
    const raw = `import { cn } from "cn";
export { cn as merge } from "cn";
import type { ClassValue } from "cn";
// Keep this "cn" comment.
const name = "cn";
const later = () => import("cn");

function Button() {
  return <div className={cn("p-1", name)} />;
}

export { Button, later };
`;
    const local = raw
      .replace('import { cn } from "cn"', 'import { cn } from "~/lib/cn"')
      .replace(
        'export { cn as merge } from "cn"',
        'export { cn as merge } from "~/lib/cn"',
      )
      .replace(
        'import type { ClassValue } from "cn"',
        'import type { ClassValue } from "~/lib/cn"',
      )
      .replace('import("cn")', 'import("~/lib/cn")');

    it("points cn at aliases.utils and records the hash of the shadcn file", async () => {
      write("src/lib/cn.ts", helper);
      const run = fakeCommands({ button: { "button.tsx": raw } });
      const result = await add("button", { runCommand: run });
      expect(result).toMatchObject({ ok: true, exitCode: 0 });
      expect(read(`${DRAFT}/button.tsx`)).toBe(local);
      expect(readDesignKitConfig(dir).upstreamComponents).toEqual({
        button: { hash: sha256(raw), shadcnVersion: SHADCN_VERSION },
      });
      expect(read("src/lib/cn.ts")).toBe(helper);
    });

    it("finds the helper with any script extension", async () => {
      write(
        "src/lib/cn.mjs",
        "export const cn = (...inputs) => inputs.join(' ');\n",
      );
      const typeImport = 'import type { ClassValue } from "cn";\n';
      const run = fakeCommands({
        button: { "button.tsx": raw.replace(typeImport, "") },
      });
      await add("button", { runCommand: run });
      expect(read(`${DRAFT}/button.tsx`)).toBe(
        local.replace(typeImport.replace('"cn"', '"~/lib/cn"'), ""),
      );
    });

    const missingName = (name: string) => ({
      message: `${DRAFT}/button.tsx imports ${name} from "cn". The project's cn helper src/lib/cn.ts does not export it. So add cannot point "cn" at "~/lib/cn", and it rolled back its changes.`,
      fix: `Export ${name} from src/lib/cn.ts, or install cn with "pnpm add cn". Then run add again.`,
    });
    it.each([
      ["a type that the helper lacks", raw, missingName("ClassValue")],
      [
        "a default import",
        'import cn from "cn";\nexport const A = () => cn("a");\n',
        missingName("default"),
      ],
      [
        "a namespace import",
        'import * as utils from "cn";\nexport const A = () => utils.cn("a");\n',
        {
          message: `${DRAFT}/button.tsx imports "cn" with import * as, and Design-Kit cannot check which names a namespace import uses. So add cannot point "cn" at "~/lib/cn", and it rolled back its changes.`,
          fix: 'Import each name from cn by name, or install cn with "pnpm add cn". Then run add again.',
        },
      ],
      [
        "a re-export that the helper lacks",
        'export { merge } from "cn";\nexport const A = () => null;\n',
        missingName("merge"),
      ],
    ])("rolls back when a component imports %s", async (_, source, text) => {
      write("src/lib/cn.ts", onlyCn);
      const before = readTree();
      const run = fakeCommands({ button: { "button.tsx": source } });
      const result = await add("button", { runCommand: run });
      expect(result).toMatchObject({ ok: false, exitCode: 3, created: [] });
      expect(result.diagnostics).toEqual([
        expect.objectContaining({
          id: "add.unsupported-utils-import",
          severity: "error",
          file: `${DRAFT}/button.tsx`,
          ...text,
        }),
      ]);
      expect(readTree()).toEqual(before);
    });

    it("follows export * from a local file to find the names", async () => {
      write(
        "src/lib/cn.ts",
        'export * from "./cn-impl";\nexport * from "./cn";\n',
      );
      write(
        "src/lib/cn-impl.ts",
        "export const cn = (...inputs: string[]) => inputs.join(' ');\nexport interface ClassValue { value: string }\n",
      );
      const run = fakeCommands({ button: { "button.tsx": raw } });
      const result = await add("button", { runCommand: run });
      expect(result).toMatchObject({ ok: true, exitCode: 0 });
      expect(read(`${DRAFT}/button.tsx`)).toBe(local);
    });

    it("points cn at the helper in a registry story, so doctor finds no cn.missing", async () => {
      write("src/lib/cn.ts", helper);
      const story = registryStory("button");
      const content = story.files[0]!.content.replace(
        'import preview from "@/.storybook/preview";\n',
        'import preview from "@/.storybook/preview";\nimport { cn } from "cn";\n',
      );
      const run = fakeCommands({ button: { "button.tsx": raw } });
      const result = await add("button", {
        runCommand: run,
        fetch: fakeFetch({
          button: { ...story, files: [{ ...story.files[0]!, content }] },
        }),
      });
      expect(result).toMatchObject({ ok: true, exitCode: 0 });
      const written = read(`${DRAFT}/button.stories.tsx`);
      expect(written).toContain('import { cn } from "~/lib/cn";');
      expect(written).not.toContain('from "cn"');

      const report = await runDoctor(
        {
          cwd: dir,
          yes: false,
          json: false,
          dryRun: false,
          strict: false,
          skipStorybook: true,
        },
        { run: async () => ({ exitCode: 1, stdout: "", stderr: "" }) },
      );
      expect(
        report.diagnostics.filter(({ id }) => id === "cn.missing"),
      ).toEqual([]);
    });

    it("rolls back when a registry story imports a name that the helper lacks", async () => {
      write("src/lib/cn.ts", onlyCn);
      const before = readTree();
      const story = registryStory("button");
      const content = story.files[0]!.content.replace(
        'import preview from "@/.storybook/preview";\n',
        'import preview from "@/.storybook/preview";\nimport type { ClassValue } from "cn";\n',
      );
      const run = fakeCommands({
        button: { "button.tsx": component("button") },
      });
      const result = await add("button", {
        runCommand: run,
        fetch: fakeFetch({
          button: { ...story, files: [{ ...story.files[0]!, content }] },
        }),
      });
      expect(result).toMatchObject({ ok: false, exitCode: 3 });
      expect(result.diagnostics).toEqual([
        expect.objectContaining({
          id: "add.unsupported-utils-import",
          file: `${DRAFT}/button.stories.tsx`,
        }),
      ]);
      expect(readTree()).toEqual(before);
    });

    it("also points a moved hook at the helper", async () => {
      write("src/lib/cn.ts", helper);
      const hook =
        'import { cn } from "cn";\nexport const useMobile = () => cn("a");\n';
      const run = fakeCommands({
        button: { "button.tsx": raw, "use-mobile.ts": hook },
      });
      await add("button", { runCommand: run });
      expect(read("src/hooks/use-mobile.ts")).toBe(
        hook.replace('"cn"', '"~/lib/cn"'),
      );
    });

    it.each<[string, () => void]>([
      [
        "package.json lists cn",
        () => {
          write("src/lib/cn.ts", helper);
          write("package.json", {
            name: "app",
            packageManager: "pnpm@12.21.0",
            dependencies: { react: "19.3.1", cn: "0.5.2" },
          });
        },
      ],
      [
        "the helper imports cn/engine",
        () =>
          write(
            "src/lib/cn.ts",
            'import { createCn } from "cn/engine";\nimport tables from "./cn-tables";\nexport const cn = createCn(tables);\n',
          ),
      ],
      [
        "the helper re-exports cn",
        () => write("src/lib/cn.ts", "export { cn } from 'cn';\n"),
      ],
      ["the helper does not exist", () => {}],
    ])("keeps the cn import when %s", async (_, setUp) => {
      setUp();
      const run = fakeCommands({ button: { "button.tsx": raw } });
      await add("button", { runCommand: run });
      expect(read(`${DRAFT}/button.tsx`)).toBe(raw);
    });

    it("keeps the cn import when shadcn writes the helper in the same run", async () => {
      const run = fakeCommands({
        button: { "button.tsx": raw, "src/lib/cn.ts": helper },
      });
      await add("button", { runCommand: run });
      expect(read(`${DRAFT}/button.tsx`)).toBe(raw);
    });
  });

  it("keeps and reports the tokens that shadcn adds to the theme", async () => {
    const run = fakeCommands({
      sidebar: {
        "sidebar.tsx": component("sidebar"),
        [THEME]: `${THEME_CSS.replace("#fff", "#eee")}:root {\n  --sidebar: #fff;\n  --sidebar-ring: #000;\n}\n.dark {\n  --sidebar: #000;\n}\n`,
      },
    });
    const result = await add("sidebar", { runCommand: run });
    expect(result.themeTokensAdded).toEqual(["--sidebar", "--sidebar-ring"]);
    expect(result.updated).toEqual(["design-kit.json", THEME]);
    expect(read(THEME)).toContain("--sidebar-ring");
  });

  it("rolls back when a written file has a syntax error", async () => {
    const before = readTree();
    const run = fakeCommands({
      button: { "button.tsx": "export const = ;\n" },
    });
    const result = await add("button", { runCommand: run });
    expect(result).toMatchObject({ ok: false, exitCode: 3, created: [] });
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        id: "add.syntax-error",
        file: `${DRAFT}/button.tsx`,
      }),
    ]);
    expect(readTree()).toEqual(before);
  });
});

describe("stories", () => {
  it("writes a fallback story for a hand-written draft without shadcn", async () => {
    const draft = "export const helper = 1;\nexport function StatCard() {}\n";
    write(`${DRAFT}/stat-card.tsx`, draft);
    const fetch = fakeFetch();
    const result = await add("stat-card", { runCommand: notCalled(), fetch });
    expect(result).toMatchObject({
      exitCode: 0,
      created: [`${DRAFT}/stat-card.stories.tsx`],
      updated: [],
      skipped: [],
    });
    expect(result.nextSteps[0]).toContain(
      "pnpm exec design-kit promote stat-card",
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(read(`${DRAFT}/stat-card.tsx`)).toBe(draft);
    expect(read(`${DRAFT}/stat-card.stories.tsx`)).toContain(
      'import { StatCard } from "./stat-card";',
    );
  });

  it.each([
    ["export function Card() {}\n", "import { Card } from"],
    ["export default function Panel() {}\n", "import Panel from"],
    ["export default () => <div />;\n", "import StatCard from"],
  ])(
    "imports the component of %j as it is exported",
    async (code, expected) => {
      write(`${DRAFT}/stat-card.tsx`, code);
      const result = await add("stat-card", { runCommand: notCalled() });
      expect(result).toMatchObject({ exitCode: 0, diagnostics: [] });
      expect(read(`${DRAFT}/stat-card.stories.tsx`)).toContain(
        `${expected} "./stat-card";`,
      );
    },
  );

  describe("add.fallback-required-props", () => {
    const warnings = async (code: string) => {
      write(`${DRAFT}/stat-card.tsx`, code);
      const result = await add("stat-card", { runCommand: notCalled() });
      expect(result).toMatchObject({
        exitCode: 0,
        created: [`${DRAFT}/stat-card.stories.tsx`],
      });
      return result.diagnostics;
    };

    it("names the props, the story, and the next command", async () => {
      expect(
        await warnings(
          "export function StatCard({ label, size }: { label: string; value: number; size?: string }) {}\n",
        ),
      ).toEqual([
        {
          id: "add.fallback-required-props",
          severity: "warning",
          message: expect.stringContaining(
            "The fallback story of stat-card passes no props, but the component requires label, value.",
          ),
          file: `${DRAFT}/stat-card.stories.tsx`,
          fix: expect.stringMatching(
            /args with label, value .* tsc or "pnpm exec design-kit promote stat-card"/,
          ),
        },
      ]);
    });

    it.each([
      "interface Base { label: string }\ninterface Props extends Base { size?: string }\nexport const StatCard = (props: Props) => null;\n",
      "type Props = { label: string } & { size?: string };\nexport default function StatCard(props: Props) {}\n",
      "type Props = { label: string; a: 1 } | { label: string; b: 2 };\nexport function StatCard(props: Readonly<Props>) {}\n",
      "type Props = { label: string };\nexport const StatCard: React.FC<Props> = () => null;\n",
      "type Props = { label: string };\nexport const StatCard = React.forwardRef<HTMLDivElement, Props>((props, ref) => null);\n",
      "type Props = { label: string };\nfunction Inner(props: React.PropsWithChildren<Props>) {}\nexport const StatCard = memo(Inner);\n",
      "export const StatCard = forwardRef(function Card(props: { label: string }, ref) {});\n",
      "export class StatCard extends React.Component<{ label: string }> {}\n",
      'type Props = { label: string; id: string };\nfunction StatCard(props: Omit<Props, "id">) {}\nexport { StatCard };\n',
      'function StatCard({ label = "x" }: { label: string }) {}\nexport { StatCard as default };\n',
      'import type { X } from "./x";\nexport function StatCard(props: X & { label: string }) {}\n',
      "export function StatCard({ label }: { label: string } | undefined) {}\n",
    ])("finds label in %j", async (code) => {
      expect(await warnings(code)).toEqual([
        expect.objectContaining({
          id: "add.fallback-required-props",
          message: expect.stringContaining("requires label."),
        }),
      ]);
    });

    it.each([
      "export function StatCard() {}\n",
      "export function StatCard(props: { label?: string }) {}\n",
      "export function StatCard(props?: { label?: string }) {}\n",
      "export function StatCard(props: { label?: string } = {}) {}\n",
      "type Props = { label: string };\nexport function StatCard(props: Partial<Props>) {}\n",
      "type Props = { label: string } | { text: string };\nexport function StatCard(props: Props) {}\n",
      'export function StatCard({ className, ...props }: React.ComponentProps<"div">) {}\n',
      'import type { Props } from "./props";\nexport function StatCard(props: Props) {}\n',
      "type Props = Props & Other;\nexport function StatCard(props: Props) {}\n",
      "export function StatCard() {}\nexport function StatCardTitle(props: { label: string }) {}\n",
    ])("does not warn for %j", async (code) => {
      expect(await warnings(code)).toEqual([]);
    });

    it.each([
      "type Props = { label: string };\nexport function StatCard(props?: Props) {}\n",
      "type Props = { label: string };\nexport const StatCard = (props?: Props) => null;\n",
      'export function StatCard(props: { label: string } = { label: "x" }) {}\n',
    ])("asks for a required parameter in %j", async (code) => {
      expect(await warnings(code)).toEqual([
        expect.objectContaining({
          id: "add.fallback-required-props",
          message: expect.stringMatching(
            /requires label\. .* leave out the props parameter/,
          ),
          fix: expect.stringMatching(
            /^Make the props parameter of the component required, .* args with label/,
          ),
        }),
      ]);
    });

    describe("with imported types", () => {
      const use = (statement: string, type = "Props") =>
        `${statement}\nexport function StatCard(props: ${type}) {}\n`;
      const TYPES = "export interface Props { label: string; size?: string }\n";

      it.each<[string, string, Record<string, string>]>([
        [
          "a named import",
          use('import type { Props } from "./types";'),
          { "types.ts": TYPES },
        ],
        [
          "an import with another name",
          use('import { type Base as Props } from "./types.js";'),
          { "types.ts": "export type Base = { label: string };\n" },
        ],
        [
          "an optional parameter",
          'import type { Props } from "./types";\nexport function StatCard(props?: Props) {}\n',
          { "types.ts": TYPES },
        ],
        [
          "a default export",
          use('import type Props from "./types";'),
          { "types.ts": "export default interface Base { label: string }\n" },
        ],
        [
          "a name that the file exports by default",
          use('import type Props from "./types";'),
          {
            "types.ts":
              "interface Base { label: string }\nexport default Base;\n",
          },
        ],
        [
          "a module namespace",
          use('import type * as Types from "./types";', "Types.Props"),
          { "types.ts": TYPES },
        ],
        [
          "an import type",
          use("", 'import("./types").Props'),
          {
            "types.ts": TYPES,
          },
        ],
        [
          "a declaration file",
          use('import type { Props } from "./types";'),
          { "types.d.ts": TYPES },
        ],
        [
          "re-exports",
          use('import type { Props } from "./types";'),
          {
            "types.ts": 'export type { Base as Props } from "./base";\n',
            "base.ts": 'export * from "./deep/props";\n',
            "deep/props.ts":
              'import type { Label } from "../label";\ninterface Base extends Label { size?: string }\nexport type { Base };\n',
            "label.ts": "export type Label = { label: string };\n",
          },
        ],
        [
          "a name that both files use",
          'import type { Props } from "./types";\ntype Base = { own: string };\nexport function StatCard(props: Props & Partial<Base>) {}\n',
          {
            "types.ts":
              "type Base = { label: string };\nexport type Props = Base;\n",
          },
        ],
        [
          "files that import each other",
          use('import type { Props } from "./a";'),
          {
            "a.ts":
              'import type { B } from "./b";\nexport type Props = B & { label: string };\nexport * from "./b";\n',
            "b.ts":
              'import type { Props } from "./a";\nexport type B = Props & { size?: string };\nexport * from "./a";\n',
          },
        ],
      ])("finds label through %s", async (_, code, files) => {
        for (const [path, content] of Object.entries(files)) {
          write(`${DRAFT}/${path}`, content);
        }
        expect(await warnings(code)).toEqual([
          expect.objectContaining({
            id: "add.fallback-required-props",
            message: expect.stringContaining("requires label."),
          }),
        ]);
      });

      it.each<[string, string, Record<string, string>]>([
        [
          "optional props",
          use('import type { Props } from "./types";'),
          { "types.ts": "export type Props = { label?: string };\n" },
        ],
        [
          "another export",
          use('import type { Props } from "./types";'),
          {
            "types.ts":
              "export type Other = { label: string };\nexport type Props = {};\n",
          },
        ],
        [
          "only circular exports",
          use('import type { Props } from "./a";'),
          {
            "a.ts": 'export { Props } from "./b";\n',
            "b.ts": 'export { Props } from "./a";\n',
          },
        ],
      ])("does not warn for %s", async (_, code, files) => {
        for (const [path, content] of Object.entries(files)) {
          write(`${DRAFT}/${path}`, content);
        }
        expect(await warnings(code)).toEqual([]);
      });

      it("does not read a file outside the project", async () => {
        const name = `${basename(dir)}-types`;
        const outside = join(dir, "..", `${name}.ts`);
        writeFileSync(outside, TYPES);
        try {
          const up = DRAFT.split("/")
            .map(() => "..")
            .join("/");
          expect(
            await warnings(
              use(`import type { Props } from "${up}/../${name}";`),
            ),
          ).toEqual([]);
        } finally {
          rmSync(outside);
        }
      });
    });
  });

  it.each([false, true])(
    "warns and writes no story without a component export, with dryRun %s",
    async (dryRun) => {
      write(`${DRAFT}/empty.tsx`, "");
      write(`${DRAFT}/types.tsx`, "export interface Props {}\n");
      write(`${DRAFT}/card.tsx`, component("card"));
      const result = await add(
        ["empty", "types", "card"],
        { runCommand: notCalled() },
        { dryRun },
      );
      expect(result).toMatchObject({
        ok: true,
        exitCode: 0,
        created: [`${DRAFT}/card.stories.tsx`],
      });
      expect(result.diagnostics).toEqual(
        ["empty", "types"].map((name) => ({
          id: "add.no-component-export",
          severity: "warning",
          message: expect.stringContaining(`${name}.tsx exports no component`),
          file: `${DRAFT}/${name}.tsx`,
          fix: expect.stringContaining(`design-kit add ${name}"`),
        })),
      );
      expect(exists(`${DRAFT}/empty.stories.tsx`)).toBe(false);
      expect(exists(`${DRAFT}/types.stories.tsx`)).toBe(false);
    },
  );

  it("keeps an installed file that exports no component", async () => {
    const result = await add("@acme/columns", {
      runCommand: fakeCommands({
        "@acme/columns": { "columns.tsx": "export const columns = [];\n" },
      }),
    });
    expect(result).toMatchObject({
      exitCode: 0,
      created: [`${DRAFT}/columns.tsx`],
      diagnostics: [{ id: "add.no-component-export" }],
    });
  });

  it.each(["Button", "my_button"])(
    "writes a story for the local draft %s",
    async (name) => {
      write(`${DRAFT}/${name}.tsx`, "export default () => null;\n");
      const result = await add(name, { runCommand: notCalled() });
      expect(result).toMatchObject({
        exitCode: 0,
        created: [`${DRAFT}/${name}.stories.tsx`],
      });
    },
  );

  it("does not add a story to a draft that has a .stories.ts file", async () => {
    write(`${DRAFT}/card.tsx`, component("card"));
    write(`${DRAFT}/card.stories.ts`, "");
    const before = readTree();
    const result = await add("card", { runCommand: notCalled() });
    expect(result).toMatchObject({
      created: [],
      skipped: [{ path: `${DRAFT}/card.tsx`, reason: "draft-exists" }],
    });
    expect(readTree()).toEqual(before);
  });

  it("writes no story with --no-stories", async () => {
    write(`${DRAFT}/card.tsx`, component("card"));
    const fetch = fakeFetch();
    const result = await add(
      ["button", "card"],
      {
        fetch,
        runCommand: fakeCommands({
          button: { "button.tsx": component("button") },
        }),
      },
      { stories: false },
    );
    expect(result.created).toEqual([`${DRAFT}/button.tsx`]);
    expect(result.skipped).toEqual([
      { path: `${DRAFT}/card.tsx`, reason: "draft-exists" },
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses the fallback when the registry has no story", async () => {
    const result = await add("button", {
      runCommand: fakeCommands({
        button: { "button.tsx": component("button") },
      }),
    });
    expect(result).toMatchObject({ exitCode: 0, diagnostics: [] });
    expect(read(`${DRAFT}/button.stories.tsx`)).toContain('"ui/Button"');
  });

  it.each([
    ["base-nova", "base", "radix"],
    ["aria-vega", "aria", "base"],
    ["radix-nova", "radix", "base"],
    ["new-york", "radix", "base"],
  ] as const)(
    "takes the stories of %s from the folder %s",
    async (style, base, other) => {
      writeComponentsJson(style);
      const items = {
        button: { "button.tsx": component("button") },
        "https://x.test/r/hero.json": {
          "hero.tsx": component("hero"),
          [`hero-${base}.stories.tsx`]: includedStory,
        },
        "https://x.test/r/card.json": {
          "card.tsx": component("card"),
          [`card-${other}.stories.tsx`]: includedStory,
        },
      };
      const result = await add(Object.keys(items), {
        fetch: fakeFetch({ button: registryStory("button", [], base) }, base),
        runCommand: fakeCommands(items),
      });
      expect(result).toMatchObject({ exitCode: 0 });
      expect(read(`${DRAFT}/button.stories.tsx`)).toContain(
        `id: "ui-${base}-button"`,
      );
      expect(read(`${DRAFT}/button.stories.tsx`)).toContain('"proposed"');
      expect(read(`${DRAFT}/hero.stories.tsx`)).toContain("Theirs");
      // The name of another base is part of the name of the story.
      expect(exists(`${DRAFT}/card-${other}.stories.tsx`)).toBe(true);
    },
  );

  it("writes the fallback when Aria has no story", async () => {
    writeComponentsJson("aria-nova");
    const fetch = fakeFetch({}, "aria");
    const result = await add("menubar", {
      fetch,
      runCommand: fakeCommands({
        menubar: { "menubar.tsx": component("menubar") },
      }),
    });
    expect(result).toMatchObject({ exitCode: 0, diagnostics: [] });
    expect(String(fetch.mock.calls[0]?.[0])).toContain("/aria/menubar-story");
    expect(read(`${DRAFT}/menubar.stories.tsx`)).toContain('"ui/Menubar"');
  });

  it("does not download stories for UI SDK, which has none", async () => {
    writeComponentsJson("ui-sdk-nova");
    const fetch = fakeFetch({ button: registryStory("button") });
    await add("button", {
      fetch,
      runCommand: fakeCommands({
        button: { "button.tsx": component("button") },
      }),
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(read(`${DRAFT}/button.stories.tsx`)).toContain('"ui/Button"');
  });

  it("warns and uses the fallback when a download fails", async () => {
    const result = await add("button", {
      fetch: vi.fn<typeof fetch>(() => Promise.reject(new Error("offline"))),
      runCommand: fakeCommands({
        button: { "button.tsx": component("button") },
      }),
    });
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        id: "add.story-download-failed",
        severity: "warning",
      }),
    ]);
    expect(exists(`${DRAFT}/button.stories.tsx`)).toBe(true);
  });

  it("names missing story dependencies and uses the fallback", async () => {
    write(`${UI}/input.tsx`, component("input"));
    const result = await add("field", {
      fetch: fakeFetch({
        field: registryStory("field", ["input", "slider", "switch"]),
      }),
      runCommand: fakeCommands({ field: { "field.tsx": component("field") } }),
    });
    expect(result.exitCode).toBe(0);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        id: "add.missing-story-deps",
        severity: "warning",
        message: expect.stringContaining("slider, switch"),
        fix: expect.stringContaining("pnpm exec design-kit add field"),
      }),
    ]);
    expect(read(`${DRAFT}/field.stories.tsx`)).toContain('"ui/Field"');
  });

  it("installs story dependencies and theirs with --with-story-deps", async () => {
    write(`${UI}/input.tsx`, component("input"));
    const run = fakeCommands({
      field: { "field.tsx": component("field") },
      slider: { "slider.tsx": component("slider") },
      tooltip: { "tooltip.tsx": component("tooltip") },
    });
    const result = await add(
      "field",
      {
        runCommand: run,
        fetch: fakeFetch({
          field: registryStory("field", ["input", "slider"]),
          slider: registryStory("slider", ["tooltip"]),
        }),
      },
      { withStoryDeps: true },
    );
    expect(result).toMatchObject({ exitCode: 0, diagnostics: [] });
    expect(run).toHaveBeenCalledTimes(3);
    expect(result.created).toEqual(
      ["field", "slider", "tooltip"].flatMap((name) => [
        `${DRAFT}/${name}.stories.tsx`,
        `${DRAFT}/${name}.tsx`,
      ]),
    );
    const story = read(`${DRAFT}/field.stories.tsx`);
    expect(story).toContain('import { Input } from "~/components/ui/input";');
    expect(story).toContain('import { Slider } from "./slider";');
    expect(Object.keys(readDesignKitConfig(dir).upstreamComponents!)).toEqual([
      "field",
      "slider",
      "tooltip",
    ]);
  });

  it("installs packages that only the story needs", async () => {
    const run = fakeCommands({ button: { "button.tsx": component("button") } });
    const stories = {
      button: { ...registryStory("button"), dependencies: ["lucide-react"] },
    };
    await add("button", { runCommand: run, fetch: fakeFetch(stories) });
    expect(commandLines(run)[1]).toBe(
      `pnpm add --save-dev --save-exact lucide-react@${LUCIDE_REACT_VERSION}`,
    );
  });

  it("rolls back when a story package does not install", async () => {
    const before = readTree();
    const shadcn = fakeCommands({
      button: { "button.tsx": component("button") },
    });
    const result = await add("button", {
      runCommand: (command, args, options) => {
        if (args.includes("--save-dev")) {
          write("package.json", "half written");
          return { ...OK, status: 1, stderr: "registry is down" };
        }
        return shadcn(command, args, options);
      },
      fetch: fakeFetch({
        button: { ...registryStory("button"), dependencies: ["lucide-react"] },
      }),
    });
    expect(result.exitCode).toBe(3);
    expect(result.diagnostics[0]).toMatchObject({
      id: "add.install-failed",
      message: expect.stringContaining("registry is down"),
    });
    expect(readTree()).toEqual(before);
  });
});

describe("a ui component in storyCoverage.exclude", () => {
  const FILE = `${UI}/stat-card.tsx`;
  const STORY = `${UI}/stat-card.stories.tsx`;

  function exclude(...entries: string[]): void {
    write("design-kit.json", {
      ...(JSON.parse(read("design-kit.json")) as object),
      storyCoverage: { exclude: entries },
    });
  }

  beforeEach(() => {
    write(FILE, component("stat-card"));
    exclude(FILE);
  });

  it.each([FILE, `./${FILE}`])(
    "gets only a fallback story for the entry %s",
    async (entry) => {
      exclude(entry);
      const before = readTree();
      const fetch = fakeFetch({ "stat-card": registryStory("stat-card") });
      const result = await add(["stat-card", "@acme/stat-card"], {
        runCommand: notCalled(),
        fetch,
      });
      expect(result).toMatchObject({
        ok: true,
        exitCode: 0,
        created: [STORY],
        updated: [],
        deleted: [],
        skipped: [],
        diagnostics: [],
      });
      expect(result.nextSteps).toEqual([
        expect.stringMatching(
          /^src\/components\/ui\/stat-card\.tsx is in storyCoverage\.exclude.*Replace the fallback story.*design-kit promote stat-card"\.$/,
        ),
      ]);
      expect(fetch).not.toHaveBeenCalled();
      expect(readTree()).toEqual({
        ...before,
        [join(dir, STORY)]: read(STORY),
      });
      expect(read(STORY)).toContain('import { StatCard } from "./stat-card";');
      expect([...readMetaTags(read(STORY), "x.tsx")]).toEqual([
        "autodocs",
        "proposed",
      ]);
      expect(checkStoryCoverage({ rootDir: dir })).toMatchObject({
        excluded: [FILE],
        failures: [],
      });
    },
  );

  it("plans the story without writing it", async () => {
    const before = readTree();
    const result = await add(
      "stat-card",
      { runCommand: notCalled() },
      { dryRun: true },
    );
    expect(result).toMatchObject({ created: [STORY], updated: [] });
    expect(readTree()).toEqual(before);
  });

  it("gets its story while shadcn adds another component", async () => {
    const run = fakeCommands({
      dialog: {
        "dialog.tsx": component("dialog"),
        "stat-card.tsx": "// theirs\n",
        [FILE]: "// theirs\n",
      },
    });
    const result = await add(["stat-card", "dialog"], { runCommand: run });
    expect(commandLines(run)).toEqual([
      expect.stringContaining("add dialog --path"),
    ]);
    expect(read(FILE)).toBe(component("stat-card"));
    expect(result.created).toEqual([
      `${DRAFT}/dialog.stories.tsx`,
      `${DRAFT}/dialog.tsx`,
      STORY,
    ]);
    expect(result.nextSteps).toEqual([
      expect.stringContaining('promote dialog"'),
      expect.stringContaining('promote stat-card"'),
    ]);
  });

  it.each([
    ["Button", "export function Button() {}\n"],
    ["my_button", "export default function MyButton() {}\n"],
  ])("gets its story under the file name %s", async (name, code) => {
    const file = `${UI}/${name}.tsx`;
    write(file, code);
    const refused = await add(name, { runCommand: notCalled() });
    expect(refused).toMatchObject({ exitCode: 2, created: [] });

    exclude(FILE, file);
    const result = await add(name, { runCommand: notCalled() });
    expect(result).toMatchObject({
      ok: true,
      exitCode: 0,
      created: [`${UI}/${name}.stories.tsx`],
      nextSteps: [expect.stringContaining(`promote ${name}"`)],
    });
    expect(checkStoryCoverage({ rootDir: dir }).failures).toEqual([]);
    expect((await add(name)).skipped).toEqual([
      { path: file, reason: "story-exists" },
    ]);
  });

  it.each<[string, () => void, boolean, string]>([
    [
      "it has a story",
      () => write(STORY, "// local story\n"),
      true,
      "story-exists",
    ],
    [
      "it has a .stories.ts file",
      () => write(`${UI}/stat-card.stories.ts`, "// local story\n"),
      true,
      "story-exists",
    ],
    [
      "it has a story and --no-stories is set",
      () => write(STORY, "// local story\n"),
      false,
      "story-exists",
    ],
    [
      "it is not in the list",
      () => exclude(`${UI}/card.tsx`),
      true,
      "approved",
    ],
    ["--no-stories is set", () => {}, false, "no-stories"],
  ])("is skipped when %s", async (_, change, stories, reason) => {
    change();
    const before = readTree();
    const result = await add(
      "stat-card",
      { runCommand: notCalled() },
      { stories },
    );
    expect(result).toMatchObject({
      ok: true,
      exitCode: 0,
      created: [],
      skipped: [{ path: FILE, reason }],
    });
    expect(readTree()).toEqual(before);
  });
});

describe("result", () => {
  it("records the hash of the file as shadcn wrote it", async () => {
    write(`${UI}/button.tsx`, "");
    const dialog = component("dialog", 'import { Button } from "./button";');
    const run = fakeCommands({
      dialog: { "button.tsx": component("button"), "dialog.tsx": dialog },
    });
    await add("dialog", { runCommand: run });
    expect(readDesignKitConfig(dir).upstreamComponents).toEqual({
      dialog: { hash: sha256(dialog), shadcnVersion: SHADCN_VERSION },
    });
    expect(read(`${DRAFT}/dialog.tsx`)).not.toBe(dialog);
  });

  it("plans without writing, downloading, or running a command", async () => {
    write(`${DRAFT}/stat-card.tsx`, component("stat-card"));
    write(`${DRAFT}/tabs.stories.ts`, "");
    const before = readTree();
    const fetch = fakeFetch();
    const result = await add(
      ["button", "tabs", "stat-card", "https://example.com/x.json"],
      { runCommand: notCalled(), fetch },
      { dryRun: true },
    );
    expect(result).toMatchObject({
      ok: true,
      exitCode: 0,
      created: [
        `${DRAFT}/button.tsx`,
        `${DRAFT}/button.stories.tsx`,
        `${DRAFT}/tabs.tsx`,
        `${DRAFT}/stat-card.stories.tsx`,
      ],
      updated: ["design-kit.json"],
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(readTree()).toEqual(before);
  });

  it("writes nothing to stdout", async () => {
    const stdout = vi.spyOn(process.stdout, "write");
    const log = vi.spyOn(console, "log");
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    await add("button", {
      log: undefined,
      runCommand: fakeCommands({
        button: { "button.tsx": component("button") },
      }),
    });
    expect(stdout).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(`shadcn@${SHADCN_VERSION} add button`),
    );
  });

  it("restores every file when any write fails", async () => {
    write(`${UI}/button.tsx`, "// approved\n");
    write(`${DRAFT}/label.tsx`, "// edited\n");
    write(`${DRAFT}/label.stories.tsx`, "// edited\n");
    const before = readTree();
    const items = {
      sidebar: {
        "button.tsx": component("button"),
        "label.tsx": component("label"),
        "use-mobile.ts": "export const useIsMobile = () => false;\n",
        "sidebar.tsx": component(
          "sidebar",
          'import { useIsMobile } from "./use-mobile";\nimport { Button } from "./button";',
        ),
        "package.json": "never at this path",
      },
    };
    let steps = 0;
    const attempt = (failAt: number) => {
      steps = 0;
      return add("sidebar", {
        runCommand: fakeCommands(items),
        fetch: fakeFetch({ sidebar: registryStory("sidebar") }),
        transaction: {
          beforeChange: () => {
            steps += 1;
            if (steps === failAt) throw new Error("disk full");
          },
        },
      });
    };
    for (let failAt = 1; ; failAt += 1) {
      const result = await attempt(failAt);
      if (result.ok) {
        expect(failAt).toBeGreaterThan(5);
        break;
      }
      expect(result).toMatchObject({ exitCode: 3 });
      expect(result.diagnostics[0]).toMatchObject({
        id: "add.failed",
        message: "disk full",
      });
      expect(readTree()).toEqual(before);
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "restores every file around a folder that cannot be opened",
    async () => {
      const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
      const listeners = signals.map((signal) => process.listenerCount(signal));
      const before = readTree();
      const run = fakeCommands({}, () => {
        write("pnpm-lock.yaml", "changed");
        write(`${DRAFT}/button.tsx`, component("button"));
        write("src/hooks/use-mobile.ts", "");
        chmodSync(join(dir, "src/hooks"), 0);
        return { ...OK, status: 1, stderr: "install failed" };
      });
      const result = await add("button", { runCommand: run });
      expect(result).toMatchObject({ ok: false, exitCode: 3 });
      expect(result.diagnostics).toEqual([
        expect.objectContaining({
          id: "add.shadcn-failed",
          message: expect.stringContaining("install failed"),
        }),
      ]);
      expect(result.nextSteps).toEqual([
        expect.stringContaining('Run "pnpm install"'),
      ]);
      expect(readTree()).toEqual(before);
      expect(signals.map((signal) => process.listenerCount(signal))).toEqual(
        listeners,
      );
    },
  );

  it("removes the signal listeners when the run cannot start", async () => {
    const listeners = process.listenerCount("SIGINT");
    // Reading a folder as package.json fails before shadcn runs.
    rmSync(join(dir, "package.json"));
    mkdirSync(join(dir, "package.json"));
    const result = await add("button", { runCommand: notCalled() }).catch(
      (error: unknown) => error,
    );
    expect(result).not.toMatchObject({ ok: true });
    expect(process.listenerCount("SIGINT")).toBe(listeners);
  });

  it("restores files in every folder that components.json names", async () => {
    write("components.json", {
      ...(JSON.parse(read("components.json")) as object),
      aliases: {
        components: "~/blocks",
        ui: "~/elements",
        utils: "~/lib/cn",
        lib: "~/shared",
        hooks: "~/behavior",
      },
    });
    write("src/blocks/hero.tsx", "// edited\n");
    const before = readTree();
    const run = fakeCommands({}, () => {
      for (const folder of ["blocks", "elements", "shared", "behavior"]) {
        write(`src/${folder}/hero.tsx`, "// theirs\n");
      }
      return { ...OK, status: 1 };
    });
    expect((await add("button", { runCommand: run })).exitCode).toBe(3);
    expect(readTree()).toEqual(before);
  });

  it("restores a lockfile above the app folder", async () => {
    const app = join(dir, "apps", "web");
    for (const file of [
      "package.json",
      "tsconfig.json",
      "components.json",
      "design-kit.json",
      THEME,
    ]) {
      write(`apps/web/${file}`, read(file));
    }
    const before = readTree();
    const run = vi.fn<RunCommand>(() => {
      write("pnpm-lock.yaml", "changed");
      write("apps/web/package.json", "changed");
      return { ...OK, status: 1 };
    });
    const result = await add("button", { runCommand: run }, { cwd: app });
    expect(result.exitCode).toBe(3);
    expect(readTree()).toEqual(before);
  });

  it("installs missing runtime packages imported by added components", async () => {
    const calls: string[] = [];
    const run = vi.fn<RunCommand>((command, args) => {
      calls.push([command, ...args].join(" "));
      if (args.includes("add") && args.includes("button")) {
        write(
          `${DRAFT}/button.tsx`,
          'import { cva } from "class-variance-authority";\nimport { Slot } from "radix-ui";\nexport const Button = () => ({ cva, Slot });\n',
        );
      }
      return OK;
    });
    const result = await add("button", { runCommand: run }, { stories: false });
    expect(result.ok).toBe(true);
    expect(calls).toContain("pnpm add class-variance-authority radix-ui");
  });

  const importing = (...specifiers: string[]) =>
    fakeCommands({
      button: {
        "button.tsx": component(
          "button",
          specifiers.map((specifier) => `import "${specifier}";`).join("\n"),
        ),
      },
    });

  it("ignores imports that need no package", async () => {
    write("package.json", {
      name: "app",
      packageManager: "npm@11.0.0",
      dependencies: { "in-dependencies": "1" },
      devDependencies: { "in-dev": "1" },
      peerDependencies: { "in-peer": "1" },
      optionalDependencies: { "in-optional": "1", sonner: "1" },
    });
    const run = importing(
      "fs",
      "fs/promises",
      "node:fs/promises",
      "vite/client",
      "virtual:routes",
      "cloudflare:workers",
      "next/link",
      "react/jsx-runtime",
      "react-dom/client",
      "in-dependencies/sub",
      "in-dev",
      "in-peer",
      "in-optional",
      "sonner",
      "app/button",
    );
    const result = await add("button", { runCommand: run });
    expect(result).toMatchObject({ exitCode: 0, diagnostics: [] });
    expect(run).toHaveBeenCalledOnce();
  });

  it.each([
    [
      "pnpm-workspace.yaml",
      "catalog:\n  react: 19\npackages:\n  # apps\n  - 'apps/*'\n\n  - packages/**  # libraries\n  - \"!packages/old\"\nonlyBuiltDependencies:\n  - esbuild\n",
    ],
    ["pnpm-workspace.yaml", 'packages: ["apps/*", packages/ui]\n'],
    ["package.json", { workspaces: ["apps/*", "./packages/ui/"] }],
    ["package.json", { workspaces: { packages: ["apps/*", "packages/*"] } }],
  ])(
    "ignores workspace packages and root packages from %s: %j",
    async (file, content) => {
      const app = join(dir, "apps", "web");
      for (const name of [
        "tsconfig.json",
        "components.json",
        "design-kit.json",
        THEME,
      ]) {
        write(`apps/web/${name}`, read(name));
      }
      write("apps/web/package.json", { name: "web" });
      write("packages/ui/package.json", { name: "@company/ui" });
      write("package.json", {
        dependencies: { "root-package": "1" },
        ...(typeof content === "object" ? content : {}),
      });
      if (typeof content === "string") write(file, content);
      const run = vi.fn<RunCommand>(() => {
        write(
          `apps/web/${DRAFT}/button.tsx`,
          component(
            "button",
            'import "@company/ui/card";\nimport "root-package";',
          ),
        );
        return OK;
      });
      const result = await add("button", { runCommand: run }, { cwd: app });
      expect(result).toMatchObject({ exitCode: 0, diagnostics: [] });
      expect(run).toHaveBeenCalledOnce();
    },
  );

  it("warns about a package that it does not know, and installs the rest", async () => {
    const run = importing(
      "unknown-package/sub",
      "unknown-package",
      "@acme/kit/button",
      "@radix-ui/react-slot",
      "lucide-react@1.2.3",
      "--global",
      "Upper",
    );
    const result = await add("button", { runCommand: run });
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    expect(commandLines(run).slice(1)).toEqual([
      "pnpm add @radix-ui/react-slot",
    ]);
    expect(result.diagnostics.map(({ id }) => id)).toEqual(
      Array(5).fill("add.unresolved-package"),
    );
    expect(result.diagnostics[0]).toEqual({
      id: "add.unresolved-package",
      severity: "warning",
      message: expect.stringContaining("button.tsx imports unknown-package,"),
      file: `${DRAFT}/button.tsx`,
      fix: expect.stringContaining('"pnpm add unknown-package"'),
    });
    expect(result.diagnostics[2]?.message).toContain('"lucide-react@1.2.3"');
  });

  it("installs the packages of the other bases", async () => {
    const run = fakeCommands({
      button: {
        "button.tsx":
          'import { Button as Base } from "@base-ui/react/button";\nimport { Button as Aria } from "react-aria-components";\nimport { Primitive } from "@ui-sdk/react/primitive";\nexport const Button = () => ({ Base, Aria, Primitive });\n',
      },
    });
    const result = await add("button", { runCommand: run });
    expect(result).toMatchObject({ exitCode: 0, diagnostics: [] });
    expect(commandLines(run)).toContain(
      "pnpm add @base-ui/react @ui-sdk/react react-aria-components",
    );
  });

  it("does not install unknown packages under @radix-ui scope", async () => {
    const calls: string[] = [];
    const run = vi.fn<RunCommand>((command, args) => {
      calls.push([command, ...args].join(" "));
      if (args.includes("add")) {
        write(
          `${DRAFT}/button.tsx`,
          'import x from "@radix-ui/does-not-exist-test";\nexport const Button = () => x;\n',
        );
      }
      return OK;
    });
    const result = await add("button", { runCommand: run }, { stories: false });
    expect(result.ok).toBe(true);
    expect(calls.some((c) => c.includes("does-not-exist-test"))).toBe(false);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        id: "add.unresolved-package",
        severity: "warning",
      }),
    );
  });

  it("rejects components.json aliases resolving to the app root", async () => {
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { paths: { "~/*": ["./src/*"], "@root": ["."] } },
      }),
    );
    write(
      "components.json",
      JSON.stringify({
        style: "new-york",
        tailwind: { css: THEME },
        aliases: {
          ui: "~/components/ui",
          components: "@root",
          hooks: "~/hooks",
        },
      }),
    );
    const run = vi.fn<RunCommand>(() => OK);
    const result = await add("button", { runCommand: run }, { stories: false });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(2);
    expect(run).not.toHaveBeenCalled();
    expect(result.diagnostics[0]).toMatchObject({
      id: "config.invalid",
      file: "components.json",
    });
  });

  it("removes incoming stories written into ui/ when --no-stories is set", async () => {
    const headerStory = "export default { title: 'Header' };\n";
    write("src/components/layout/Header.stories.tsx", headerStory);
    const run = vi.fn<RunCommand>(() => {
      write(`${DRAFT}/button.tsx`, "export const Button = () => null;\n");
      write(`${UI}/button.stories.tsx`, "export default {};\n");
      write("src/components/layout/Header.stories.tsx", "// clobbered\n");
      return OK;
    });
    const result = await add("button", { runCommand: run }, { stories: false });
    expect(result.ok).toBe(true);
    expect(existsSync(join(dir, `${UI}/button.stories.tsx`))).toBe(false);
    expect(read("src/components/layout/Header.stories.tsx")).toBe(headerStory);
  });

  it("rejects aliases.utils resolving to app root or parent directory", async () => {
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          paths: { "~/*": ["./src/*"], "@bad-utils": ["../utils"] },
        },
      }),
    );
    write(
      "components.json",
      JSON.stringify({
        style: "new-york",
        tailwind: { css: THEME },
        aliases: {
          ui: "~/components/ui",
          components: "~/components",
          hooks: "~/hooks",
          utils: "@bad-utils",
        },
      }),
    );
    const run = vi.fn<RunCommand>(() => OK);
    const result = await add("button", { runCommand: run }, { stories: false });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(2);
    expect(run).not.toHaveBeenCalled();
  });
});
