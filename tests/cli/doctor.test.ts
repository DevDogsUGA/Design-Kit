import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "cn/build";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectExportedNames,
  detectColorSchemes,
  type DoctorOptions,
  hasHash,
  localCommand,
  missingUtilsImports,
  readCnAlias,
  readThemeInfo,
  renderManagedTemplates,
  runCommand,
  type RunCommandFn,
  runDoctor,
  sha256,
} from "../../src/cli/doctor";
import { runCli } from "../../src/cli/index";
import {
  type DesignKitConfig,
  readDesignKitConfig,
} from "../../src/core/config";
import { KIT_VERSION } from "../../src/core/version";
import { designKit } from "../../src/eslint/index";
import { mergeDevices } from "../../src/review/project";
import { createSourceReader } from "../../src/review/sources";
import type { DarkSwitch } from "../../src/theme/types";

const root = fileURLToPath(new URL("../..", import.meta.url));

let app: string;

beforeEach(() => {
  app = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-doctor-")));
  vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", undefined);
  writeProject();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(app, { recursive: true, force: true });
});

const write = (path: string, text: string) => {
  mkdirSync(dirname(join(app, path)), { recursive: true });
  writeFileSync(join(app, path), text);
};
const writeJson = (path: string, value: unknown) =>
  write(path, `${JSON.stringify(value, null, 2)}\n`);
const remove = (path: string) =>
  rmSync(join(app, path), { recursive: true, force: true });

const paths: DesignKitConfig["paths"] = {
  draft: "src/components/ui-draft",
  ui: "src/components/ui",
  components: "src/components",
  routes: "src/routes",
  hooks: "src/hooks",
  theme: "src/styles/app.css",
  foundations: "src/design",
};

const writeConfig = (changes: Partial<DesignKitConfig> = {}) =>
  writeJson("design-kit.json", {
    schemaVersion: 1,
    kitVersion: KIT_VERSION,
    framework: "vite",
    paths,
    ...changes,
  });

const writeComponents = (style = "new-york", ui = "~/components/ui") =>
  writeJson("components.json", {
    style,
    tailwind: { css: paths.theme },
    aliases: { ui, components: "~/components" },
  });

/** A project with no problems. It has no hooks or foundations folder. */
function writeProject(): void {
  writeJson("package.json", {
    type: "module",
    dependencies: { cn: "0.5.2" },
    devDependencies: { tailwindcss: "4.3.0", vite: "8.4.4" },
  });
  writeJson("tsconfig.json", {
    compilerOptions: { paths: { "~/*": ["./src/*"] } },
  });
  writeComponents();
  writeConfig();
  write(paths.theme, "@theme {\n  --text-sm: 0.8rem;\n}\n");
  write("src/routes/index.tsx", "export {};\n");
  write(`${paths.ui}/.gitkeep`, "");
  for (const { path, content } of renderManagedTemplates(app, { paths })) {
    if (!path.startsWith(paths.foundations)) write(path, content);
  }
}

/** ESLint's answer, built from the real preset. */
function eslintConfig(overrides: Partial<DesignKitConfig["paths"]> = {}) {
  const preset = designKit({ rootDir: app, paths: overrides }).find(
    ({ name }) => name === "design-kit/boundaries",
  )!;
  return { rules: { ...preset.rules }, settings: { ...preset.settings } };
}

const createRun = (
  answers: { eslint?: unknown; storybook?: number } = {},
): ReturnType<typeof vi.fn<RunCommandFn>> =>
  vi.fn<RunCommandFn>(async (_command, args) =>
    args.includes("--print-config")
      ? {
          exitCode: 0,
          stdout: `Loading.\n${JSON.stringify(answers.eslint ?? eslintConfig(), null, 2)}\n`,
          stderr: "",
        }
      : {
          exitCode: answers.storybook ?? 0,
          stdout: "Storybook output\n",
          stderr: "",
        },
  );

const doctor = (
  options: Partial<DoctorOptions> = {},
  run: RunCommandFn = createRun(),
) =>
  runDoctor(
    {
      cwd: app,
      yes: false,
      json: false,
      dryRun: false,
      strict: false,
      skipStorybook: false,
      ...options,
    },
    { run },
  );

/** Runs doctor and returns the only diagnostic. */
async function onlyDiagnostic(run: RunCommandFn = createRun()) {
  const result = await doctor({}, run);
  expect(result.diagnostics.map(({ id }) => id)).toHaveLength(1);
  return { ...result.diagnostics[0]!, exitCode: result.exitCode };
}

const error = (id: string) =>
  expect.objectContaining({ id, severity: "error", exitCode: 1 }) as unknown;
const warning = (id: string) =>
  expect.objectContaining({ id, severity: "warning", exitCode: 0 }) as unknown;

it("exits 0 for a valid project and writes nothing", async () => {
  const list = () => readdirSync(app, { recursive: true }).sort();
  const before = list();
  const result = await doctor({ strict: true });
  expect(result).toMatchObject({
    command: "doctor",
    ok: true,
    exitCode: 0,
    diagnostics: [],
  });
  expect(list()).toEqual(before);
});

describe("config.invalid", () => {
  it("stops at a missing or invalid file", async () => {
    remove("design-kit.json");
    expect(await onlyDiagnostic()).toEqual(error("config.invalid"));
    writeJson("design-kit.json", { schemaVersion: 2 });
    expect(await onlyDiagnostic()).toEqual(error("config.invalid"));
  });

  it("needs the ui folder and the theme file on disk", async () => {
    remove(paths.ui);
    expect(await onlyDiagnostic()).toMatchObject({
      id: "config.invalid",
      message: expect.stringContaining("paths.ui"),
    });
    write(`${paths.ui}/.gitkeep`, "");
    remove(paths.theme);
    expect(await onlyDiagnostic()).toMatchObject({
      id: "config.invalid",
      message: expect.stringContaining("paths.theme"),
    });
  });
});

describe("kit.update-available", () => {
  it("compares versions as versions, not as text", async () => {
    writeConfig({ kitVersion: "0.0.10" });
    expect(await onlyDiagnostic()).toEqual(warning("kit.update-available"));
    writeConfig({ kitVersion: "99.0.0" });
    expect((await doctor()).diagnostics).toEqual([]);
  });

  it("reports an untouched template that differs, but not an edited one", async () => {
    const file = ".storybook/manager.ts";
    const old =
      "// Old.\nimport { registerTagBadges } from 'x';\nregisterTagBadges();\n";
    write(file, old);
    writeConfig({ templateHashes: { [file]: sha256(old) } });
    expect(await onlyDiagnostic()).toMatchObject({
      id: "kit.update-available",
      file,
      fix: "npx --no -- design-kit update",
    });
    write(file, `${old}// Edited.\n`);
    expect((await doctor()).diagnostics).toEqual([]);
  });

  it("renders main.ts with disableTelemetry from the config", async () => {
    const file = ".storybook/main.ts";
    const [main] = renderManagedTemplates(app, {
      paths,
      disableTelemetry: true,
    });
    expect(main).toMatchObject({ path: file });
    expect(main!.content).toContain("  disableTelemetry: true,\n");
    write(file, main!.content);
    writeConfig({
      disableTelemetry: true,
      templateHashes: { [file]: sha256(main!.content) },
    });
    expect((await doctor()).diagnostics).toEqual([]);

    // The config no longer asks for it, so the file is out of date.
    writeConfig({ templateHashes: { [file]: sha256(main!.content) } });
    expect(await onlyDiagnostic()).toMatchObject({
      id: "kit.update-available",
      file,
    });
  });

  it("finds a .dark rule in an imported file for a config without colorSchemes", () => {
    write(paths.theme, '@import "./dark.css";\n:root { --a: #fff; }\n');
    write("src/styles/dark.css", ".dark { --a: #000; }\n");
    const main = renderManagedTemplates(app, { paths }).find(
      ({ path }) => path === ".storybook/main.ts",
    )!;
    expect(main.content).toContain("{ hasDarkMode: true }");
  });

  it("accepts a template that Git checked out with CRLF", async () => {
    const file = ".storybook/manager.ts";
    const text = readFileSync(join(app, file), "utf8");
    writeConfig({ templateHashes: { [file]: sha256(text) } });
    write(file, text.replaceAll("\n", "\r\n"));
    expect((await doctor()).diagnostics).toEqual([]);
    expect(hasHash("a\r\n", sha256("a\n"))).toBe(true);
  });
});

