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
import { runAdd } from "../../src/cli/add";
import {
  renderManagedTemplates,
  type RunCommandFn,
  runDoctor,
  sha256,
} from "../../src/cli/doctor";
import { runCli } from "../../src/cli/index";
import { addSkillPointer, ProjectFiles } from "../../src/cli/init";
import {
  runUpdate,
  type UpdateDeps,
  type UpdateOptions,
} from "../../src/cli/update";
import {
  type DesignKitConfig,
  readDesignKitConfig,
} from "../../src/core/config";
import { FileTransaction } from "../../src/core/transaction";
import { KIT_VERSION } from "../../src/core/version";
import {
  withRunner,
  writeFiles,
  YARN_BERRY_LOCKFILE,
} from "../unit/package-managers";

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
  writeApp();
});

/** The files of a small app in `app`. */
function writeApp(): void {
  writeJson("package.json", {
    scripts: { review: "design-kit review" },
    devDependencies: { vite: "8.4.4" },
  });
  write(".gitignore", ".design-kit\n");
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
}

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

describe("an app without components.json", () => {
  it("is updated, and no component is compared with shadcn", async () => {
    rmSync(join(app, "components.json"));
    writeConfig({
      kitVersion: "0.5.0",
      upstreamComponents: {
        button: { hash: "a".repeat(64), shadcnVersion: "4.24.1" },
      },
    });
    const fetchUpstream = vi.fn(async () => "");
    const result = await update({ checkComponents: true }, { fetchUpstream });
    expect(JSON.parse(read("design-kit.json"))).toMatchObject({
      kitVersion: KIT_VERSION,
    });
    expect(fetchUpstream).not.toHaveBeenCalled();
    expect(result.nextSteps.join("\n")).toContain("no components.json");
  });
});

describe("what only init writes", () => {
  const INIT = 'Run "npx --no -- design-kit init --yes --components none';
  const block = (text: string) =>
    `# Rules\n\n<!-- design-kit:start -->\n\n${text}\n\n<!-- design-kit:end -->\n`;
  const messages = async () => {
    const before = snapshot();
    const result = await update();
    const changed = [...result.created, ...result.updated];
    expect(changed).toEqual([]);
    expect(snapshot()).toEqual(before);
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    return updateDiagnostics(result);
  };
  beforeEach(() => writeConfig());

  it.each(["AGENTS.md", "CLAUDE.md"])(
    "says that the text in %s is from another version",
    async (file) => {
      write(file, block("For every UI change, use the skill."));
      expect(await messages()).toEqual([
        {
          ...{ id: "update.instructions-outdated", severity: "info", file },
          message: expect.stringContaining("older version"),
          fix: expect.stringContaining(`${INIT} --no-prepare"`),
        },
      ]);
      // An app without the text left the skills out.
      write(file, "# Rules\n");
      expect(await messages()).toEqual([]);
    },
  );

  it("says nothing after init wrote the text, also with CRLF", async () => {
    write("AGENTS.md", addSkillPointer("# Rules\n").replaceAll("\n", "\r\n"));
    expect(await messages()).toEqual([]);
  });

  it("says that the script review is missing", async () => {
    writeJson("package.json", {
      scripts: { prepare: "design-kit update --on-prepare" },
    });
    expect(await messages()).toEqual([
      {
        ...{ id: "update.review-script-missing", severity: "info" },
        file: "package.json",
        message: expect.stringContaining('script "review"'),
        fix: expect.stringContaining(`${INIT} --no-skills"`),
      },
    ]);
    writeJson("package.json", { scripts: { review: "my-review" } });
    expect(await messages()).toEqual([]);
  });

  it("says that .design-kit is not in .gitignore", async () => {
    write(".gitignore", "node_modules\n");
    expect(await messages()).toEqual([
      {
        ...{ id: "update.not-ignored", severity: "info", file: ".gitignore" },
        message: expect.stringContaining(".design-kit"),
        fix: expect.stringContaining(INIT),
      },
    ]);
    for (const line of ["/.design-kit/", ".design-kit"]) {
      write(".gitignore", `${line}\n`);
      expect(await messages()).toEqual([]);
    }
    rmSync(join(app, ".gitignore"));
    expect(await messages()).toHaveLength(1);
  });
});

