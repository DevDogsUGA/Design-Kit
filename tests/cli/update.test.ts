import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  renderManagedTemplates,
  type RunCommandFn,
  sha256,
} from "../../src/cli/doctor";
import { runCli } from "../../src/cli/index";
import {
  runUpdate,
  type UpdateDeps,
  type UpdateOptions,
} from "../../src/cli/update";
import {
  type DesignKitConfig,
  readDesignKitConfig,
} from "../../src/core/config";
import { KIT_VERSION } from "../../src/core/version";

const root = fileURLToPath(new URL("../..", import.meta.url));
const terminal = { env: {}, stdinIsTTY: true, stdoutIsTTY: true };
const paths: DesignKitConfig["paths"] = {
  draft: "src/components/ui-draft",
  ui: "src/components/ui",
  components: "src/components",
  routes: "src/routes",
  hooks: "src/hooks",
  theme: "src/app.css",
  foundations: "src/design",
};

let app: string;
let stderr: string[];
let run: ReturnType<typeof vi.fn<RunCommandFn>>;

beforeEach(() => {
  app = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-update-")));
  stderr = [];
  run = vi.fn<RunCommandFn>(async () => ({
    exitCode: 0,
    stdout: "",
    stderr: "",
  }));
  writeJson("package.json", { devDependencies: { vite: "8.4.4" } });
  writeJson("components.json", {
    style: "new-york",
    tailwind: { css: paths.theme },
    aliases: { components: "~/components", ui: "~/components/ui" },
  });
  writeJson("tsconfig.json", {
    compilerOptions: { paths: { "~/*": ["./src/*"] } },
  });
  write(paths.theme, ":root { --background: #111; }\n");
  write(`${paths.ui}/.gitkeep`, "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(app, { recursive: true, force: true });
});

const read = (path: string) => readFileSync(join(app, path), "utf8");
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(app, path)), { recursive: true });
  writeFileSync(join(app, path), text);
};
const writeJson = (path: string, value: unknown) =>
  write(path, `${JSON.stringify(value, null, 2)}\n`);
const writeConfig = (changes: Partial<DesignKitConfig> = {}) =>
  writeJson("design-kit.json", {
    schemaVersion: 1,
    kitVersion: KIT_VERSION,
    framework: "vite",
    paths,
    ...changes,
  });