describe("components.json", () => {
  it("must exist when design-kit.json lists components of shadcn", async () => {
    remove("components.json");
    writeConfig({
      upstreamComponents: {
        button: { hash: "a".repeat(64), shadcnVersion: "4.24.1" },
      },
    });
    expect(await onlyDiagnostic()).toEqual(error("components.invalid"));
  });

  it("can be missing without such components, but not be invalid", async () => {
    remove("components.json");
    expect((await doctor({ strict: true })).diagnostics).toEqual([]);
    write("components.json", "{}");
    expect(await onlyDiagnostic()).toEqual(error("components.invalid"));
  });

  it("must have a ui alias that resolves to paths.ui", async () => {
    writeComponents("new-york", "~/ui");
    expect(await onlyDiagnostic()).toMatchObject({
      id: "components.invalid",
      message: expect.stringContaining("src/ui"),
    });
    writeComponents("new-york", "@unknown/ui");
    expect(await onlyDiagnostic()).toEqual(error("components.invalid"));
  });

  it.each(["components", "hooks", "utils"])(
    "warns about the alias %s that tsconfig.json does not have",
    async (key) => {
      writeJson("components.json", {
        style: "new-york",
        tailwind: { css: paths.theme },
        aliases: { ui: "~/components/ui", [key]: "@unknown/folder" },
      });
      const found = await onlyDiagnostic();
      expect(found).toEqual(warning("components.invalid"));
      expect(found).toMatchObject({
        file: "components.json",
        message: expect.stringMatching(
          new RegExp(
            `components\\.json.*${key} alias "@unknown/folder".*tsconfig\\.json`,
          ),
        ),
      });
    },
  );

  it("accepts utils from a package that the app has", async () => {
    writeJson("components.json", {
      style: "new-york",
      tailwind: { css: paths.theme },
      aliases: {
        ui: "~/components/ui",
        utils: "@acme/ui/lib/utils",
        components: "#components",
      },
    });
    writeJson("package.json", {
      type: "module",
      imports: { "#components/*": "./src/components/*" },
      dependencies: { cn: "0.5.2", "@acme/ui": "workspace:*" },
      devDependencies: { tailwindcss: "4.3.0", vite: "8.4.4" },
    });
    expect((await doctor()).diagnostics).toEqual([]);
  });

  it("compares a package import with the ui folder of design-kit.json", async () => {
    const writeImport = (target: string) =>
      writeJson("package.json", {
        type: "module",
        imports: { "#ui/*": target },
        dependencies: { cn: "0.5.2" },
        devDependencies: { tailwindcss: "4.3.0", vite: "8.4.4" },
      });
    writeComponents("new-york", "#ui");
    writeImport("./src/components/ui/*");
    expect((await doctor()).diagnostics).toEqual([]);
    writeImport("./src/ui/*");
    expect(await onlyDiagnostic()).toMatchObject({
      id: "components.invalid",
      message: expect.stringContaining("resolves to src/ui"),
    });
  });

  it("accepts a path with ./ and a trailing slash", async () => {
    writeConfig({ paths: { ...paths, ui: "./src/components/ui/" } });
    expect((await doctor()).diagnostics).toEqual([]);
  });

  it.each(["radix-nova", "base-nova", "aria-nova", "new-york"])(
    "says nothing about the style %s, which has stories",
    async (style) => {
      writeComponents(style);
      expect((await doctor()).diagnostics).toEqual([]);
    },
  );

  it("informs about a base without stories", async () => {
    writeComponents("ui-sdk-nova");
    expect(await onlyDiagnostic()).toMatchObject({
      id: "components.base",
      severity: "info",
      message: expect.stringContaining("UI SDK"),
    });
    expect((await doctor({ strict: true })).exitCode).toBe(0);
  });
});