describe("a file that someone saves during the update", () => {
  const MAIN = ".storybook/main.ts";
  const OLD = "// Older\n";
  const MINE = "// Mine\n";
  const LATE = "// Late\n";
  /** Files that the update left next to the config of Storybook. */
  const others = () =>
    readdirSync(dirname(join(app, MAIN)))
      .filter((name) => name.includes("main") && name !== "main.ts")
      .map((name) => `${dirname(MAIN)}/${name}`);
  const onWrite = (before: () => void, after: () => void = () => undefined) => {
    const change = FileTransaction.prototype.write;
    vi.spyOn(FileTransaction.prototype, "write").mockImplementation(function (
      this: FileTransaction,
      ...args
    ) {
      before();
      change.apply(this, args);
      after();
    });
  };

  beforeEach(() => {
    write(MAIN, OLD);
    writeConfig({
      kitVersion: "0.5.0",
      templateHashes: { [MAIN]: sha256(OLD) },
    });
  });

  it("replaces the file when nobody does", async () => {
    expect((await update()).updated).toContain(MAIN);
    expect(read(MAIN)).not.toBe(OLD);
  });

  it.each([
    [
      "after update read it",
      () => {
        const plain = ProjectFiles.prototype.read;
        vi.spyOn(ProjectFiles.prototype, "read").mockImplementation(function (
          this: ProjectFiles,
          path,
        ) {
          const before = plain.call(this, path);
          if (path === MAIN) write(MAIN, MINE);
          return before;
        });
      },
    ],
    ["directly before the write", () => onWrite(() => write(MAIN, MINE))],
  ])("keeps an edit from %s, and stops", async (_, save) => {
    save();
    const result = await update();
    vi.restoreAllMocks();
    expect(result).toMatchObject({ ok: false, exitCode: 1 });
    expect(updateDiagnostics(result)).toMatchObject([
      { id: "update.file-changed", file: MAIN },
    ]);
    expect(result.updated).not.toContain(MAIN);
    expect(read(MAIN)).toBe(MINE);
    expect(others()).toEqual([]);
    // So the next command still says that an update is due.
    expect(readDesignKitConfig(app)).toMatchObject({
      kitVersion: "0.5.0",
      templateHashes: { [MAIN]: sha256(OLD) },
    });
  });

  it("names the file with an edit that could not stay at its path", async () => {
    onWrite(
      () => undefined,
      () => {
        // One program still has the old file open, and another saves the new one.
        for (const path of others()) write(path, LATE);
        write(MAIN, MINE);
      },
    );
    const result = await update();
    vi.restoreAllMocks();
    const [copy = "", ...rest] = others();
    expect(rest).toEqual([]);
    expect([read(MAIN), read(copy)].sort()).toEqual([LATE, MINE]);
    expect(updateDiagnostics(result)).toMatchObject([
      { id: "update.file-changed", message: expect.stringContaining(copy) },
    ]);
  });
});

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
      `design-kit.json was written by Design-Kit 0.0.1, but ${KIT_VERSION} is installed. Run "npx --no -- design-kit update".\n`,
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

  describe("colorSchemes", () => {
    const main = ".storybook/main.ts";
    const preview = ".storybook/preview.ts";
    const dark = ":root { --a: #111; }\n.dark { --a: #222; }\n";
    const light = ":root { --a: #111; }\n";
    const writeOld = (changes: Partial<DesignKitConfig>) => {
      write(main, old);
      write(preview, old);
      writeConfig({
        templateHashes: { [main]: sha256(old), [preview]: sha256(old) },
        ...changes,
      });
    };

    it.each<[DesignKitConfig["colorSchemes"], string, string, string, boolean]>(
      [
        [
          ["dark"],
          dark,
          'createStorybookMain({ colorSchemes: ["dark"] })',
          'createStorybookPreview({ colorSchemes: ["dark"] })',
          false,
        ],
        [
          ["light"],
          dark,
          "createStorybookMain({ hasDarkMode: false })",
          "createStorybookPreview()",
          false,
        ],
        [
          ["light", "dark"],
          light,
          "createStorybookMain({ hasDarkMode: true })",
          "withThemeByClassName({",
          true,
        ],
        // A config from 0.1.0 has no key, so the theme CSS decides.
        [
          undefined,
          dark,
          "createStorybookMain({ hasDarkMode: true })",
          "withThemeByClassName({",
          true,
        ],
        [
          undefined,
          light,
          "createStorybookMain({ hasDarkMode: false })",
          "createStorybookPreview()",
          false,
        ],
      ],
    )(
      "renders the Storybook files for %j with the theme %j",
      async (colorSchemes, css, mainCall, previewCall, hasSwitcher) => {
        write(paths.theme, css);
        writeOld({ colorSchemes });
        const result = await update();
        expect(result.updated).toEqual([main, preview, "design-kit.json"]);
        expect(read(main)).toContain(mainCall);
        expect(read(preview)).toContain(previewCall);
        expect(read(preview)).toContain('import "../src/app.css";');
        expect(read(preview).includes("@storybook/addon-themes")).toBe(
          hasSwitcher,
        );
        expect(
          result.nextSteps.join().includes("@storybook/addon-themes@11.0.7"),
        ).toBe(hasSwitcher);

        const config = readDesignKitConfig(app);
        expect(config.colorSchemes).toEqual(colorSchemes);
        expect(config.templateHashes).toEqual({
          [main]: sha256(read(main)),
          [preview]: sha256(read(preview)),
        });
        expect((await update()).updated).toEqual([]);
      },
    );
  });

  describe("skill shims", () => {
    const shim = readFileSync(join(root, "templates/skill-shim.md"), "utf8");
    const prototypeShim = readFileSync(
      join(root, "templates/prototype-skill-shim.md"),
      "utf8",
    );
    const system = (folder: string) =>
      `${folder}/skills/design-system/SKILL.md`;
    const prototype = (folder: string) =>
      `${folder}/skills/design-prototype/SKILL.md`;
    const exists = (path: string) => existsSync(join(app, path));
    /** A project that init 0.3.x set up. */
    const writeOldProject = (folders = [".agents", ".claude"]) => {
      for (const folder of folders) write(system(folder), shim);
      writeConfig({
        kitVersion: "0.3.1",
        templateHashes: Object.fromEntries(
          folders.map((folder) => [system(folder), sha256(shim)]),
        ),
      });
    };

    it("adds the design-prototype shims beside the design-system shims", async () => {
      writeOldProject();
      const result = await update();
      expect(result.created).toEqual([
        prototype(".agents"),
        prototype(".claude"),
      ]);
      expect(read(prototype(".agents"))).toBe(prototypeShim);
      expect(read(prototype(".claude"))).toBe(prototypeShim);
      expect(readDesignKitConfig(app).templateHashes).toMatchObject({
        [prototype(".agents")]: sha256(prototypeShim),
        [prototype(".claude")]: sha256(prototypeShim),
      });
      expect((await update()).created).toEqual([]);
    });

    it("adds a shim only to the agent folder that has the design-system shim", async () => {
      writeOldProject([".claude"]);
      expect((await update()).created).toEqual([prototype(".claude")]);
      expect(exists(prototype(".agents"))).toBe(false);
    });

    it("does not bring back a deleted design-prototype shim", async () => {
      writeOldProject();
      await update();
      rmSync(join(app, prototype(".agents")));
      const result = await update();
      expect(result.created).toEqual([]);
      expect(exists(prototype(".agents"))).toBe(false);
    });

    it("adds no shim to a project set up with --no-skills", async () => {
      writeConfig({ kitVersion: "0.3.1" });
      const result = await update();
      expect(result.created).toEqual([]);
      expect(exists(".agents")).toBe(false);
      expect(exists(".claude")).toBe(false);
    });

    it("plans the shims in a dry run and writes nothing", async () => {
      writeOldProject();
      const before = snapshot();
      const result = await update({ dryRun: true });
      expect(result.created).toEqual([
        prototype(".agents"),
        prototype(".claude"),
      ]);
      expect(snapshot()).toEqual(before);
    });

    it("updates an untouched design-prototype shim and keeps an edited one", async () => {
      const old = "---\nname: design-prototype\ndescription: Old.\n---\n";
      write(prototype(".agents"), old);
      write(prototype(".claude"), `${old}Mine.\n`);
      writeConfig({
        templateHashes: {
          [prototype(".agents")]: sha256(old),
          [prototype(".claude")]: sha256(old),
        },
      });
      const result = await update();
      expect(read(prototype(".agents"))).toBe(prototypeShim);
      expect(read(prototype(".claude"))).toBe(`${old}Mine.\n`);
      expect(result.skipped).toEqual([
        { path: prototype(".claude"), reason: "modified" },
      ]);
    });

    describe("from 0.4.0, whose shims ran npx --no design-kit", () => {
      const shims = {
        [system(".agents")]: shim,
        [system(".claude")]: shim,
        [prototype(".agents")]: prototypeShim,
        [prototype(".claude")]: prototypeShim,
      };
      const old = (text: string) =>
        text.replaceAll("`npx --no -- design-kit ", "`npx --no design-kit ");
      const writeOldShims = () => {
        for (const [path, text] of Object.entries(shims))
          write(path, old(text));
        writeConfig({
          kitVersion: "0.4.0",
          templateHashes: Object.fromEntries(
            Object.entries(shims).map(([path, text]) => [
              path,
              sha256(old(text)),
            ]),
          ),
        });
      };
      const doctor = () =>
        runDoctor(
          {
            cwd: app,
            yes: false,
            json: false,
            dryRun: false,
            strict: false,
            skipStorybook: true,
          },
          { run },
        );
      const shimFindings = async () =>
        (await doctor()).diagnostics
          .filter(
            ({ id, file }) =>
              ["kit.update-available", "skill.outdated"].includes(id) &&
              file !== undefined &&
              file in shims,
          )
          .map(({ id, file, fix }) => ({ id, file, fix }));

      it.each([
        [
          "a Yarn 4 workspace",
          "yarn exec",
          (workspace: string) => {
            writeFiles(workspace, {
              "package.json": `${JSON.stringify({
                private: true,
                workspaces: ["web/*"],
                packageManager: "yarn@4.18.0",
              })}\n`,
              ".yarnrc.yml": "nodeLinker: node-modules\n",
              "yarn.lock": YARN_BERRY_LOCKFILE,
            });
            mkdirSync(join(workspace, ".git"));
            return join(workspace, "web/app");
          },
        ],
        [
          "a pnpm repository",
          "pnpm exec",
          (workspace: string) => {
            writeJson("package.json", {
              devDependencies: { vite: "8.4.4" },
              packageManager: "pnpm@12.21.0",
            });
            mkdirSync(join(workspace, ".git"));
            return workspace;
          },
        ],
      ])(
        "rewrites the shims of %s, and doctor reports them first",
        async (_label, prefix, setup) => {
          const workspace = app;
          app = setup(workspace);
          if (app !== workspace) writeApp();
          try {
            writeOldShims();
            expect(await shimFindings()).toEqual(
              Object.keys(shims).map((file) => ({
                id: "kit.update-available",
                file,
                fix: `${prefix} design-kit update`,
              })),
            );

            const result = await update();
            expect(result.updated).toEqual(
              expect.arrayContaining(Object.keys(shims)),
            );
            const hashes = readDesignKitConfig(app).templateHashes;
            for (const [path, text] of Object.entries(shims)) {
              const expected = withRunner(text, prefix);
              expect(read(path)).toBe(expected);
              expect(read(path)).not.toContain("npx --no");
              expect(hashes?.[path]).toBe(sha256(expected));
            }
            expect(await shimFindings()).toEqual([]);
            expect((await update()).updated).toEqual([]);
          } finally {
            app = workspace;
          }
        },
      );
    });
  });

  it("turns off telemetry in an untouched main.ts after the config asks for it", async () => {
    const main = ".storybook/main.ts";
    const before = renderManagedTemplates(app, { paths }).find(
      ({ path }) => path === main,
    )!.content;
    write(main, before);
    writeConfig({
      disableTelemetry: true,
      templateHashes: { [main]: sha256(before) },
    });
    const result = await update();
    expect(result.updated).toEqual([main, "design-kit.json"]);
    expect(read(main)).toContain("  disableTelemetry: true,\n");
    expect(readDesignKitConfig(app)).toMatchObject({
      disableTelemetry: true,
      templateHashes: { [main]: sha256(read(main)) },
    });
    expect((await update()).updated).toEqual([]);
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
      expect.stringContaining(
        "npx --no -- design-kit update --apply-components",
      ),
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

  const from = (source: string | null, text = recorded) => ({
    ...entry(text),
    source,
  });

  it("asks each source for its component, and keeps the source", async () => {
    const address = "https://acme.test/r/list.json";
    writeConfig({
      upstreamComponents: {
        button: entry(recorded),
        hero: { ...from("@acme/hero"), version: "1.0.0" },
        list: from(address),
      },
    });
    for (const name of ["button", "hero", "list"])
      write(`${paths.draft}/${name}.tsx`, recorded);
    const deps = fetches(changed);
    const result = await update({ applyComponents: true }, deps);
    expect(result).toMatchObject({ exitCode: 0 });
    expect(deps.fetchUpstream.mock.calls).toEqual([
      ["button", app, "button"],
      ["hero", app, "@acme/hero"],
      ["list", app, address],
    ]);
    const next = { hash: sha256(changed), shadcnVersion: "4.24.1" };
    expect(readDesignKitConfig(app).upstreamComponents).toEqual({
      button: next,
      hero: { ...next, source: "@acme/hero" },
      list: { ...next, source: address },
    });
  });

  it("goes on when one registry does not answer", async () => {
    writeConfig({
      upstreamComponents: {
        hero: from("@acme/hero"),
        button: entry(recorded),
      },
    });
    write(`${paths.draft}/hero.tsx`, recorded);
    write(file, recorded);
    const result = await update(
      { applyComponents: true },
      {
        fetchUpstream: async (_name, _app, spec) => {
          if (spec === "@acme/hero") throw new Error("No answer");
          return changed;
        },
      },
    );
    expect(result).toMatchObject({ ok: false, exitCode: 3 });
    expect(updateDiagnostics(result)).toEqual([
      expect.objectContaining({
        id: "update.component-check-failed",
        message: "@acme/hero did not return the source of hero. No answer",
      }),
    ]);
    expect(read(file)).toBe(changed);
  });

  it("does not compare a component from a local file", async () => {
    writeConfig({ upstreamComponents: { button: from(null) } });
    write(file, recorded);
    const deps = fetches(changed);
    const result = await update({ applyComponents: true }, deps);
    expect(deps.fetchUpstream).not.toHaveBeenCalled();
    expect(result.exitCode).toBe(0);
    expect(updateDiagnostics(result)).toEqual([
      {
        id: "update.component-without-source",
        severity: "info",
        message: "button came from a local file, so update cannot compare it.",
        file,
      },
    ]);
    expect(readDesignKitConfig(app).upstreamComponents).toEqual({
      button: from(null),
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

  // shadcn imports a component from the draft folder, unless src/components/ui
  // already has it.
  const draftButton = "~/components/ui-draft/button";
  const approvedButton = "~/components/ui/button";
  const dialog = (specifier: string, value = 1) =>
    `import { Button } from "${specifier}";\nconst link = "./profile";\nconst path = "${draftButton}";\nexport const Dialog = [Button, link, path, ${value}];\n`;
  const uiDialog = `${paths.ui}/dialog.tsx`;
  const draftDialog = `${paths.draft}/dialog.tsx`;
  const recordDialog = (source: string) =>
    writeConfig({ upstreamComponents: { dialog: entry(source) } });
  const dialogHash = () =>
    readDesignKitConfig(app).upstreamComponents!.dialog!.hash;

  it("rewrites imports of a promoted component, and no other string", async () => {
    recordDialog(dialog(draftButton));
    write(`${paths.ui}/button.tsx`, "");
    // `promote` changed the import.
    write(
      uiDialog,
      dialog(approvedButton).replace(
        `path = "${approvedButton}"`,
        `path = "${draftButton}"`,
      ),
    );

    const same = await update(
      { applyComponents: true },
      fetches(dialog(draftButton)),
    );
    expect(same.updated).toEqual([]);
    expect(updateDiagnostics(same)).toEqual([]);

    const raw = dialog(draftButton, 2);
    const result = await update({ applyComponents: true }, fetches(raw));
    expect(result.updated).toEqual([uiDialog, "design-kit.json"]);
    expect(read(uiDialog)).toBe(
      `import { Button } from "${approvedButton}";\nconst link = "./profile";\nconst path = "${draftButton}";\nexport const Dialog = [Button, link, path, 2];\n`,
    );
    // The hash covers the text that shadcn wrote, not the file on disk.
    expect(dialogHash()).toBe(sha256(raw));
    expect(
      (await update({ applyComponents: true }, fetches(raw))).updated,
    ).toEqual([]);
    expect(stderr).toEqual([]);
  });

  describe("an alias from imports in package.json", () => {
    // What shadcn 4.24.1 writes for each entry, and what `add` writes.
    it.each<[Record<string, string>, string, string]>([
      [{ "#ui/*": `./${paths.ui}/*.tsx` }, "#ui/button", "#ui/button"],
      [{ "#ui/*": `./${paths.ui}/*` }, "#ui/button.tsx", "../ui/button"],
      [{ "#ui": `./${paths.ui}/index.ts` }, "../ui/button", "../ui/button"],
    ])("applies a change with the imports %j", async (imports, raw, own) => {
      writeJson("package.json", {
        imports,
        scripts: { review: "design-kit review" },
        devDependencies: { vite: "8.4.4" },
      });
      writeJson("components.json", {
        style: "new-york",
        tailwind: { css: paths.theme },
        aliases: { components: "~/components", ui: "#ui" },
      });
      write(`${paths.ui}/button.tsx`, "");
      // An earlier version wrote the alias, also when it finds no file.
      for (const local of new Set([own, "#ui/button", raw])) {
        recordDialog(dialog(raw));
        write(draftDialog, dialog(local));
        const same = await update(
          { applyComponents: true },
          fetches(dialog(raw)),
        );
        expect(same.updated).toEqual([]);
        const result = await update(
          { applyComponents: true },
          fetches(dialog(raw, 2)),
        );
        expect(updateDiagnostics(result)).toEqual([]);
        expect(read(draftDialog)).toBe(dialog(own, 2));
        expect(dialogHash()).toBe(sha256(dialog(raw, 2)));
      }

      // An import that a person wrote stays.
      recordDialog(dialog(raw));
      write(draftDialog, dialog("~/components/ui/button"));
      await update({ applyComponents: true }, fetches(dialog(raw, 2)));
      expect(read(draftDialog)).toBe(dialog("~/components/ui/button"));
    });

    const LEGACY = "src/legacy/button.tsx";
    const setAlias = (
      ui: string,
      imports: Record<string, unknown> | undefined,
      aliases: Record<string, string[]> = {},
    ) => {
      writeJson("package.json", {
        imports,
        scripts: { review: "design-kit review" },
        devDependencies: { vite: "8.4.4" },
      });
      writeJson("tsconfig.json", {
        compilerOptions: { paths: { "~/*": ["./src/*"], ...aliases } },
      });
      writeJson("components.json", {
        style: "new-york",
        tailwind: { css: paths.theme },
        aliases: { components: "~/components", ui },
      });
      write(`${paths.ui}/button.tsx`, "");
      write(LEGACY, "");
    };

    // Each import of a person leads to another button than the one of shadcn.
    const IN_BUILD = {
      "#ui/*": {
        production: "./src/legacy/*.tsx",
        default: `./${paths.ui}/*.tsx`,
      },
    };
    it.each<
      [string, string, Record<string, unknown>, Record<string, string[]>]
    >([
      // Only a build loads the other one.
      ["#ui", "../ui/button", IN_BUILD, {}],
      [
        "#ui",
        "../ui/button",
        { "#ui": `./${paths.ui}/index.ts`, "#ui/button": `./${LEGACY}` },
        {},
      ],
      [
        "#ui",
        "../ui/button",
        { "#ui/*": `./${paths.ui}/*.tsx`, "#ui/button": `./${LEGACY}` },
        {},
      ],
      // TypeScript finds no file here, and the entry still names another one.
      [
        "#ui",
        "../ui/button",
        {
          "#ui": `./${paths.ui}/index.ts`,
          "#ui/button": "./src/legacy/button",
        },
        {},
      ],
      [
        "@ui",
        "../ui/button",
        {},
        { "@ui/*": [`./${paths.ui}/*`], "@ui/button": [`./${LEGACY}`] },
      ],
    ])(
      "keeps an import through %s that leads to another file than %s, with %j and %j",
      async (ui, raw, imports, aliases) => {
        setAlias(ui, imports, aliases);
        recordDialog(dialog(raw));
        const edited = dialog(`${ui}/button`);
        write(draftDialog, edited);
        for (const dryRun of [true, false, false]) {
          const result = await update(
            { applyComponents: true, dryRun },
            fetches(dialog(raw, 2)),
          );
          expect(result.updated).not.toContain(draftDialog);
          expect(result.skipped).toContainEqual({
            path: draftDialog,
            reason: "modified",
          });
          expect(read(draftDialog)).toBe(edited);
        }
        expect(dialogHash()).toBe(sha256(dialog(raw)));

        // The file that Design-Kit wrote gets the change.
        write(draftDialog, dialog(raw));
        await update({ applyComponents: true }, fetches(dialog(raw, 2)));
        expect(read(draftDialog)).toBe(dialog(raw, 2));
        const again = await update(
          { applyComponents: true },
          fetches(dialog(raw, 2)),
        );
        expect(again.updated).toEqual([]);
      },
    );

    // shadcn wrote this text, and a build loads the other button for it.
    it("keeps an import whose file would change only in a build", async () => {
      setAlias("#ui", IN_BUILD);
      recordDialog(dialog("#ui/button"));
      write(draftDialog, dialog("#ui/button"));
      const result = await update(
        { applyComponents: true },
        fetches(dialog("#ui/button", 2)),
      );
      expect(result.skipped).toContainEqual({
        path: draftDialog,
        reason: "modified",
      });
      expect(read(draftDialog)).toBe(dialog("#ui/button"));
    });

    it("writes a relative import when the entry finds no file", async () => {
      setAlias("#ui", { "#ui/*": `./${paths.ui}/*.ts` });
      recordDialog(dialog("#ui/button"));
      write(draftDialog, dialog("../ui/button"));
      const deps = fetches(dialog("#ui/button", 2));
      const plan = await update({ applyComponents: true, dryRun: true }, deps);
      expect(plan.updated).toContain(draftDialog);
      await update({ applyComponents: true }, deps);
      expect(read(draftDialog)).toBe(dialog("../ui/button", 2));
      expect((await update({ applyComponents: true }, deps)).updated).toEqual(
        [],
      );
    });
  });

  it("keeps an import that leads to a draft, although the approved file exists", async () => {
    recordDialog(dialog(draftButton));
    write(`${paths.ui}/button.tsx`, "");
    write(`${paths.draft}/button.tsx`, "");
    write(draftDialog, dialog(draftButton));
    const result = await update(
      { applyComponents: true },
      fetches(dialog(draftButton, 2)),
    );
    expect(read(draftDialog)).toBe(dialog(draftButton));
    expect(result.skipped).toContainEqual({
      path: draftDialog,
      reason: "modified",
    });
  });

  it("writes and recognizes a relative import of the cn helper", async () => {
    const source = (specifier: string, value: number) =>
      `import { cn } from "${specifier}";\nexport const Button = [cn, ${value}];\n`;
    writeJson("package.json", {
      imports: { "#lib/*": "./src/lib/*" },
      scripts: { review: "design-kit review" },
      devDependencies: { vite: "8.4.4" },
    });
    writeJson("components.json", {
      style: "new-york",
      tailwind: { css: paths.theme },
      aliases: {
        ...{ components: "~/components", ui: "~/components/ui" },
        utils: "#lib/helpers",
      },
    });
    write("src/lib/helpers.ts", "export const cn = String;\n");
    // An earlier version wrote the alias, which TypeScript does not find.
    for (const local of ["../../lib/helpers", "#lib/helpers"]) {
      writeConfig({ upstreamComponents: { button: entry(source("cn", 1)) } });
      write(file, source(local, 1));
      await update({ applyComponents: true }, fetches(source("cn", 2)));
      expect(read(file)).toBe(source("../../lib/helpers", 2));
    }
  });

  it("rewrites export and dynamic import paths", async () => {
    const source = (specifier: string, value: number) =>
      `export { Button } from "${specifier}";\nexport const load = () => import("${specifier}");\nexport const a = ${value};\n`;
    recordDialog(source(draftButton, 1));
    write(`${paths.ui}/button.tsx`, "");
    write(uiDialog, source(approvedButton, 1));
    await update({ applyComponents: true }, fetches(source(draftButton, 2)));
    expect(read(uiDialog)).toBe(source(approvedButton, 2));
  });

  it("keeps a string literal that looks like a sibling import", async () => {
    const source = (value: number) =>
      `const link = "./profile";\nexport const Card = [link, ${value}];\n`;
    writeConfig({ upstreamComponents: { button: entry(source(1)) } });
    write(`${paths.ui}/profile.tsx`, "");
    write(file, source(1));
    await update({ applyComponents: true }, fetches(source(2)));
    expect(read(file)).toBe(source(2));
  });

  it("preserves a manual sibling import edit instead of overwriting it", async () => {
    const source = (specifier: string, value: number) =>
      `import { Button } from "${specifier}";\nexport const a = [Button, ${value}];\n`;
    recordDialog(source(approvedButton, 1));
    write(`${paths.ui}/button.tsx`, "");
    write(uiDialog, source("./button", 1));
    const result = await update(
      { applyComponents: true },
      fetches(source(approvedButton, 2)),
    );
    expect(read(uiDialog)).toBe(source("./button", 1));
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        id: "update.component-upstream-changed",
        file: uiDialog,
      }),
    );
  });

  it("refuses to write a draft or missing dependency into an approved component", async () => {
    const base = 'export const Dialog = () => "v1";\n';
    const withDraftDep =
      'import { Card } from "~/components/ui-draft/card";\nexport const Dialog = () => Card;\n';
    recordDialog(base);
    write(uiDialog, base);
    write(`${paths.draft}/card.tsx`, "export const Card = () => null;\n");
    const result = await update(
      { applyComponents: true },
      fetches(withDraftDep),
    );
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(read(uiDialog)).toBe(base);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        id: "update.component-unresolved-dependency",
        file: uiDialog,
      }),
    );
  });

  it("refuses missing hooks and nested draft imports in approved updates", async () => {
    const base = 'export const Dialog = () => "v1";\n';
    for (const upstream of [
      'import { useMobile } from "~/components/ui-draft/use-mobile";\nexport const Dialog = () => useMobile;\n',
      'import { useMobile } from "~/hooks/use-mobile";\nexport const Dialog = () => useMobile;\n',
      'import { Card } from "~/components/ui-draft/sub/card";\nexport const Dialog = () => Card;\n',
    ]) {
      recordDialog(base);
      write(uiDialog, base);
      const result = await update({ applyComponents: true }, fetches(upstream));
      expect(result.ok).toBe(false);
      expect(result.exitCode).toBe(1);
      expect(read(uiDialog)).toBe(base);
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          id: "update.component-unresolved-dependency",
          file: uiDialog,
        }),
      );
    }
  });

  it("preserves nested subpaths when comparing upstream hashes", async () => {
    const flat =
      'import { Card } from "~/components/ui-draft/card";\nexport const Dialog = () => Card;\n';
    const nested =
      'import { Card } from "~/components/ui-draft/sub/card";\nexport const Dialog = () => Card;\n';
    recordDialog(flat);
    write(
      uiDialog,
      'import { Card } from "~/components/ui/card";\nexport const Dialog = () => Card;\n',
    );
    write(`${paths.ui}/card.tsx`, "export const Card = () => null;\n");
    const result = await update({ applyComponents: true }, fetches(nested));
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        id: "update.component-unresolved-dependency",
        file: uiDialog,
      }),
    );
  });

  it("refuses nested draft hook imports even when a flat hook exists", async () => {
    const flat = 'export const Dialog = () => "v1";\n';
    const nestedHook =
      'import { useMobile } from "~/components/ui-draft/sub/use-mobile";\nexport const Dialog = () => useMobile;\n';
    recordDialog(flat);
    write(uiDialog, flat);
    write("src/hooks/use-mobile.ts", "export const useMobile = () => true;\n");
    const result = await update({ applyComponents: true }, fetches(nestedHook));
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(read(uiDialog)).toBe(flat);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        id: "update.component-unresolved-dependency",
        file: uiDialog,
      }),
    );
  });

  it.each([
    [false, false],
    [true, true],
  ])(
    'with "rsc": %s, "use client" counts as a change: %s',
    async (rsc, isChange) => {
      writeJson("components.json", {
        ...(JSON.parse(read("components.json")) as object),
        rsc,
      });
      write(file, `${recorded}// Mine.\n`);
      const directive = `"use client"\n\n${recorded}`;
      const added = await update({ checkComponents: true }, fetches(directive));
      expect(updateDiagnostics(added)).toHaveLength(isChange ? 1 : 0);

      writeConfig({ upstreamComponents: { button: entry(directive) } });
      const removed = await update(
        { checkComponents: true },
        fetches(recorded),
      );
      expect(updateDiagnostics(removed)).toHaveLength(isChange ? 1 : 0);
    },
  );

  it("accepts a component that was added after its dependency was approved", async () => {
    const source = (specifier: string) =>
      `import { Button } from "${specifier}";\nexport { Button };\n`;
    recordDialog(source(approvedButton));
    write(`${paths.ui}/button.tsx`, "");
    write(draftDialog, `${source(approvedButton)}// Mine.\n`);
    const result = await update(
      { applyComponents: true },
      fetches(source(draftButton)),
    );
    expect(result.updated).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(updateDiagnostics(result)).toEqual([]);
  });

  it.each([
    [
      "an edited string that looks like an import",
      (text: string) =>
        text.replace('link = "./profile"', `link = "${approvedButton}"`),
    ],
    [
      "an import that Design-Kit would not write",
      (text: string) =>
        text.replace(`from "${approvedButton}"`, 'from "./button.tsx"'),
    ],
    [
      "an import of another component",
      (text: string) =>
        text.replace(`from "${approvedButton}"`, 'from "~/components/ui/card"'),
    ],
    ["a comment", (text: string) => `${text}// Mine.\n`],
  ])("never overwrites %s", async (_, change) => {
    recordDialog(dialog(draftButton));
    write(`${paths.ui}/button.tsx`, "");
    write(`${paths.ui}/card.tsx`, "");
    const untouched = dialog(draftButton).replace(
      `from "${draftButton}"`,
      `from "${approvedButton}"`,
    );
    const local = change(untouched);
    expect(local).not.toBe(untouched);
    write(uiDialog, local);
    const result = await update(
      { applyComponents: true },
      fetches(dialog(draftButton, 2)),
    );
    expect(read(uiDialog)).toBe(local);
    expect(updateDiagnostics(result)).toEqual([
      expect.objectContaining({
        id: "update.component-upstream-changed",
        file: uiDialog,
      }),
    ]);
    expect(stderr.join("")).toContain("\n@@ ");
    expect(dialogHash()).toBe(sha256(dialog(draftButton)));
  });

  /** Writes into the folder that --cwd and --path name, like shadcn. */
  const writeAsShadcn = (
    args: readonly string[],
    cwd: string,
    text: string,
  ) => {
    const option = (name: string) => args[args.indexOf(name) + 1]!;
    const folder = join(
      args.includes("--cwd") ? option("--cwd") : cwd,
      option("--path"),
    );
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${args[args.indexOf("add") + 1]}.tsx`), text);
  };

  it.each([
    ["a draft", paths.draft],
    ["an approved component", paths.ui],
  ])("runs the shadcn command of add in a copy for %s", async (_, folder) => {
    write(`${folder}/button.tsx`, recorded);
    write(".env", "SECRET=1\n");
    let staged = "";
    run.mockImplementation(async (_command, args) => {
      if (args.includes("shadcn@4.24.1")) {
        staged = args.at(-1)!;
        expect(existsSync(join(staged, "components.json"))).toBe(true);
        expect(existsSync(join(staged, "tsconfig.json"))).toBe(true);
        expect(existsSync(join(staged, paths.theme))).toBe(true);
        expect(existsSync(join(staged, ".env"))).toBe(false);
        writeAsShadcn(args, app, changed);
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const result = await update({ applyComponents: true });
    expect(run.mock.calls[0]).toEqual([
      "npx",
      [
        "--yes",
        "shadcn@4.24.1",
        "add",
        "button",
        "--path",
        paths.draft,
        "--yes",
        "--overwrite",
        "--cwd",
        staged,
      ],
      { cwd: app, timeout: 180_000 },
    ]);
    expect(staged.startsWith(app)).toBe(false);
    expect(existsSync(staged)).toBe(false);
    expect(result.updated).toEqual([`${folder}/button.tsx`, "design-kit.json"]);
    expect(read(`${folder}/button.tsx`)).toBe(changed);
    expect(read("package.json")).not.toContain("peerDependencies");
  });

  it("keeps a theme outside the app inside the copy", async () => {
    const repository = app;
    app = join(repository, "apps", "site");
    const theme = "../../packages/theme/theme.css";
    mkdirSync(join(repository, "packages/theme"), { recursive: true });
    writeJson("package.json", { scripts: { review: "design-kit review" } });
    write(".gitignore", ".design-kit\n");
    write(theme, "@theme {}\n");
    writeJson("components.json", {
      tailwind: { css: theme },
      aliases: { ui: "~/components/ui" },
    });
    // The copy cannot read the extended file, so it gets the paths.
    writeFileSync(
      join(repository, "tsconfig.base.json"),
      '{ "compilerOptions": { "paths": { "~/*": ["./apps/site/src/*"] } } }',
    );
    writeJson("tsconfig.json", { extends: "../../tsconfig.base.json" });
    writeConfig({
      paths: { ...paths, theme },
      upstreamComponents: { button: entry(recorded) },
    });
    write(file, recorded);
    run.mockImplementation(async (_command, args) => {
      if (args.includes("shadcn@4.24.1")) {
        const staged = args.at(-1)!;
        expect(existsSync(join(staged, theme))).toBe(true);
        expect(
          JSON.parse(readFileSync(join(staged, "tsconfig.json"), "utf8")),
        ).toEqual({
          compilerOptions: {
            baseUrl: "../..",
            paths: { "~/*": ["./apps/site/src/*"] },
          },
        });
        writeAsShadcn(args, app, recorded);
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    const result = await update({ checkComponents: true });
    app = repository;
    expect(updateDiagnostics(result)).toEqual([]);
    expect(run.mock.calls[0]![1]).toContain("--path");
  });

  it("records the same hash as add", async () => {
    writeConfig();
    const raw = dialog(approvedButton);
    write(`${paths.draft}/button.tsx`, "export const Button = 1;\n");
    const added = await runAdd(
      {
        cwd: app,
        yes: true,
        json: true,
        dryRun: false,
        components: ["dialog"],
        withStoryDeps: false,
        stories: false,
      },
      {
        log: () => {},
        runCommand: (_command, args, options) => {
          writeAsShadcn(args, options!.cwd!, raw);
          return { status: 0, signal: null, stdout: "", stderr: "" };
        },
      },
    );
    expect(added.ok).toBe(true);
    const { upstreamComponents } = readDesignKitConfig(app);
    expect(dialogHash()).toBe(sha256(raw));
    // `add` points the import at the draft, so the file differs from the hash.
    expect(read(draftDialog)).toContain('from "./button"');

    run.mockImplementation(async (_command, args) => {
      if (args.includes("shadcn@4.24.1")) writeAsShadcn(args, app, raw);
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    expect((await update({ applyComponents: true })).updated).toEqual([]);

    // An update from an older hash records what `add` recorded.
    write(draftDialog, "// Old.\n");
    recordDialog("// Old.\n");
    await update({ applyComponents: true });
    expect(read(draftDialog)).toContain('from "./button"');
    expect(readDesignKitConfig(app).upstreamComponents).toEqual(
      upstreamComponents,
    );
  });

  describe("a project with its own cn helper", () => {
    const raw = (padding: number) =>
      `import { cn } from "cn";\nexport { cn as merge } from "cn";\nexport const Button = () => cn("p-${padding}");\n`;
    const local = (padding: number) =>
      raw(padding).replaceAll('"cn"', '"~/lib/cn"');
    const writeComponents = () =>
      writeJson("components.json", {
        style: "new-york",
        tailwind: { css: paths.theme },
        aliases: {
          components: "~/components",
          ui: "~/components/ui",
          utils: "~/lib/cn",
        },
      });

    beforeEach(() => {
      writeComponents();
      write(
        "src/lib/cn.ts",
        'import { clsx } from "clsx";\nexport const cn = (...inputs: string[]) => clsx(inputs);\n',
      );
      writeConfig({ upstreamComponents: { button: entry(raw(1)) } });
    });

    it("applies an upstream change to a component that add pointed at the helper", async () => {
      write(file, local(1));
      const report = await update({ checkComponents: true }, fetches(raw(2)));
      expect(updateDiagnostics(report)).toEqual([]);
      expect(report.nextSteps).toEqual([
        expect.stringContaining("--apply-components"),
      ]);

      const result = await update({ applyComponents: true }, fetches(raw(2)));
      expect(updateDiagnostics(result)).toEqual([]);
      expect(read(file)).toBe(local(2));
      expect(readDesignKitConfig(app).upstreamComponents).toEqual({
        button: { hash: sha256(raw(2)), shadcnVersion: "4.24.1" },
      });
      expect(stderr).toEqual([]);
    });

    it("records the hash of a component that already has the change", async () => {
      write(file, local(2));
      const result = await update({ applyComponents: true }, fetches(raw(2)));
      expect(result.updated).toEqual(["design-kit.json"]);
      expect(readDesignKitConfig(app).upstreamComponents).toEqual({
        button: { hash: sha256(raw(2)), shadcnVersion: "4.24.1" },
      });
    });

    it("prints a diff for a component with local edits", async () => {
      write(file, `${local(1)}// Mine.\n`);
      const result = await update({ applyComponents: true }, fetches(raw(2)));
      expect(read(file)).toBe(`${local(1)}// Mine.\n`);
      expect(updateDiagnostics(result)).toEqual([
        expect.objectContaining({ id: "update.component-upstream-changed" }),
      ]);
      expect(stderr.join("")).toContain(
        '+export const Button = () => cn("p-2");',
      );
      expect(stderr.join("")).not.toContain('from "cn"');
    });

    it("keeps the cn import when package.json lists cn", async () => {
      writeJson("package.json", {
        dependencies: { cn: "0.5.2" },
        devDependencies: { vite: "8.4.4" },
      });
      write(file, raw(1));
      await update({ applyComponents: true }, fetches(raw(2)));
      expect(read(file)).toBe(raw(2));
    });

    describe("an upstream change that imports a type from cn", () => {
      const typed = (padding: number) =>
        `import type { ClassValue } from "cn";\n${raw(padding)}`;

      it("skips the component and exits 1 when the helper lacks the type", async () => {
        write(file, local(1));
        const result = await update(
          { applyComponents: true },
          fetches(typed(2)),
        );
        expect(read(file)).toBe(local(1));
        expect(result).toMatchObject({ ok: false, exitCode: 1 });
        expect(result.skipped).toContainEqual({
          path: file,
          reason: "unsupported-utils-import",
        });
        expect(updateDiagnostics(result)).toEqual([
          expect.objectContaining({
            id: "update.unsupported-utils-import",
            severity: "error",
            file,
            message: expect.stringContaining(
              'The upstream source of button imports ClassValue from "cn". The project\'s cn helper src/lib/cn.ts does not export it.',
            ),
          }),
        ]);
        expect(readDesignKitConfig(app).upstreamComponents).toEqual({
          button: entry(raw(1)),
        });
      });

      it("warns without --apply-components", async () => {
        write(file, local(1));
        const result = await update(
          { checkComponents: true },
          fetches(typed(2)),
        );
        expect(result.exitCode).toBe(0);
        expect(updateDiagnostics(result)).toEqual([
          expect.objectContaining({
            id: "update.unsupported-utils-import",
            severity: "warning",
          }),
        ]);
      });

      it("applies the change when the helper exports the type", async () => {
        write(
          "src/lib/cn.ts",
          'import { clsx } from "clsx";\nexport type ClassValue = string;\nexport const cn = (...inputs: string[]) => clsx(inputs);\n',
        );
        write(file, local(1));
        const result = await update(
          { applyComponents: true },
          fetches(typed(2)),
        );
        expect(updateDiagnostics(result)).toEqual([]);
        expect(read(file)).toBe(typed(2).replaceAll('"cn"', '"~/lib/cn"'));
      });
    });

    it("keeps the cn import when the helper uses cn/engine", async () => {
      write(
        "src/lib/cn.ts",
        'import { createCn } from "cn/engine";\nimport tables from "./cn-tables";\nexport const cn = createCn(tables);\n',
      );
      write(file, raw(1));
      await update({ applyComponents: true }, fetches(raw(2)));
      expect(read(file)).toBe(raw(2));
    });
  });

  it("exits 3 when shadcn exits 0 without a file", async () => {
    write(file, recorded);
    const result = await update({ checkComponents: true });
    expect(result).toMatchObject({ ok: false, exitCode: 3 });
    expect(updateDiagnostics(result)[0]!.id).toBe(
      "update.component-check-failed",
    );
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
      `design-kit.json was written by Design-Kit 0.0.1, but ${KIT_VERSION} is installed. Run "npx --no -- design-kit update".`,
    );
  }, 20_000);
});