const snapshot = () =>
  readdirSync(app, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort()
    .map((file) => [file, readFileSync(file, "utf8")]);

const update = (
  options: Partial<UpdateOptions> = {},
  deps: Partial<UpdateDeps> = {},
) =>
  runUpdate(
    {
      cwd: app,
      yes: false,
      json: false,
      dryRun: false,
      onPrepare: false,
      checkComponents: false,
      applyComponents: false,
      ...options,
    },
    { run, terminal, stderr: (text) => stderr.push(text), ...deps },
  );

const updateDiagnostics = (result: Awaited<ReturnType<typeof runUpdate>>) =>
  result.diagnostics.filter(({ id }) => id.startsWith("update."));

describe("--on-prepare", () => {
  it.each<[string, Partial<DesignKitConfig> | null, NodeJS.ProcessEnv]>([
    ["design-kit.json is missing", null, {}],
    ["the version is current", {}, {}],
    ["the version is newer", { kitVersion: "99.0.0" }, {}],
    ["CI is set", { kitVersion: "0.0.1" }, { CI: "true" }],
    [
      "the check is turned off",
      { kitVersion: "0.0.1" },
      { DESIGN_KIT_NO_UPDATE_CHECK: "1" },
    ],
  ])("exits 0 and does nothing when %s", async (_, config, env) => {
    if (config) writeConfig(config);
    const before = snapshot();
    const confirm = vi.fn(async () => true);
    const result = await update(
      { onPrepare: true },
      { confirm, terminal: { ...terminal, env } },
    );
    expect(result).toMatchObject({ ok: true, exitCode: 0, updated: [] });
    expect(confirm).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(stderr).toEqual([]);
    expect(snapshot()).toEqual(before);
  });

  it("prints one notice without a terminal", async () => {
    writeConfig({ kitVersion: "0.0.1" });
    const before = snapshot();
    const confirm = vi.fn(async () => true);
    const result = await update(
      { onPrepare: true },
      { confirm, terminal: { ...terminal, stdinIsTTY: false } },
    );
    expect(result).toMatchObject({ exitCode: 0, updated: [] });
    expect(confirm).not.toHaveBeenCalled();
    expect(stderr).toEqual([
      `design-kit.json was written by Design-Kit 0.0.1, but ${KIT_VERSION} is installed. Run "npx --no design-kit update".\n`,
    ]);
    expect(snapshot()).toEqual(before);
  });

  it("changes nothing after No or a cancelled prompt", async () => {
    writeConfig({ kitVersion: "0.0.1" });
    const before = snapshot();
    for (const answer of [false, Symbol("cancel")]) {
      const confirm = vi.fn(async () => answer);
      const result = await update({ onPrepare: true }, { confirm });
      expect(result).toMatchObject({ exitCode: 0, updated: [] });
      expect(confirm).toHaveBeenCalledTimes(1);
    }
    expect(snapshot()).toEqual(before);
  });

  it("updates after Yes", async () => {
    writeConfig({ kitVersion: "0.0.1" });
    const result = await update(
      { onPrepare: true },
      { confirm: async () => true },
    );
    expect(result.updated).toEqual(["design-kit.json"]);
    expect(readDesignKitConfig(app).kitVersion).toBe(KIT_VERSION);
    expect(run.mock.calls.flatMap(([, args]) => args)).not.toContain("doctor");
  });
});

describe("templates", () => {
  const file = ".storybook/manager.ts";
  const old = "// Old template.\nregisterTagBadges();\n";
  const current = () =>
    renderManagedTemplates(app, { paths }).find(({ path }) => path === file)!
      .content;

  it("migrates the config and keeps the other keys", async () => {
    const kept = {
      storyCoverage: { exclude: ["src/components/ui/a.tsx"] },
      upstreamComponents: {
        a: { hash: sha256("a"), shadcnVersion: "4.0.0" },
      },
    };
    writeConfig({ kitVersion: "0.0.1", ...kept });
    write("src/components/ui/a.tsx", "");
    await update();
    expect(readDesignKitConfig(app)).toEqual({
      schemaVersion: 1,
      kitVersion: KIT_VERSION,
      framework: "vite",
      paths,
      ...kept,
    });
  });

  it("updates an untouched template and its hash", async () => {
    write(file, old);
    writeConfig({ templateHashes: { [file]: sha256(old) } });
    const result = await update();
    expect(result.updated).toEqual([file, "design-kit.json"]);
    expect(read(file)).toBe(current());
    expect(readDesignKitConfig(app).templateHashes).toEqual({
      [file]: sha256(current()),
    });
    expect((await update()).updated).toEqual([]);
  });

  it("writes nothing with --dry-run", async () => {
    write(file, old);
    writeConfig({
      kitVersion: "0.0.1",
      templateHashes: { [file]: sha256(old) },
    });
    const before = snapshot();
    expect((await update({ dryRun: true })).updated).toEqual([
      file,
      "design-kit.json",
    ]);
    expect(snapshot()).toEqual(before);
  });

  it.each([
    ["an edited template", { [file]: sha256(old) }],
    // init skips such a file, so it has no hash.
    ["a template without a recorded hash", undefined],
  ])("keeps %s and prints a diff", async (_, templateHashes) => {
    const edited = `${old}// Mine.\n`;
    write(file, edited);
    writeConfig({ templateHashes });
    const result = await update();
    expect(read(file)).toBe(edited);
    expect(result.exitCode).toBe(0);
    expect(result.skipped).toEqual([{ path: file, reason: "modified" }]);
    expect(updateDiagnostics(result)).toEqual([
      expect.objectContaining({
        id: "update.template-modified",
        severity: "warning",
        file,
      }),
    ]);
    const diff = stderr.join("");
    expect(diff).toContain(`--- ${file}\tyours`);
    expect(diff).toContain("\n@@ ");
    expect(diff).toContain("\n-// Mine.\n");
    expect(diff).toContain("\n+import { registerTagBadges }");
    expect(readDesignKitConfig(app).templateHashes).toEqual(templateHashes);
  });

  it("does not bring back a deleted file", async () => {
    writeConfig({ templateHashes: { [file]: sha256(old) } });
    await update();
    expect(existsSync(join(app, file))).toBe(false);
  });

  it("names the package that a new dark theme needs", async () => {
    const preview = ".storybook/preview.ts";
    const single = renderManagedTemplates(app, { paths }).find(
      ({ path }) => path === preview,
    )!.content;
    write(preview, single);
    writeConfig({ templateHashes: { [preview]: sha256(single) } });
    write(paths.theme, ":root { --a: #111; }\n.dark { --a: #222; }\n");
    const result = await update();
    expect(read(preview)).toContain("@storybook/addon-themes");
    expect(result.nextSteps.join()).toContain("@storybook/addon-themes@11.0.7");
  });

  it("exits 2 without a valid config", async () => {
    expect(await update()).toMatchObject({ ok: false, exitCode: 2 });
    writeConfig({ schemaVersion: 9 } as never);
    expect((await update()).diagnostics[0]!.id).toBe("config.invalid");
  });

  it("attaches the findings of doctor without changing the exit code", async () => {
    writeConfig();
    write(`${paths.draft}/card.tsx`, "export const Card = () => null;\n");
    const result = await update();
    expect(result.exitCode).toBe(0);
    expect(result.diagnostics.map(({ id }) => id)).toContain(
      "stories.coverage",
    );
  });
});

describe("components", () => {
  const recorded = "export const Button = 1;\n";
  const changed = "export const Button = 2;\n";
  const file = `${paths.draft}/button.tsx`;
  const entry = (source: string) => ({
    hash: sha256(source),
    shadcnVersion: "4.0.0",
  });
  const fetches = (source: string) => ({
    fetchUpstream: vi.fn(async () => source),
  });

  beforeEach(() =>
    writeConfig({ upstreamComponents: { button: entry(recorded) } }),
  );

  it("does not ask shadcn without a flag", async () => {
    write(file, recorded);
    const deps = fetches(changed);
    await update({}, deps);
    expect(deps.fetchUpstream).not.toHaveBeenCalled();
  });

  it("says nothing when upstream did not change, even after local edits", async () => {
    for (const local of [recorded, "// Mine.\n"]) {
      write(file, local);
      const result = await update({ applyComponents: true }, fetches(recorded));
      expect(read(file)).toBe(local);
      expect(result.skipped).toEqual([]);
      expect(result.nextSteps).toEqual([]);
      expect(updateDiagnostics(result)).toEqual([]);
    }
    expect(stderr).toEqual([]);
  });

  it("reports a fast-forward and applies it on request", async () => {
    write(file, recorded);
    const report = await update({ checkComponents: true }, fetches(changed));
    expect(read(file)).toBe(recorded);
    expect(report.nextSteps).toEqual([
      expect.stringContaining("npx --no design-kit update --apply-components"),
    ]);

    const before = snapshot();
    const plan = await update(
      { applyComponents: true, dryRun: true },
      fetches(changed),
    );
    expect(plan.updated).toContain(file);
    expect(snapshot()).toEqual(before);

    const result = await update({ applyComponents: true }, fetches(changed));
    expect(result.updated).toEqual([file, "design-kit.json"]);
    expect(read(file)).toBe(changed);
    expect(readDesignKitConfig(app).upstreamComponents).toEqual({
      button: { hash: sha256(changed), shadcnVersion: "4.24.1" },
    });
  });

  it("prints a diff when both sides changed", async () => {
    write(file, "// Mine.\n");
    const result = await update({ applyComponents: true }, fetches(changed));
    expect(read(file)).toBe("// Mine.\n");
    expect(updateDiagnostics(result)).toEqual([
      expect.objectContaining({
        id: "update.component-upstream-changed",
        severity: "warning",
        file,
      }),
    ]);
    expect(stderr.join("")).toContain("\n-// Mine.\n+export const Button = 2;");
    expect(readDesignKitConfig(app).upstreamComponents).toEqual({
      button: entry(recorded),
    });
  });

  it("finds an approved component and skips a deleted one", async () => {
    write(`${paths.ui}/button.tsx`, recorded);
    writeConfig({
      upstreamComponents: { button: entry(recorded), gone: entry("gone") },
    });
    const result = await update({ applyComponents: true }, fetches(changed));
    expect(read(`${paths.ui}/button.tsx`)).toBe(changed);
    expect(result.skipped).toEqual([{ path: "gone", reason: "missing" }]);
  });

  it("does not treat a moved dependency as an edit", async () => {
    const dialog = (specifier: string, value = 1) =>
      `import { Button } from "${specifier}";\nexport const Dialog = ${value};\n`;
    const upstream = "~/components/ui/button";
    writeConfig({
      upstreamComponents: { dialog: entry(dialog(upstream)) },
    });
    write(`${paths.draft}/button.tsx`, "");
    // `add` points the import at the draft beside it.
    write(`${paths.draft}/dialog.tsx`, dialog("./button"));

    const same = await update(
      { applyComponents: true },
      fetches(dialog(upstream)),
    );
    expect(same.updated).toEqual([]);

    await update({ applyComponents: true }, fetches(dialog(upstream, 2)));
    expect(read(`${paths.draft}/dialog.tsx`)).toBe(
      dialog("~/components/ui-draft/button", 2),
    );
    // The next check compares with the hash of the rewritten file.
    const next = await update(
      { applyComponents: true },
      fetches(dialog(upstream, 2)),
    );
    expect(next.updated).toEqual([]);
    expect(updateDiagnostics(next)).toEqual([]);
  });

  it("reads the source from the box that shadcn prints", async () => {
    write(file, recorded);
    run.mockImplementation(async (_, args) => ({
      exitCode: 0,
      stdout: args.includes("--view")
        ? `- Resolving items.\n┌ shadcn add button (dry run)\n│\n├ src/components/ui/button.tsx (create) 4 lines\n│ ┌──────\n│ │ const a = "│ │ ";\n│ │ \n│ │ export { a };\n│ │ \n│ └──────\n│\n└ Run without --dry-run to apply.\n`
        : "",
      stderr: "",
    }));
    await update({ applyComponents: true });
    expect(read(file)).toBe('const a = "│ │ ";\n\nexport { a };\n');
    expect(run.mock.calls.find(([, args]) => args.includes("--view"))).toEqual([
      "npx",
      [
        "--yes",
        "shadcn@4.24.1",
        "add",
        "button",
        "--yes",
        "--dry-run",
        "--view",
        "button.tsx",
      ],
      { cwd: app },
    ]);
  });

  it("exits 3 when shadcn fails, after checking the rest", async () => {
    write(file, recorded);
    write(`${paths.ui}/card.tsx`, recorded);
    writeConfig({
      upstreamComponents: { button: entry(recorded), card: entry(recorded) },
    });
    const result = await update(
      { applyComponents: true },
      {
        fetchUpstream: async (name) => {
          if (name === "button") throw new Error("No network");
          return changed;
        },
      },
    );
    expect(result).toMatchObject({ ok: false, exitCode: 3 });
    expect(updateDiagnostics(result)[0]!.message).toContain("No network");
    expect(read(`${paths.ui}/card.tsx`)).toBe(changed);
  });
});

describe("design-kit update", () => {
  it("prints only the JSON result to stdout", async () => {
    vi.stubEnv("CI", undefined);
    vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", undefined);
    writeConfig({ kitVersion: "0.0.1" });
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((text) => {
      out.push(String(text));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((text) => {
      err.push(String(text));
      return true;
    });
    const exitCode = await runCli([
      "update",
      "--on-prepare",
      "--json",
      "--cwd",
      app,
    ]);
    process.exitCode = undefined;
    vi.restoreAllMocks();
    expect(exitCode).toBe(0);
    const text = out.join("");
    const result = JSON.parse(text) as unknown;
    expect(text).toBe(`${JSON.stringify(result, null, 2)}\n`);
    expect(result).toMatchObject({ command: "update", updated: [] });
    expect(err).toHaveLength(1);
  });

  it("does not wait for stdin in a child process", async () => {
    writeConfig({ kitVersion: "0.0.1" });
    const script = `
      import { createServer } from "vite";
      const server = await createServer({
        root: ${JSON.stringify(root)},
        configFile: false,
        logLevel: "silent",
        server: { middlewareMode: true, ws: false, watch: null },
        optimizeDeps: { noDiscovery: true },
      });
      const { runCli } = await server.ssrLoadModule("/src/cli/index.ts");
      const code = await runCli(["update", "--on-prepare", "--cwd", ${JSON.stringify(app)}]);
      await server.close();
      process.exit(code);
    `;
    const { CI: _ci, DESIGN_KIT_NO_UPDATE_CHECK: _off, ...env } = process.env;
    // stdin stays open and sends nothing. A prompt would wait forever.
    const child = spawn(
      process.execPath,
      ["--input-type=module", "--eval", script],
      { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += String(chunk)));
    child.stderr.on("data", (chunk) => (err += String(chunk)));
    const code = await new Promise((done) => child.on("close", done));
    expect({ code, out }).toEqual({ code: 0, out: "" });
    expect(err.trim()).toBe(
      `design-kit.json was written by Design-Kit 0.0.1, but ${KIT_VERSION} is installed. Run "npx --no design-kit update".`,
    );
  }, 20_000);
});