describe("Storybook", () => {
  it("reports the output of a failed storybook doctor", async () => {
    expect(await onlyDiagnostic(createRun({ storybook: 1 }))).toMatchObject({
      id: "storybook.doctor",
      severity: "error",
      message: expect.stringContaining("Storybook output"),
    });
  });

  it("does not run storybook doctor with --skip-storybook", async () => {
    const run = createRun({ storybook: 1 });
    expect((await doctor({ skipStorybook: true }, run)).exitCode).toBe(0);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("needs the plugin filter only in a vinext project", async () => {
    write(
      ".storybook/main.ts",
      'export default { addons: ["@devdogsuga/design-kit/storybook/preset"] };\n',
    );
    expect((await doctor()).diagnostics).toEqual([]);
    writeConfig({ framework: "vinext" });
    expect(await onlyDiagnostic()).toEqual(error("storybook.vinext-filter"));
    write(
      ".storybook/main.ts",
      'export default { addons: ["@devdogsuga/design-kit/storybook/preset"], viteFinal: createStorybookViteConfig() };\n',
    );
    expect((await doctor()).diagnostics).toEqual([]);
  });

  it("names the addon that a Storybook config without createStorybookMain needs", async () => {
    write(".storybook/main.ts", "export default { addons: [] };\n");
    expect(await onlyDiagnostic()).toEqual(warning("storybook.addon"));
    const own = (addons: string) =>
      write(
        ".storybook/main.ts",
        `export default { addons: [${addons}], viteFinal: createStorybookViteConfig() };\n`,
      );
    own("");
    const found = await onlyDiagnostic();
    expect(found).toEqual(warning("storybook.addon"));
    expect(found).toMatchObject({
      file: ".storybook/main.ts",
      message: expect.stringContaining(
        'Add "@devdogsuga/design-kit/storybook/preset" to addons',
      ),
    });
    own('"@devdogsuga/design-kit/storybook/preset"');
    expect((await doctor()).diagnostics).toEqual([]);
    write(".storybook/main.ts", "export default createStorybookMain();\n");
    expect((await doctor()).diagnostics).toEqual([]);
    write(
      ".storybook/main.ts",
      'import { createStorybookMain } from "@devdogsuga/design-kit/storybook/base";\nexport default createStorybookMain({ framework: "@storybook/react-vite" });\n',
    );
    expect((await doctor()).diagnostics).toEqual([]);
  });

  it("warns when the story tests do not read a CSS option of Vite", async () => {
    write(
      "vitest.config.ts",
      'import { createStorybookTestProject } from "@devdogsuga/design-kit/vitest";\nexport default { test: { projects: [createStorybookTestProject({ rootDir: "." })] } };\n',
    );
    write("vite.config.ts", "export default { css: { modules: {} } };\n");
    const found = await onlyDiagnostic();
    expect(found).toEqual(warning("storybook.css-differs"));
    expect(found).toMatchObject({
      file: "vitest.config.ts",
      message: expect.stringContaining("css.modules from vite.config.ts"),
    });
  });

  it("warns when the manager registers no badges", async () => {
    remove(".storybook/manager.ts");
    expect(await onlyDiagnostic()).toEqual(warning("storybook.badges"));
    write(".storybook/manager.js", "addons.setConfig(tagBadgeConfig);\n");
    expect((await doctor()).diagnostics).toEqual([]);
  });
});

describe("eslint.preset-missing", () => {
  it("asks for the config of a file in routes", async () => {
    const run = createRun();
    await doctor({}, run);
    expect(run.mock.calls.map(([, args]) => args)).toContainEqual(
      expect.arrayContaining(["--print-config", "src/routes/index.tsx"]),
    );
  });

  it.each<[string, unknown]>([
    ["is missing", { rules: {} }],
    ["is off", { rules: { "boundaries/dependencies": [0] } }],
    [
      "has no elements",
      { rules: { "boundaries/dependencies": [2] }, settings: {} },
    ],
  ])("reports a rule that %s", async (_, eslint) => {
    expect(await onlyDiagnostic(createRun({ eslint }))).toEqual(
      error("eslint.preset-missing"),
    );
  });

  it("compares the five elements with design-kit.json", async () => {
    const config = eslintConfig({ ui: "src/ui", routes: "src/app" });
    expect(
      (config.settings["boundaries/elements"] as { type: string }[]).map(
        ({ type }) => type,
      ),
    ).toEqual(["ui-draft", "ui", "components", "routes", "app"]);
    const { message } = await onlyDiagnostic(createRun({ eslint: config }));
    expect(message).toContain('"ui" is src/ui');
    expect(message).toContain('"routes" is src/app');
    expect(message).not.toContain('"components"');
  });

  it("reports each element that the config lacks", async () => {
    for (const type of ["ui-draft", "ui", "components", "routes", "app"]) {
      const config = eslintConfig();
      config.settings["boundaries/elements"] = (
        config.settings["boundaries/elements"] as { type: string }[]
      ).filter((element) => element.type !== type);
      const { message } = await onlyDiagnostic(createRun({ eslint: config }));
      expect(message).toContain(`"${type}" is missing`);
    }
  });

  it.each([
    ["a wrong entry before the right one", "src/old-ui"],
    ["two equal entries", "src/components/ui"],
  ])("reports a type with %s", async (_, pattern) => {
    const config = eslintConfig();
    const elements = config.settings["boundaries/elements"] as object[];
    config.settings["boundaries/elements"] = [
      { type: "ui", pattern },
      ...elements,
    ];
    const diagnostic = await onlyDiagnostic(createRun({ eslint: config }));
    expect(diagnostic).toEqual(error("eslint.preset-missing"));
    expect(diagnostic.message).toContain('"ui" is registered 2 times');
    expect(diagnostic.fix).toContain('{ ignores: ["storybook-static/**"] }');
    expect(diagnostic.message).toContain(pattern);
  });

  it("says that ESLint is missing when no folder has it", async () => {
    // pnpm prints the first line for a command that it does not find.
    const run = vi.fn<RunCommandFn>(async (_, args) =>
      args.includes("--print-config")
        ? { exitCode: 1, stdout: "undefined\n", stderr: "" }
        : { exitCode: 0, stdout: "", stderr: "" },
    );
    const { message, fix } = await onlyDiagnostic(run);
    expect(message).toContain("ESLint is not installed");
    expect(message).not.toContain("undefined");
    expect(fix).toContain("Add eslint to devDependencies");

    // Yarn Plug'n'Play has no folder with the files of a package.
    write(".pnp.cjs", "");
    expect((await onlyDiagnostic(run)).message).toContain("could not read");
  });

  it("reports an ESLint that fails", async () => {
    write("node_modules/.bin/eslint", "");
    const run = vi.fn<RunCommandFn>(async (_, args) =>
      args.includes("--print-config")
        ? { exitCode: 2, stdout: "", stderr: "Bad config" }
        : { exitCode: 0, stdout: "", stderr: "" },
    );
    expect((await onlyDiagnostic(run)).message).toContain("Bad config");
  });

  it("reads the config that the real ESLint prints", async () => {
    symlinkSync(join(root, "node_modules"), join(app, "node_modules"), "dir");
    const run: RunCommandFn = (command, args, options) =>
      args.includes("--print-config")
        ? runCommand(command, args, options)
        : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" });

    write(
      "eslint.config.mjs",
      `import boundaries from "eslint-plugin-boundaries";
console.log("Loading the config.");
export default [{ files: ["**/*.tsx"], plugins: { boundaries }, ...${JSON.stringify(eslintConfig())} }];
`,
    );
    expect((await doctor({}, run)).diagnostics).toEqual([]);

    write("eslint.config.mjs", "export default [{ files: ['**/*.tsx'] }];\n");
    expect((await onlyDiagnostic(run)).id).toBe("eslint.preset-missing");
  }, 30_000);
});

describe("stories", () => {
  it("reports each story coverage failure", async () => {
    write(`${paths.ui}/button.tsx`, "export const Button = () => null;\n");
    write(`${paths.draft}/card.tsx`, "export const Card = () => null;\n");
    const result = await doctor();
    expect(result.exitCode).toBe(1);
    expect(result.diagnostics.map(({ id, file }) => [id, file])).toEqual([
      ["stories.coverage", `${paths.ui}/button.tsx`],
      ["stories.coverage", `${paths.draft}/card.tsx`],
    ]);
  });

  it("counts the baseline, and --strict fails on it", async () => {
    const exclude = ["a", "b"].map((name) => `${paths.ui}/${name}.tsx`);
    for (const file of exclude) write(file, "export const A = () => null;\n");
    writeConfig({ storyCoverage: { exclude } });
    expect((await onlyDiagnostic()).message).toContain("2 components");
    const found = await onlyDiagnostic();
    expect(found).toEqual(warning("stories.baseline"));
    expect(found.fix).toContain("design-kit review");
    expect(found.fix).toContain("design-kit doctor --strict --allow-baseline");
    expect(await doctor({ strict: true })).toMatchObject({
      ok: false,
      exitCode: 1,
    });
  });

  describe("--strict --allow-baseline", () => {
    const writeBaseline = () => {
      const file = `${paths.ui}/a.tsx`;
      write(file, "export const A = () => null;\n");
      writeConfig({ storyCoverage: { exclude: [file] } });
    };

    it("still reports the baseline but exits 0 when it is the only warning", async () => {
      writeBaseline();
      const result = await doctor({ strict: true, allowBaseline: true });
      expect(result).toMatchObject({ ok: true, exitCode: 0 });
      expect(result.diagnostics).toEqual([
        expect.objectContaining({
          id: "stories.baseline",
          severity: "warning",
        }),
      ]);
    });

    it("has no effect without --strict", async () => {
      writeBaseline();
      expect(await doctor({ allowBaseline: true })).toMatchObject({
        ok: true,
        exitCode: 0,
      });
    });

    it.each([
      ["kit.update-available", () => writeConfig({ kitVersion: "0.0.1" })],
      [
        "skill.outdated",
        () => {
          const file = ".claude/skills/design-system/SKILL.md";
          const text = readFileSync(join(app, file), "utf8");
          write(file, text.replace("description: Use", "description: Always"));
        },
      ],
    ])("exits 1 for another warning, %s", async (id, change) => {
      change();
      const config = JSON.parse(
        readFileSync(join(app, "design-kit.json"), "utf8"),
      ) as DesignKitConfig;
      const file = `${paths.ui}/a.tsx`;
      write(file, "export const A = () => null;\n");
      writeConfig({ ...config, storyCoverage: { exclude: [file] } });
      const result = await doctor({ strict: true, allowBaseline: true });
      expect(result).toMatchObject({ ok: false, exitCode: 1 });
      expect(result.diagnostics.map((diagnostic) => diagnostic.id)).toEqual(
        expect.arrayContaining(["stories.baseline", id]),
      );
    });

    it("exits 1 for an error", async () => {
      writeBaseline();
      write(`${paths.draft}/card.tsx`, "export const Card = () => null;\n");
      expect(await doctor({ strict: true, allowBaseline: true })).toMatchObject(
        { ok: false, exitCode: 1 },
      );
    });
  });
});

describe("approvals", () => {
  const FILE = "design-approvals/ui-button.json";
  const component = `${paths.ui}/button.tsx`;
  const code = 'import "../../lib/a";\nexport const Button = () => null;\n';
  const story = `${paths.ui}/button.stories.tsx`;
  const storyCode =
    'import { Button } from "./button";\nexport default { component: Button, tags: ["agreed"] };\n';
  /** Every approval of the button covers its story file. */
  const always = { [story]: sha256(storyCode) };
  const approval = {
    schemaVersion: 1,
    item: "ui-button",
    name: "Button",
    proposedBy: "Ada",
    approvedAt: "2026-12-25T10:00:00.000Z",
    decisions: [],
    variations: ["default/desktop/light"],
    devices: mergeDevices(),
    waived: [],
    storyFile: story,
  };
  beforeEach(() => {
    write(component, code);
    write(story, storyCode);
    write("src/lib/a.ts", "// a\n");
    writeJson(FILE, {
      ...approval,
      files: {
        [component]: sha256(code),
        "src/lib/a.ts": sha256("// a\n"),
        ...always,
      },
    });
  });

  it("says nothing while every file is the approved one", async () => {
    write(component, code.replaceAll("\n", "\r\n"));
    write("design-approvals/README.md", "notes");
    expect(await doctor({ strict: true })).toMatchObject({
      ok: true,
      diagnostics: [],
    });
  });

  it("approvals.outdated names the files that changed or are gone", async () => {
    write(component, "export const Button = () => 1;\n");
    remove("src/lib/a.ts");
    expect(await onlyDiagnostic()).toEqual({
      id: "approvals.outdated",
      severity: "warning",
      exitCode: 0,
      file: FILE,
      message: `Button is not the version that Ada approved: ${component} changed, src/lib/a.ts is gone.`,
      fix: 'Review it again with "npx --no -- design-kit review".',
    });
  });

  it("approvals.outdated finds a changed story file", async () => {
    write(story, `${storyCode}export const Other = {};\n`);
    expect((await onlyDiagnostic()).message).toBe(
      `Button is not the version that Ada approved: ${story} changed.`,
    );
  });

  it("approvals.orphaned covers a component that is gone, whatever else changed", async () => {
    remove(component);
    remove(approval.storyFile);
    write("src/lib/a.ts", "// b\n");
    expect(await onlyDiagnostic()).toMatchObject({
      id: "approvals.orphaned",
      exitCode: 0,
      file: FILE,
      message: expect.stringContaining(approval.storyFile),
      fix: expect.stringContaining(`Delete ${FILE}.`),
    });
  });

  it("approvals.orphaned works without a storyFile", async () => {
    const { storyFile, ...rest } = approval;
    writeJson(FILE, { ...rest, files: { [component]: sha256("") } });
    remove(component);
    remove(storyFile);
    expect(await onlyDiagnostic()).toEqual(warning("approvals.orphaned"));
  });

  describe("a component that imports a file with only exports", () => {
    const tokens = "src/lib/tokens.ts";
    beforeEach(async () => {
      const text = 'import { n } from "../../lib/tokens";\nexport { n };\n';
      write(component, text);
      write(tokens, 'export { n } from "./old";\n');
      write("src/lib/old.ts", "export const n = 1, other = 2;\n");
      write("src/lib/new.ts", "export const n = 2;\n");
      const config = readDesignKitConfig(app);
      const sources = await createSourceReader({ appDir: app, config }).read([
        { id: "button", kind: "component", file: story },
      ]);
      writeJson(FILE, { ...approval, files: sources.button!.files });
    });

    it("says nothing about an export that the component does not use", async () => {
      expect((await doctor({ strict: true })).diagnostics).toEqual([]);
      write(tokens, 'export * from "./new";\nexport { n } from "./old";\n');
      expect((await doctor({ strict: true })).diagnostics).toEqual([]);
    });

    it("approvals.outdated finds another export of the same file", async () => {
      write(tokens, 'export { other as n } from "./old";\n');
      expect((await onlyDiagnostic()).message).toBe(
        `Button is not the version that Ada approved: ${tokens} changed.`,
      );
    });

    it("approvals.outdated finds an export that leads to another file", async () => {
      write(tokens, 'export { n } from "./new";\n');
      expect((await onlyDiagnostic()).message).toBe(
        "Button is not the version that Ada approved: src/lib/new.ts is new, src/lib/old.ts is not used any more, src/lib/tokens.ts changed.",
      );
    });
  });

  it("approvals.outdated finds a file that the story of another item owns", async () => {
    // An export file with a story is in the approval, and doctor accepts it.
    const text = 'import { Icon } from "../icon";\nexport { Icon };\n';
    write(component, text);
    write("src/components/icon.tsx", 'export { Icon } from "../lib/a";\n');
    write("src/components/icon.stories.tsx", "export default {};\n");
    const files = {
      [component]: sha256(text),
      "src/components/icon.tsx": sha256('export { Icon } from "../lib/a";\n'),
      "src/lib/a.ts": sha256("// a\n"),
      ...always,
    };
    writeJson(FILE, { ...approval, files });
    expect((await doctor({ strict: true })).diagnostics).toEqual([]);
    write("src/components/icon.tsx", 'export { Icon } from "../lib/a"; \n');
    expect((await onlyDiagnostic()).message).toContain("icon.tsx changed");
  });

  it("approvals.invalid covers one bad path, and the others are checked", async () => {
    writeJson("design-approvals/ui-card.json", {
      ...approval,
      item: "ui-card",
      name: "Card",
      files: { "a\u0000b": sha256("") },
    });
    write("src/lib/a.ts", "// b\n");
    const { diagnostics } = await doctor();
    expect(diagnostics.map(({ id, file }) => [id, file])).toEqual([
      ["approvals.invalid", "design-approvals/ui-card.json"],
      ["approvals.outdated", FILE],
    ]);
  });

  it("approvals.invalid covers a damaged file", async () => {
    write(FILE, "<<<<<<< HEAD\n");
    expect(await onlyDiagnostic()).toMatchObject({
      id: "approvals.invalid",
      severity: "warning",
      exitCode: 0,
      file: FILE,
    });
  });

  it("fails with --strict, also with --allow-baseline", async () => {
    write("src/lib/a.ts", "// b\n");
    for (const allowBaseline of [false, true]) {
      expect(await doctor({ strict: true, allowBaseline })).toMatchObject({
        ok: false,
        exitCode: 1,
      });
    }
  });

  describe("a component without a review", () => {
    const promoted = {
      ...{ ...approval, proposedBy: "Grace", reviewed: false },
      ...{ variations: [], files: { [component]: sha256("old") } },
    };
    const info = {
      id: "approvals.unreviewed",
      severity: "info",
      message: "Grace promoted Button without a review.",
      file: FILE,
      fix: 'Review it with "npx --no -- design-kit review".',
    };

    it("approvals.unreviewed never fails, also with --strict", async () => {
      writeJson(FILE, promoted);
      expect(await doctor({ strict: true })).toMatchObject({
        ...{ ok: true, exitCode: 0, diagnostics: [info] },
      });
    });

    it("approvals.orphaned still covers it when it is gone", async () => {
      writeJson(FILE, promoted);
      remove(component);
      remove(story);
      expect(await onlyDiagnostic()).toEqual(warning("approvals.orphaned"));
    });

    it("approvals.absent is one line with the first five names", async () => {
      const names = ["f", "e", "d", "c", "b", "a"];
      for (const name of names) {
        write(`${paths.ui}/${name}.tsx`, "export const A = () => null;\n");
        write(`${paths.ui}/${name}.stories.tsx`, storyCode);
      }
      const absent = {
        id: "approvals.absent",
        severity: "info",
        message: `6 components in ${paths.ui} have no approval file: a, b, c, d, e, and 1 more.`,
        file: paths.ui,
        fix: 'Review them with "npx --no -- design-kit review".',
      };
      expect(await doctor({ strict: true })).toMatchObject({
        ...{ ok: true, exitCode: 0, diagnostics: [absent] },
      });
      for (const name of names.slice(1)) remove(`${paths.ui}/${name}.tsx`);
      for (const name of names.slice(1))
        remove(`${paths.ui}/${name}.stories.tsx`);
      expect((await onlyDiagnostic()).message).toBe(
        `1 component in ${paths.ui} has no approval file: f.`,
      );
      // An approval under another id, from before the field storyFile.
      const { storyFile: _, ...old } = approval;
      const files = { [`${paths.ui}/f.stories.tsx`]: sha256(storyCode) };
      writeJson("design-approvals/f.json", { ...old, item: "f", files });
      expect((await doctor()).diagnostics).toEqual([]);
    });

    it("approvals.absent names a component of any type", async () => {
      write(`${paths.ui}/a.vue`, "<template><i /></template>\n");
      write(`${paths.ui}/a.stories.js`, storyCode);
      write(`${paths.ui}/helper.js`, "");
      expect((await onlyDiagnostic()).message).toBe(
        `1 component in ${paths.ui} has no approval file: a.`,
      );
    });

    it("approvals.absent leaves out what another check reports", async () => {
      remove(FILE);
      writeConfig({ storyCoverage: { exclude: [component] } });
      write(story, storyCode.replace("agreed", "proposed"));
      write(`${paths.ui}/tabs.tsx`, "export const Tabs = () => null;\n");
      expect((await doctor()).diagnostics.map(({ id }) => id)).toEqual([
        ...["stories.coverage", "stories.baseline"],
      ]);
      // Nobody can tell whose approval this is.
      writeConfig();
      write(story, storyCode);
      write(FILE, "{");
      expect((await doctor()).diagnostics.map(({ id }) => id)).toEqual([
        ...["stories.coverage", "approvals.invalid"],
      ]);
    });
  });

  it("checks only the approvals with approvalsOnly", async () => {
    write("src/lib/a.ts", "// b\n");
    // Each of these is a problem for the other checks.
    remove("components.json");
    write("design-review.json", "{");
    const run = createRun();
    const result = await doctor({ approvalsOnly: true, strict: true }, run);
    expect(result.exitCode).toBe(1);
    expect(result.diagnostics.map(({ id }) => id)).toEqual([
      "approvals.outdated",
    ]);
    expect(run).not.toHaveBeenCalled();
    remove("design-kit.json");
    expect(
      (await doctor({ approvalsOnly: true }, run)).diagnostics.map(
        ({ id }) => id,
      ),
    ).toEqual(["config.invalid"]);
  });

  it("does not need Storybook", async () => {
    write("src/lib/a.ts", "// b\n");
    const result = await doctor({ skipStorybook: true });
    expect(result.diagnostics.map(({ id }) => id)).toEqual([
      "approvals.outdated",
    ]);
  });
});

describe("review.designs-invalid", () => {
  const FILE = "design-review.json";
  const designs = {
    schemaVersion: 1,
    designs: [{ id: "calm", name: "Calm" }],
    items: [],
    decisions: [],
  };

  it("accepts a valid file, and an app without one", async () => {
    expect((await doctor()).diagnostics).toEqual([]);
    write(FILE, `// Notes\n${JSON.stringify(designs)}\n`);
    expect((await doctor()).diagnostics).toEqual([]);
  });

  it("reports each problem with the file", async () => {
    writeJson(FILE, {
      ...designs,
      designs: [{ id: "Calm", name: "Calm" }],
      decisions: undefined,
    });
    const { diagnostics, exitCode } = await doctor();
    const problem = {
      id: "review.designs-invalid",
      severity: "error",
      file: FILE,
    };
    expect(exitCode).toBe(1);
    expect(diagnostics).toEqual([
      { ...problem, message: "decisions is missing." },
      {
        ...problem,
        message:
          'designs[0].id must have only lowercase letters, digits and single hyphens, such as "field-notes".',
      },
    ]);
  });

  it("names the line of broken JSON", async () => {
    write(FILE, '{\n  "schemaVersion": 1,\n  "designs": [}\n');
    const found = await onlyDiagnostic();
    expect(found).toEqual(error("review.designs-invalid"));
    expect(found.message).toContain("on line 3.");
  });

  it("reports a path that is no file", async () => {
    mkdirSync(join(app, FILE));
    const found = await onlyDiagnostic();
    expect(found).toEqual(error("review.designs-invalid"));
    expect(found.message).toContain("cannot be read");
  });
});

describe("the folder of the review", () => {
  const git = async (...args: string[]) => {
    const { exitCode, stderr } = await runCommand("git", args, { cwd: app });
    if (exitCode !== 0) throw new Error(stderr);
  };
  /** The real Git, and the usual answers of ESLint and Storybook. */
  const runWithGit = () => {
    const other = createRun();
    return vi.fn<RunCommandFn>((command, args, options) =>
      command === "git"
        ? runCommand(command, args, options)
        : other(command, args, options),
    );
  };
  const asksGit = (run: ReturnType<typeof runWithGit>) =>
    run.mock.calls.some(([command]) => command === "git");
  /** What `design-kit review` leaves behind. */
  const writeState = () => {
    write(".design-kit/.gitignore", "*\n");
    write(".design-kit/review.json", "{}");
    write(".design-kit/studio-1.json", "{}");
  };

  it("says nothing in an app that never used review", async () => {
    const outside = runWithGit();
    expect((await doctor({}, outside)).diagnostics).toEqual([]);
    expect(asksGit(outside)).toBe(false);
    await git("init", "--quiet");
    expect((await doctor({}, runWithGit())).diagnostics).toEqual([]);
  });

  it("says nothing while Git ignores the folder", async () => {
    await git("init", "--quiet");
    writeState();
    expect((await doctor({}, runWithGit())).diagnostics).toEqual([]);
    // Git may keep the file that ignores the others.
    write(".design-kit/.gitignore", "*\n!.gitignore\n");
    await git("add", ".design-kit");
    expect((await doctor({}, runWithGit())).diagnostics).toEqual([]);
  });

  it("says nothing without a Git repository", async () => {
    writeState();
    remove(".design-kit/.gitignore");
    vi.stubEnv("GIT_CEILING_DIRECTORIES", dirname(app));
    expect((await doctor({}, runWithGit())).diagnostics).toEqual([]);
  });

  it("review.not-ignored covers files that Git would add", async () => {
    await git("init", "--quiet");
    writeState();
    remove(".design-kit/.gitignore");
    const found = await onlyDiagnostic(runWithGit());
    expect(found).toEqual(warning("review.not-ignored"));
    expect(found.message).toContain(".design-kit/review.json");
    expect(found.message).toContain(".design-kit/studio-1.json");
    expect(found.file).toBe(".design-kit");
    expect(found.fix).toContain(".gitignore");
    write(".gitignore", ".design-kit/\n");
    expect((await doctor({}, runWithGit())).diagnostics).toEqual([]);
  });

  it("review.not-ignored covers files that Git has already", async () => {
    await git("init", "--quiet");
    writeState();
    await git("add", "--force", ".design-kit/review.json");
    const found = await onlyDiagnostic(runWithGit());
    expect(found).toEqual(warning("review.not-ignored"));
    expect(found.message).not.toContain("studio-1.json");
    expect(found.fix).toContain("git rm -r --cached .design-kit");
    // The next commit has the file, although the folder is gone.
    rmSync(join(app, ".design-kit"), { recursive: true });
    expect((await onlyDiagnostic(runWithGit())).message).toContain(
      ".design-kit/review.json",
    );
  });

  it("review.not-ignored works in an app below the root of the repository", async () => {
    const outside = mkdtempSync(join(tmpdir(), "design-kit-repository-"));
    try {
      const nested = join(outside, "web app");
      cpSync(app, nested, { recursive: true });
      const inner = app;
      app = nested;
      try {
        await runCommand("git", ["init", "--quiet"], { cwd: outside });
        writeState();
        remove(".design-kit/.gitignore");
        expect((await onlyDiagnostic(runWithGit())).message).toContain(
          " .design-kit/review.json",
        );
      } finally {
        app = inner;
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "review.state-linked covers a link, and Git is not asked",
    async () => {
      await git("init", "--quiet");
      write("other/review.json", "{}");
      symlinkSync(join(app, "other"), join(app, ".design-kit"));
      const run = runWithGit();
      const found = await onlyDiagnostic(run);
      expect(found).toEqual(error("review.state-linked"));
      expect(found.file).toBe(".design-kit");
      expect(found.fix).toContain("Delete the link .design-kit");
      expect(asksGit(run)).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "review.state-linked covers a link to nothing",
    async () => {
      symlinkSync(join(app, "gone"), join(app, ".design-kit"));
      expect(await onlyDiagnostic()).toEqual(error("review.state-linked"));
    },
  );
});

describe("deprecated options", () => {
  const PREVIEW = ".storybook/preview.ts";
  const preview = (options: string) =>
    `import { createStorybookPreview } from "@devdogsuga/design-kit/storybook";\nexport default createStorybookPreview(${options});\n`;

  it("storybook.annotations-deprecated names the file and the replacement", async () => {
    write(PREVIEW, preview("{ annotations: true }"));
    const found = await onlyDiagnostic();
    expect(found).toEqual(warning("storybook.annotations-deprecated"));
    expect(found.file).toBe(PREVIEW);
    expect(found.fix).toContain("npx --no -- design-kit review");
  });

  it("prototype.canvas-deprecated names each file and the replacement", async () => {
    const canvas =
      'import { PrototypeCanvas } from "@devdogsuga/design-kit/prototype";\nexport const Page = () => <PrototypeCanvas variants={[]} />;\n';
    write("src/prototypes/list.tsx", canvas);
    write("src/routes/compare.tsx", canvas);
    const { diagnostics, exitCode } = await doctor();
    expect(exitCode).toBe(0);
    expect(
      diagnostics.map(({ id, severity, file }) => [id, severity, file]),
    ).toEqual([
      ["prototype.canvas-deprecated", "warning", "src/prototypes/list.tsx"],
      ["prototype.canvas-deprecated", "warning", "src/routes/compare.tsx"],
    ]);
    expect(diagnostics[0]!.fix).toContain("npx --no -- design-kit review");
  });
});

describe("tailwind.none", () => {
  it("says that the lint rules are off, and checks no cn tables", async () => {
    writeJson("package.json", { devDependencies: { vite: "8.4.4" } });
    write(paths.theme, ":root { --text-section: 2rem; }\n");
    remove("components.json");
    const result = await doctor({ strict: true });
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toMatchObject([
      { id: "tailwind.none", severity: "info" },
    ]);
  });
});

describe("cn.missing", () => {
  beforeEach(() =>
    writeJson("package.json", { devDependencies: { tailwindcss: "4.3.0" } }),
  );

  it("reports every file that imports cn", async () => {
    write("src/components/nav/nav.tsx", 'import { cn } from "cn";\n');
    write(`${paths.ui}/utils.ts`, "export { cn } from 'cn';\n");
    const result = await doctor();
    expect(result.diagnostics.map(({ id, file }) => [id, file])).toEqual([
      ["cn.missing", `${paths.ui}/utils.ts`],
      ["cn.missing", "src/components/nav/nav.tsx"],
    ]);
    expect(result.exitCode).toBe(1);
  });

  it("reports an import() with a template literal", async () => {
    write(
      "src/components/lazy.ts",
      "export const load = () => import(`cn`);\nexport const engine = () => import(`cn/engine`);\n",
    );
    write(
      "src/components/other.ts",
      "export const load = () => import(`~/lib/cn`);\nexport const text = `cn`;\n",
    );
    expect(
      (await doctor()).diagnostics.map(({ id, file }) => [id, file]),
    ).toEqual([["cn.missing", "src/components/lazy.ts"]]);
  });

  it("ignores comments, strings, and other modules", async () => {
    write(
      "src/components/nav.ts",
      '// import { cn } from "cn";\nimport { cn as x } from "~/lib/cn";\nexport const name = "cn";\n',
    );
    expect((await doctor()).diagnostics).toEqual([]);
  });
});

describe("theme.dark-scope", () => {
  const TEST = `${paths.foundations}/design-kit.test.ts`;
  const LIGHT = ":root { --a: #fff; }\n";
  const writeTest = (options = "") =>
    write(
      TEST,
      `import { defineDesignKitTests } from "@devdogsuga/design-kit/vitest";\n// scopes\ndefineDesignKitTests({ rootDir: ".", cssFiles: [], pairs: [], ${options} });\n`,
    );

  it("warns when the contrast test finds no dark theme", async () => {
    writeConfig({ colorSchemes: ["light", "dark"] });
    write(paths.theme, `${LIGHT}.night { --a: #000; }\n`);
    writeTest();
    const found = await onlyDiagnostic();
    expect(found).toEqual(warning("theme.dark-scope"));
    expect(found).toMatchObject({
      file: TEST,
      message: expect.stringContaining("pass scopes"),
    });

    write(paths.theme, `${LIGHT}:root.dark { --a: #000; }\n`);
    expect((await doctor()).diagnostics).toEqual([]);
  });

  it.each([
    "scopes: { base: [':root'] }",
    "scopes",
    // Only running the file would show what these hold.
    "...options",
  ])("says nothing about a test with %s", async (options) => {
    writeConfig({ colorSchemes: ["light", "dark"] });
    write(paths.theme, LIGHT);
    writeTest(options);
    expect((await doctor()).diagnostics).toEqual([]);
  });

  it.each<[DesignKitConfig["colorSchemes"]]>([
    [undefined],
    [["light"]],
    [["dark"]],
  ])("says nothing with the color schemes %j", async (colorSchemes) => {
    writeConfig({ colorSchemes });
    write(paths.theme, LIGHT);
    writeTest();
    expect((await doctor()).diagnostics).toEqual([]);
  });
});

describe("readThemeInfo", () => {
  it.each<[string, DarkSwitch | null]>([
    [":root.dark { --a: #000; }\n", { kind: "class", name: "dark" }],
    [".dark { color-scheme: dark; }\n", { kind: "class", name: "dark" }],
    [
      '[data-theme="dark"] { --a: #000; }\n',
      { kind: "attribute", name: "data-theme", value: "dark" },
    ],
    [":root { --a: #000; }\n", null],
    ["@media (prefers-color-scheme: dark) { :root { --a: #000; } }\n", null],
  ])("finds the same dark theme as the contrast test in %j", (css, found) => {
    write(paths.theme, css);
    expect(readThemeInfo(app, paths.theme).darkSwitch).toEqual(found);
    expect(detectColorSchemes(app, paths.theme)).toEqual(
      found ? ["light", "dark"] : ["light"],
    );
  });

  it("lists a custom name once when two files import the same tokens", () => {
    write("src/styles/tokens.css", "@theme {\n  --text-section: 2rem;\n}\n");
    write("src/styles/a.css", '@import "./tokens.css";\n');
    write("src/styles/b.css", '@import "./tokens.css";\n');
    write(paths.theme, '@import "./a.css";\n@import "./b.css";\n');
    expect(readThemeInfo(app, paths.theme).customNames).toEqual({
      text: ["section"],
      spacing: [],
    });
  });
});

describe("collectExportedNames and missingUtilsImports", () => {
  const exportsOf = (file: string) =>
    collectExportedNames(join(app, file), app);

  it("lists values, types and default exports, and follows export * locally", () => {
    write(
      "src/lib/cn.ts",
      [
        'export * from "./values";',
        'export * from "~/lib/types";',
        'export * as tables from "./values";',
        'export * from "./cn";',
        "export function cn() {}",
        "export const { a, b: [c] } = { a: 1, b: [2] };",
        "export interface Props {}",
        "export type Size = 'sm';",
        "export enum Tone { Light }",
        "const local = 1;",
        "export { local as renamed, type Props as P };",
        "export default cn;",
      ].join("\n"),
    );
    write("src/lib/values.ts", "export const merge = 1;\nexport default 2;\n");
    write("src/lib/types.ts", "export type ClassValue = string;\n");
    expect(exportsOf("src/lib/cn.ts")).toEqual({
      names: new Set([
        "merge",
        "ClassValue",
        "tables",
        "cn",
        "a",
        "c",
        "Props",
        "Size",
        "Tone",
        "renamed",
        "P",
        "default",
      ]),
      complete: true,
    });
  });

  it("marks the names incomplete for export * from a package", () => {
    write("src/lib/cn.ts", 'export * from "clsx";\nexport const cn = 1;\n');
    const exported = exportsOf("src/lib/cn.ts");
    expect(exported).toEqual({ names: new Set(["cn"]), complete: false });
    // clsx may export ClassValue, so only names that cannot exist count.
    expect(
      missingUtilsImports(
        'import type { ClassValue } from "cn";\nimport cn from "cn";\n',
        "a.tsx",
        exported,
      ),
    ).toEqual(["default"]);
  });

  it("lists every name that the helper lacks", () => {
    const exported = { names: new Set(["cn", "Size"]), complete: true };
    const source = [
      'import { cn, type ClassValue } from "cn";',
      'import type { Size, Tone } from "cn";',
      'import merge from "cn";',
      'import * as utils from "cn";',
      'export { cn as join, twMerge } from "cn";',
      'export * from "cn";',
      'import "cn";',
      'type Value = import("cn").Variants.Props;',
      'const later = () => import("cn");',
      "const lazy = () => import(`cn`);",
      'import { other } from "~/lib/other";',
    ].join("\n");
    expect(missingUtilsImports(source, "a.tsx", exported)).toEqual([
      "ClassValue",
      "Tone",
      "default",
      "* as namespace",
      "twMerge",
      "Variants",
    ]);
    expect(
      missingUtilsImports(
        'import { cn } from "cn";\nconst x = import("cn");\n',
        "a.tsx",
        exported,
      ),
    ).toEqual([]);
  });
});

describe("cn.custom-theme", () => {
  const css =
    "@theme {\n  --text-section: 2rem;\n  --text-section--line-height: 1;\n  --spacing-section: 4rem;\n}\n";
  const viteConfig =
    'import { resolve } from "node:path";\nexport default { resolve: { alias: [{ find: /^cn$/, replacement: resolve(import.meta.dirname, "src/lib/cn.ts") }] } };\n';
  const tablesModule =
    'import { createCn } from "cn/engine";\nimport tables from "./cn-tables";\nexport const cn = createCn(tables);\n';
  /** A module that keeps every class. */
  const ownModule = "export const cn = (classes: string) => classes;\n";
  const linkPackages = () =>
    symlinkSync(join(root, "node_modules"), join(app, "node_modules"), "dir");
  const writeCnProject = (module: string, config = viteConfig) => {
    linkPackages();
    write(paths.theme, css);
    addPath();
    write("vite.config.ts", config);
    write("src/lib/cn.ts", module);
  };
  const addPath = () =>
    writeJson("tsconfig.json", {
      compilerOptions: {
        paths: { "~/*": ["./src/*"], cn: ["./src/lib/cn.ts"] },
      },
    });

  it("ignores stock names, companions, and shadows", async () => {
    write(
      paths.theme,
      "@theme {\n  --text-9xl: 1rem;\n  --text-sm--line-height: 1;\n  --text-shadow-glow: 0 0 1px red;\n  --spacing: 4px;\n  --spacing-px: 1px;\n  --spacing-18: 72px;\n  --spacing-1\\.5: 6px;\n}\n",
    );
    expect((await doctor()).diagnostics).toEqual([]);
  });

  it("needs the tsconfig path, the module, and the Vite alias", async () => {
    write(paths.theme, css);
    expect(await onlyDiagnostic()).toMatchObject({
      id: "cn.custom-theme",
      severity: "error",
      file: "tsconfig.json",
      message: expect.stringContaining("--text-section, --spacing-section"),
    });
    addPath();
    expect((await onlyDiagnostic()).file).toBe("tsconfig.json");
    write("src/lib/cn.ts", tablesModule);
    expect((await onlyDiagnostic()).file).toBe("vite.config.ts");
    write("vite.config.ts", viteConfig);
    expect((await onlyDiagnostic()).file).toBe("src/lib/cn.ts");
  });

  it("names the cn:build script when the tables are missing", async () => {
    write(paths.theme, css);
    addPath();
    write("vite.config.ts", viteConfig);
    write("src/lib/cn.ts", tablesModule);
    const diagnostic = await onlyDiagnostic();
    expect(diagnostic).toEqual(error("cn.custom-theme"));
    expect(diagnostic).toMatchObject({
      file: "src/lib/cn.ts",
      message: expect.stringContaining("./cn-tables"),
      fix: "npm run cn:build",
    });
  });

  it("reports another import that does not resolve", async () => {
    writeCnProject(`import "./missing";\n${ownModule}`);
    const diagnostic = await onlyDiagnostic();
    expect(diagnostic).toEqual(error("cn.custom-theme"));
    expect(diagnostic.file).toBe("src/lib/cn.ts");
    expect(diagnostic.message).toContain("./missing");
    expect(diagnostic.message).not.toContain("cn:build");
  }, 30_000);

  it.each([
    ["throws", 'throw new Error("Broken module");\n', "Broken module"],
    ["has no cn", "export const other = 1;\n", "named cn"],
    ["ends the process", "process.exit(7);\n", "exit code 7"],
  ])(
    "reports a module that %s",
    async (_, module, message) => {
      writeCnProject(module);
      const diagnostic = await onlyDiagnostic();
      expect(diagnostic).toEqual(error("cn.custom-theme"));
      expect(diagnostic.message).toContain(message);
    },
    30_000,
  );

  it("follows tsconfig paths, and accepts a module that prints", async () => {
    writeCnProject(
      `import { keep } from "~/lib/keep";\nconsole.log("from cn");\nexport const cn = (classes: string) => { console.log("from cn"); return keep(classes); };\nsetInterval(() => {}, 1000);\n`,
    );
    write("src/lib/keep.ts", "export const keep = (a: string) => a;\n");
    expect((await doctor()).diagnostics).toEqual([]);
  }, 30_000);

  it("does not accept an alias in a comment or a string", async () => {
    const entry = '{ find: /^cn$/, replacement: "/x" }';
    for (const config of [
      `// ${entry}\nexport default {};\n`,
      `export default { resolve: { alias: [/* ${entry} */] } };\n`,
      `export const text = '${entry}';\nexport default {};\n`,
      'export default { resolve: { alias: { cn: "/x" } } };\n',
      `const unused = { resolve: { alias: [{ find: /^cn$/, replacement: resolve(import.meta.dirname, "src/lib/cn.ts") }] } };\nexport default { plugins: [] };\n`,
    ]) {
      write(paths.theme, css);
      addPath();
      write("src/lib/cn.ts", ownModule);
      write("vite.config.ts", config);
      expect(await onlyDiagnostic()).toMatchObject({
        id: "cn.custom-theme",
        file: "vite.config.ts",
        message: expect.stringContaining("no /^cn$/ alias"),
      });
    }
  });

  it("rejects an earlier alias that shadows /^cn$/", async () => {
    write(paths.theme, css);
    addPath();
    write("src/lib/cn.ts", ownModule);
    write(
      "vite.config.ts",
      `import { resolve } from "node:path";
export default {
  resolve: {
    alias: [
      { find: "cn", replacement: "/missing" },
      { find: /^cn$/, replacement: resolve(import.meta.dirname, "src/lib/cn.ts") },
    ],
  },
};
`,
    );
    expect(await onlyDiagnostic()).toMatchObject({
      id: "cn.custom-theme",
      file: "vite.config.ts",
      message: expect.stringContaining("shadows /^cn$/"),
    });
  });

  it("evaluates a separate vitest.config cn alias target", async () => {
    writeCnProject(ownModule);
    write(
      "src/lib/broken-cn.ts",
      'import "./missing";\nexport const cn = (x: string) => x;\n',
    );
    write(
      "vitest.config.ts",
      `import { resolve } from "node:path";
export default {
  resolve: {
    alias: [{ find: /^cn$/, replacement: resolve(import.meta.dirname, "src/lib/broken-cn.ts") }],
  },
};
`,
    );
    expect(await onlyDiagnostic()).toMatchObject({
      id: "cn.custom-theme",
      file: "src/lib/broken-cn.ts",
    });
  });

  it("rejects object-form cn aliases in vitest.config", async () => {
    writeCnProject(ownModule);
    write(
      "vitest.config.ts",
      'export default { resolve: { alias: { cn: "/broken" } } };\n',
    );
    expect(await onlyDiagnostic()).toMatchObject({
      id: "cn.custom-theme",
      file: "vitest.config.ts",
    });
  });

  it.each([
    ["is missing", '"/missing"', "/missing, which does not exist"],
    [
      "is missing in the app",
      'resolve(import.meta.dirname, "src/lib/nope.ts")',
      `${join("src", "lib", "nope.ts")}, which does not exist`,
    ],
    ["is a relative path", '"./src/lib/cn.ts"', "needs an absolute path"],
    ["comes from unknown code", "findCn()", "cannot read the path findCn()"],
  ])("reports an alias whose target %s", async (_, replacement, message) => {
    write(paths.theme, css);
    addPath();
    write("src/lib/cn.ts", ownModule);
    const config = `export default { resolve: { alias: [{ find: /^cn$/, replacement: ${replacement} }] } };\n`;
    write("vite.config.ts", config);
    const diagnostic = await onlyDiagnostic();
    expect(diagnostic).toEqual(error("cn.custom-theme"));
    expect(diagnostic.file).toBe("vite.config.ts");
    expect(diagnostic.message).toContain(message);

    // Story tests read vitest.config.ts instead.
    write("vitest.config.ts", config);
    write("vite.config.ts", viteConfig);
    expect((await onlyDiagnostic()).file).toBe("vitest.config.ts");
  });

  it.each([
    'resolve(import.meta.dirname, "src/lib/cn.ts")',
    'resolve(__dirname, "./src/lib/cn.ts")',
    'path.resolve(__dirname, "src", "lib/cn")',
    'path.join(import.meta.dirname, "src/lib/cn.ts")',
    'resolve("src/lib/cn.ts")',
    'fileURLToPath(new URL("./src/lib/cn.ts", import.meta.url))',
    'new URL("./src/lib/cn.ts", import.meta.url).pathname',
    "`${import.meta.dirname}/src/lib/cn.ts`",
    "cnModule",
    '"/src/lib/cn.ts"',
  ])("reads the alias target %s", (replacement) => {
    write("src/lib/cn.ts", ownModule);
    const text = `const cnModule = resolve(import.meta.dirname, "src/lib/cn.ts");
const shared = [{ find: /^cn$/, replacement: ${replacement} }];
export default defineConfig(({ mode }) => ({ resolve: { alias: [{ find: "~", replacement: "/src" }, ...shared] } }));
`;
    expect(readCnAlias(join(app, "vite.config.ts"), text)?.module).toBe(
      join(app, "src/lib/cn.ts"),
    );
  });

  it("evaluates the local cn", async () => {
    linkPackages();
    write(paths.theme, css);
    write("vite.config.ts", viteConfig);
    write("src/routes/index.tsx", 'export const c = "text-section p-section";');
    addPath();

    // The default tables drop text-section.
    write("src/lib/cn.ts", 'export { cn } from "cn";\n');
    expect(await onlyDiagnostic()).toMatchObject({
      id: "cn.custom-theme",
      file: "src/lib/cn.ts",
      message: expect.stringContaining("--text-section"),
    });

    write("src/lib/cn.ts", tablesModule);
    await build({
      cwd: app,
      full: true,
      css: paths.theme,
      out: "src/lib/cn-tables.ts",
    });
    expect((await doctor()).diagnostics).toEqual([]);
  }, 30_000);

  describe("spacing names", () => {
    const spacingCss =
      "@theme {\n  --spacing: 4px;\n  --spacing-section: 4rem;\n  --spacing-gutter: 1rem;\n  --spacing-1\\.5: 6px;\n}\n";
    const writeSpacingProject = (module: string, source: string) => {
      writeCnProject(module);
      write(paths.theme, spacingCss);
      write("src/routes/index.tsx", `export const c = "${source}";\n`);
    };
    const buildTables = (full = false) =>
      build({
        cwd: app,
        full,
        content: ["src/routes/*.tsx"],
        css: paths.theme,
        out: "src/lib/cn-tables.ts",
      });

    it("accepts tables that cn:build wrote for names in an imported file", async () => {
      writeSpacingProject(tablesModule, "p-section");
      write(paths.theme, '@import "./spacing.css";\n');
      write("src/styles/spacing.css", spacingCss);
      await buildTables();
      expect((await doctor()).diagnostics).toEqual([]);
    }, 30_000);

    it("reports names that the default tables do not merge", async () => {
      writeSpacingProject('export { cn } from "cn";\n', "p-section");
      const diagnostic = await onlyDiagnostic();
      expect(diagnostic).toMatchObject({
        id: "cn.custom-theme",
        severity: "error",
        file: "src/lib/cn.ts",
        fix: "npm run cn:build",
        message: expect.stringContaining(
          'cn("p-section p-4") keeps both classes.',
        ),
      });
      expect(diagnostic.message).toContain(
        "Affected names: --spacing-section, --spacing-gutter.",
      );
    }, 30_000);

    it("reports text and spacing names in one diagnostic", async () => {
      writeCnProject('export { cn } from "cn";\n');
      expect((await onlyDiagnostic()).message).toContain(
        "Affected names: --text-section, --spacing-section.",
      );
    }, 30_000);

    it("reports only the names added after the last cn:build", async () => {
      writeSpacingProject(tablesModule, "p-section p-4");
      write(paths.theme, "@theme { --spacing-section: 4rem; }\n");
      await buildTables();
      write(
        paths.theme,
        "@theme { --spacing-section: 4rem; --spacing-hero: 8rem; }\n",
      );
      const { message } = await onlyDiagnostic();
      expect(message).toContain('cn("p-hero p-4")');
      expect(message).toContain("Affected names: --spacing-hero.");
    }, 30_000);

    // Without "full", the tables leave out each utility that no file uses, so
    // `cn` does not merge even its stock classes.
    it.each([
      ["every utility", "flex", true],
      ["padding only", "p-section", false],
      ["gap only", "gap-4", false],
      ["no spacing utility", "flex", false],
    ])(
      "accepts tables with %s",
      async (_, source, full) => {
        writeSpacingProject(tablesModule, source);
        await buildTables(full);
        expect((await doctor()).diagnostics).toEqual([]);
      },
      30_000,
    );

    // The tables know only the utilities that the source file uses.
    it.each([
      "pt",
      "mb",
      "gap-x",
      "mx",
      "space-y",
      "size",
      "min-h",
      "max-w",
      "inset-x",
      "top",
      "translate-x",
      "scroll-m",
      "scroll-pt",
    ])(
      "finds stale tables in a project that uses only %s",
      async (utility) => {
        writeSpacingProject(tablesModule, `${utility}-section`);
        write(paths.theme, "@theme { --spacing-section: 4rem; }\n");
        await buildTables();
        expect((await doctor()).diagnostics).toEqual([]);

        write(
          paths.theme,
          "@theme { --spacing-section: 4rem; --spacing-hero: 8rem; }\n",
        );
        const { message } = await onlyDiagnostic();
        expect(message).toContain(
          `cn("${utility}-hero ${utility}-4") keeps both classes.`,
        );
        expect(message).toContain("Affected names: --spacing-hero.");
      },
      30_000,
    );

    // Tailwind has text and radius names such as "lg", but no spacing names.
    it.each(["xs", "sm", "base", "lg", "xl", "2xl"])(
      "reports --spacing-%s, which the default tables do not merge",
      async (name) => {
        writeCnProject('export { cn } from "cn";\n');
        write(paths.theme, `@theme { --spacing-${name}: 1rem; }\n`);
        const { message } = await onlyDiagnostic();
        expect(message).toContain(`cn("p-${name} p-4") keeps both classes.`);
        expect(message).toContain(`Affected names: --spacing-${name}.`);

        write("src/lib/cn.ts", tablesModule);
        await buildTables(true);
        expect((await doctor()).diagnostics).toEqual([]);
      },
      30_000,
    );

    // New tables cannot merge inset-ring with inset-4, because inset-ring
    // draws a ring.
    it("accepts names that another Tailwind class uses", async () => {
      writeSpacingProject(tablesModule, "flex");
      write(
        paths.theme,
        "@theme { --spacing-ring: 1rem; --spacing-reverse: 1rem; }\n",
      );
      await buildTables(true);
      expect((await doctor()).diagnostics).toEqual([]);
    }, 30_000);

    it("accepts numbers, which the default tables merge", async () => {
      writeCnProject('export { cn } from "cn";\n');
      write(
        paths.theme,
        "@theme { --spacing-2: 8px; --spacing-4: 1rem; --spacing-18: 72px; }\n",
      );
      expect((await doctor()).diagnostics).toEqual([]);
    }, 30_000);

    it("does not check a theme with only --spacing", async () => {
      writeCnProject('export { cn } from "cn";\n');
      write(paths.theme, "@theme { --spacing: 4px; }\n");
      expect((await doctor()).diagnostics).toEqual([]);

      // A text name runs the module, and the spacing scale still adds nothing.
      write(paths.theme, "@theme { --spacing: 4px; --text-section: 2rem; }\n");
      const { message } = await onlyDiagnostic();
      expect(message).toContain("--text-section");
      expect(message).not.toContain("spacing");
    }, 30_000);
  });

  describe("a project with its own cn helper", () => {
    const helper =
      'import { clsx } from "clsx";\nexport const cn = (...inputs: string[]) => clsx(inputs);\n';
    beforeEach(() => {
      writeJson("package.json", {
        devDependencies: { tailwindcss: "4.3.0", vite: "8.4.4" },
      });
      writeJson("components.json", {
        style: "new-york",
        tailwind: { css: paths.theme },
        aliases: {
          ui: "~/components/ui",
          components: "~/components",
          utils: "~/lib/cn",
        },
      });
      write(paths.theme, css);
    });

    it("does not check the cn tables", async () => {
      write("src/lib/cn.ts", helper);
      expect((await doctor()).diagnostics).toEqual([]);
    });

    it("still reports a file that imports cn", async () => {
      write("src/lib/cn.ts", helper);
      write(`${paths.draft}/card.tsx`, 'import { cn } from "cn";\n');
      write(`${paths.draft}/card.stories.tsx`, "export default {};\n");
      const { diagnostics } = await doctor();
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          id: "cn.missing",
          file: `${paths.draft}/card.tsx`,
          fix: 'Import cn from "~/lib/cn".',
        }),
      );
      expect(diagnostics.map(({ id }) => id)).not.toContain("cn.custom-theme");
    });

    it("suggests a relative import when TypeScript finds no file through the alias", async () => {
      writeJson("package.json", {
        imports: { "#lib/*": "./src/lib/*" },
        devDependencies: { vite: "8.4.4" },
      });
      writeJson("components.json", {
        style: "new-york",
        tailwind: { css: paths.theme },
        aliases: { ui: "~/components/ui", utils: "#lib/cn" },
      });
      write("src/lib/cn.ts", helper);
      write(`${paths.draft}/card.tsx`, 'import { cn } from "cn";\n');
      expect((await doctor()).diagnostics).toContainEqual(
        expect.objectContaining({
          id: "cn.missing",
          fix: 'Import cn from "../../lib/cn".',
        }),
      );
    });

    it("does not suggest a helper that does not export cn", async () => {
      write(
        "src/lib/cn.ts",
        'import { clsx } from "clsx";\nexport const merge = (...inputs: string[]) => clsx(inputs);\n',
      );
      write(`${paths.draft}/card.tsx`, 'import { cn } from "cn";\n');
      write(`${paths.draft}/card.stories.tsx`, "export default {};\n");
      const { diagnostics } = await doctor();
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          id: "cn.missing",
          file: `${paths.draft}/card.tsx`,
          fix: "npx --no -- design-kit init",
        }),
      );
      expect(diagnostics.map(({ id }) => id)).toContain("cn.custom-theme");
    });

    it.each([
      [
        "imports cn/engine",
        'import { createCn } from "cn/engine";\nexport const cn = createCn({});\n',
      ],
      [
        "imports cn/engine with a template literal",
        "export const cn = async () => (await import(`cn/engine`)).createCn;\n",
      ],
      ["re-exports cn", 'export { cn } from "cn";\n'],
      ["exports no cn", "export const merge = (value: string) => value;\n"],
    ])("checks the cn tables when the helper %s", async (_, module) => {
      write("src/lib/cn.ts", module);
      expect((await doctor()).diagnostics.map(({ id }) => id)).toContain(
        "cn.custom-theme",
      );
    });

    it("checks the cn tables when package.json lists cn", async () => {
      write("src/lib/cn.ts", helper);
      writeJson("package.json", {
        dependencies: { cn: "0.5.2", tailwindcss: "4.3.0" },
      });
      expect((await doctor()).diagnostics.map(({ id }) => id)).toContain(
        "cn.custom-theme",
      );
    });

    it("checks the cn tables when the helper does not exist", async () => {
      expect((await doctor()).diagnostics.map(({ id }) => id)).toContain(
        "cn.custom-theme",
      );
    });
  });

  it("reads custom names from a file that the theme imports", async () => {
    write(paths.theme, '@import "tailwindcss";\n@import "./type.css";\n');
    write("src/styles/type.css", css);
    expect(await onlyDiagnostic()).toMatchObject({
      id: "cn.custom-theme",
      file: "tsconfig.json",
      message: expect.stringContaining("--text-section, --spacing-section"),
    });
  });

  it("reads custom names from a CSS file in a package", async () => {
    write(paths.theme, '@import "@acme/brand/type.css";\n');
    writeJson("node_modules/@acme/brand/package.json", { name: "@acme/brand" });
    write("node_modules/@acme/brand/type.css", css);
    expect((await onlyDiagnostic()).id).toBe("cn.custom-theme");
  });

  it("reports CSS in an imported file that cannot be parsed", async () => {
    write(paths.theme, '@import "./broken.css";\n');
    write("src/styles/broken.css", "@theme {");
    expect(await onlyDiagnostic()).toMatchObject({
      id: "cn.custom-theme",
      file: paths.theme,
    });
  });

  it("reports CSS that cannot be parsed", async () => {
    write(paths.theme, "@theme {");
    expect(await onlyDiagnostic()).toMatchObject({
      id: "cn.custom-theme",
      file: paths.theme,
    });
  });
});

