import {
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
  type DoctorOptions,
  hasHash,
  localCommand,
  renderManagedTemplates,
  runCommand,
  type RunCommandFn,
  runDoctor,
  sha256,
} from "../../src/cli/doctor";
import { runCli } from "../../src/cli/index";
import { type DesignKitConfig } from "../../src/core/config";
import { KIT_VERSION } from "../../src/core/version";
import { designKit } from "../../src/eslint/index";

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
    devDependencies: { vite: "8.4.4" },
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
      fix: "npx --no design-kit update",
    });
    write(file, `${old}// Edited.\n`);
    expect((await doctor()).diagnostics).toEqual([]);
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
  it("must exist", async () => {
    remove("components.json");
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

  it("accepts a path with ./ and a trailing slash", async () => {
    writeConfig({ paths: { ...paths, ui: "./src/components/ui/" } });
    expect((await doctor()).diagnostics).toEqual([]);
  });

  it("warns about a style without Radix", async () => {
    writeComponents("base-nova");
    expect(await onlyDiagnostic()).toEqual(warning("components.base"));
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
    write(".storybook/main.ts", "export default {};\n");
    expect((await doctor()).diagnostics).toEqual([]);
    writeConfig({ framework: "vinext" });
    expect(await onlyDiagnostic()).toEqual(error("storybook.vinext-filter"));
    write(
      ".storybook/main.ts",
      "export default { viteFinal: createStorybookViteConfig() };\n",
    );
    expect((await doctor()).diagnostics).toEqual([]);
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

  it("reports an ESLint that fails", async () => {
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
    expect(await onlyDiagnostic()).toEqual(warning("stories.baseline"));
    expect(await doctor({ strict: true })).toMatchObject({
      ok: false,
      exitCode: 1,
    });
  });
});

describe("cn.missing", () => {
  beforeEach(() => writeJson("package.json", { devDependencies: {} }));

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

  it("ignores comments, strings, and other modules", async () => {
    write(
      "src/components/nav.ts",
      '// import { cn } from "cn";\nimport { cn as x } from "~/lib/cn";\nexport const name = "cn";\n',
    );
    expect((await doctor()).diagnostics).toEqual([]);
  });
});

describe("cn.custom-theme", () => {
  const css =
    "@theme {\n  --text-section: 2rem;\n  --text-section--line-height: 1;\n  --spacing-section: 4rem;\n}\n";
  const viteConfig =
    'export default { resolve: { alias: [{ find: /^cn$/, replacement: "x" }] } };\n';
  const addPath = () =>
    writeJson("tsconfig.json", {
      compilerOptions: {
        paths: { "~/*": ["./src/*"], cn: ["./src/lib/cn.ts"] },
      },
    });

  it("ignores stock names, companions, and shadows", async () => {
    write(
      paths.theme,
      "@theme {\n  --text-9xl: 1rem;\n  --text-sm--line-height: 1;\n  --text-shadow-glow: 0 0 1px red;\n  --spacing: 4px;\n  --spacing-lg: 1rem;\n}\n",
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
    write("src/lib/cn.ts", 'export { cn } from "./missing";\n');
    expect((await onlyDiagnostic()).file).toBe("vite.config.ts");
    write("vite.config.ts", viteConfig);
    // The tables do not exist before the first build, so nothing can run.
    expect((await doctor()).diagnostics).toEqual([]);
  });

  it("evaluates the local cn", async () => {
    symlinkSync(join(root, "node_modules"), join(app, "node_modules"), "dir");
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

    write(
      "src/lib/cn.ts",
      'import { createCn } from "cn/engine";\nimport tables from "./cn-tables";\nexport const cn = createCn(tables);\n',
    );
    await build({
      cwd: app,
      full: true,
      css: paths.theme,
      out: "src/lib/cn-tables.ts",
    });
    expect((await doctor()).diagnostics).toEqual([]);
  }, 30_000);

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
      fix: "npx --no design-kit update",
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
    expect(stderr).toContain("npx --no design-kit update");
  });

  it("prints a report for a person", async () => {
    remove("design-kit.json");
    const { stdout } = await runDoctorCli();
    expect(stdout).toMatch(/^Errors:\n {2}config\.invalid: /);
  });

  it("exits 2 on an unknown flag", async () => {
    expect(await runDoctorCli("--unknown")).toMatchObject({
      exitCode: 2,
      stdout: "",
    });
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