describe("skill.outdated", () => {
  const file = ".claude/skills/design-system/SKILL.md";

  it("compares only the frontmatter", async () => {
    const text = readFileSync(join(app, file), "utf8");
    write(file, `${text}\nMore instructions.\n`);
    expect((await doctor()).diagnostics).toEqual([]);
    write(file, text.replace("description: Use", "description: Always use"));
    expect(await onlyDiagnostic()).toMatchObject({
      id: "skill.outdated",
      severity: "warning",
      file,
      fix: "npx --no -- design-kit update",
    });
  });

  it("compares the design-prototype shim with its own template", async () => {
    const prototype = ".agents/skills/design-prototype/SKILL.md";
    const text = readFileSync(join(app, prototype), "utf8");
    expect(text).toContain("name: design-prototype");
    expect((await doctor()).diagnostics).toEqual([]);
    write(prototype, text.replace("description: Use", "description: Always"));
    expect(await onlyDiagnostic()).toMatchObject({
      id: "skill.outdated",
      file: prototype,
    });
  });

  it("ignores a project without the skill", async () => {
    remove(".agents");
    remove(".claude");
    expect((await doctor()).diagnostics).toEqual([]);
  });
});

describe("design-kit doctor", () => {
  const runDoctorCli = async (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const capture = (list: string[]) => (text: unknown) => {
      list.push(String(text));
      return true;
    };
    vi.spyOn(process.stdout, "write").mockImplementation(capture(out));
    vi.spyOn(process.stderr, "write").mockImplementation(capture(err));
    vi.spyOn(console, "error").mockImplementation((text) => capture(err)(text));
    const exitCode = await runCli(["doctor", "--cwd", app, ...args]);
    process.exitCode = undefined;
    vi.restoreAllMocks();
    return { exitCode, stdout: out.join(""), stderr: err.join("") };
  };

  it("prints only the JSON result to stdout", async () => {
    // Keeps ESLint and Storybook from starting.
    writeJson("design-kit.json", { kitVersion: "0.0.1" });
    const { exitCode, stdout, stderr } = await runDoctorCli("--json");
    expect(exitCode).toBe(1);
    const result = JSON.parse(stdout) as unknown;
    expect(stdout).toBe(`${JSON.stringify(result, null, 2)}\n`);
    expect(result).toMatchObject({ command: "doctor", exitCode: 1 });
    expect(stderr).toContain("npx --no -- design-kit update");
  });

  it("keeps the output of a local cn module out of stdout", async () => {
    symlinkSync(join(root, "node_modules"), join(app, "node_modules"), "dir");
    write(paths.theme, "@theme { --text-section: 2rem; }\n");
    writeJson("tsconfig.json", {
      compilerOptions: {
        paths: { "~/*": ["./src/*"], cn: ["./src/lib/cn.ts"] },
      },
    });
    write(
      "vite.config.ts",
      'export default { resolve: { alias: [{ find: /^cn$/, replacement: "/src/lib/cn.ts" }] } };\n',
    );
    // This proves that the module ran, because --text-section is reported.
    write(
      "src/lib/cn.ts",
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(app, "ran"))}, "");
console.log("from cn");
console.log('{"outputs":[]}');
export const cn = () => { console.log("from cn"); return ""; };
`,
    );
    const { stdout, stderr } = await runDoctorCli("--json", "--skip-storybook");
    const result = JSON.parse(stdout) as { diagnostics: { id: string }[] };
    expect(stdout).toBe(`${JSON.stringify(result, null, 2)}\n`);
    expect(stdout + stderr).not.toContain("from cn");
    expect(existsSync(join(app, "ran"))).toBe(true);
    expect(result.diagnostics.map(({ id }) => id)).toContain("cn.custom-theme");
  }, 30_000);

  it("prints a report for a person", async () => {
    remove("design-kit.json");
    const { stdout } = await runDoctorCli();
    expect(stdout).toMatch(/^Errors:\n {2}config\.invalid: /);
  });

  it("prints information apart from the problems, with --approvals", async () => {
    write(`${paths.ui}/button.tsx`, "export const Button = () => null;\n");
    write(`${paths.ui}/button.stories.tsx`, "export default {};\n");
    remove("components.json");
    expect(await runDoctorCli("--approvals", "--strict")).toMatchObject({
      exitCode: 0,
      stdout: `Information:\n  approvals.absent: ${paths.ui}: 1 component in ${paths.ui} has no approval file: button.\n    Fix: Review it with "npx --no -- design-kit review".\n`,
    });
  });

  it("exits 2 on an unknown flag", async () => {
    expect(await runDoctorCli("--unknown")).toMatchObject({
      exitCode: 2,
      stdout: "",
    });
  });

  it("accepts --allow-baseline", async () => {
    // An invalid config keeps ESLint and Storybook from starting.
    writeJson("design-kit.json", { kitVersion: "0.0.1" });
    const { exitCode, stdout } = await runDoctorCli(
      "--strict",
      "--allow-baseline",
      "--json",
    );
    expect(exitCode).toBe(1);
    const result = JSON.parse(stdout) as { diagnostics: { id: string }[] };
    expect(result.diagnostics.map(({ id }) => id)).not.toContain(
      "cli.invalid-arguments",
    );
  });

  it("returns one JSON error object for doctor --cwd --json", async () => {
    const out = await runDoctorCli("--cwd", "--json");
    expect(out.exitCode).toBe(2);
    const parsed = JSON.parse(out.stdout) as {
      ok: boolean;
      exitCode: number;
      diagnostics: { id: string }[];
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.exitCode).toBe(2);
    expect(parsed.diagnostics[0]?.id).toBe("cli.invalid-arguments");
  });
});

describe("localCommand", () => {
  it("starts the installed file", () => {
    write("node_modules/.bin/eslint", "");
    expect(localCommand(app, "eslint", ["."])).toEqual({
      command: join(app, "node_modules/.bin/eslint"),
      args: ["."],
    });
  });

  it("stops pnpm from installing packages when the file is missing", () => {
    writeJson("package.json", { packageManager: "pnpm@12.21.0" });
    expect(localCommand(app, "eslint", ["."])).toEqual({
      command: "pnpm",
      args: ["--config.verify-deps-before-run=false", "exec", "eslint", "."],
    });
  });
});

it("never mentions CODEOWNERS in the commands", () => {
  for (const file of ["doctor.ts", "init.ts", "update.ts", "index.ts"]) {
    expect(readFileSync(join(root, "src/cli", file), "utf8")).not.toContain(
      "CODEOWNERS",
    );
  }
});
