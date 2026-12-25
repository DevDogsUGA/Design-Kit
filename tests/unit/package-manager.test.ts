import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localCommand } from "../../src/cli/doctor";
import { runSkill } from "../../src/cli/skill";
import { readDesignKitConfig } from "../../src/core/config";
import { checkLocalDrift } from "../../src/core/notifier";
import {
  detectPackageManager,
  detectPackageManagerMetadata,
  formatDesignKitCommand,
  formatLocalCommand,
  isYarnClassic,
  localExecPrefix,
  projectFolders,
  readComponentsConfig,
} from "../../src/core/paths";
import {
  KIT_VERSION,
  kitDriftNotice,
  readKitDriftNotice,
} from "../../src/core/version";
import { createStorybookTestProject } from "../../src/vitest/index";
import {
  createGitRoot,
  createRunnerProject,
  RUNNER_CASES,
  writeFiles,
  YARN_BERRY_LOCKFILE,
  YARN_V1_LOCKFILE,
} from "./package-managers";

const cleanups: (() => void)[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function project(files: Record<string, string>): string {
  const root = createGitRoot(files);
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function runnerProject(runnerCase: (typeof RUNNER_CASES)[number]): string {
  const { app, remove } = createRunnerProject(runnerCase);
  cleanups.push(remove);
  return app;
}

const json = (value: unknown) => `${JSON.stringify(value)}\n`;

describe("localExecPrefix", () => {
  it.each([
    ["npm", {}, "npx --no --"],
    ["pnpm", {}, "pnpm exec"],
    ["yarn", {}, "yarn exec"],
    ["yarn", { yarnClassic: false }, "yarn exec"],
    ["yarn", { yarnClassic: true }, "yarn --silent exec --"],
    ["bun", {}, "bunx --no-install"],
  ] as const)("returns the runner for %s %j", (manager, options, prefix) => {
    expect(localExecPrefix(manager, options)).toBe(prefix);
  });

  it("ignores yarnClassic for other package managers", () => {
    expect(localExecPrefix("npm", { yarnClassic: true })).toBe("npx --no --");
  });
});

describe("isYarnClassic", () => {
  it.each<[string, Record<string, string>, string, boolean]>([
    ["no Yarn files", { "package.json": json({}) }, ".", false],
    ["a .yarnrc.yml file", { ".yarnrc.yml": "" }, ".", false],
    [
      "yarn@1.22.22",
      { "package.json": json({ packageManager: "yarn@1.22.22" }) },
      ".",
      true,
    ],
    [
      "yarn@4.18.0",
      { "package.json": json({ packageManager: "yarn@4.18.0" }) },
      ".",
      false,
    ],
    ["a Yarn 1 lockfile", { "yarn.lock": YARN_V1_LOCKFILE }, ".", true],
    ["a Yarn 4 lockfile", { "yarn.lock": YARN_BERRY_LOCKFILE }, ".", false],
    ["an empty yarn.lock", { "yarn.lock": "" }, ".", false],
    [
      "yarn@4.18.0 at the root of a workspace",
      {
        "package.json": json({ packageManager: "yarn@4.18.0" }),
        "web/app/package.json": json({ name: "app" }),
      },
      "web/app",
      false,
    ],
    [
      "yarn@1.22.22 at the root of a workspace",
      {
        "package.json": json({ packageManager: "yarn@1.22.22" }),
        "web/app/package.json": json({ name: "app" }),
      },
      "web/app",
      true,
    ],
    // A packageManager field in any folder wins over every .yarnrc.yml.
    [
      "a .yarnrc.yml in the app and yarn@1 above it",
      {
        "package.json": json({ packageManager: "yarn@1.22.22" }),
        "web/app/.yarnrc.yml": "",
      },
      "web/app",
      true,
    ],
    [
      "yarn@1.22.22 beside a .yarnrc.yml",
      {
        "package.json": json({ packageManager: "yarn@1.22.22" }),
        ".yarnrc.yml": "",
      },
      ".",
      true,
    ],
    [
      "yarn@^1.22.22",
      { "package.json": json({ packageManager: "yarn@^1.22.22" }) },
      ".",
      true,
    ],
    [
      "yarn@~1.22.0",
      { "package.json": json({ packageManager: "yarn@~1.22.0" }) },
      ".",
      true,
    ],
    [
      "yarn@^4.0.0",
      { "package.json": json({ packageManager: "yarn@^4.0.0" }) },
      ".",
      false,
    ],
    [
      "yarn@4.18.0 above a stale Yarn 1 lockfile in the app",
      {
        "package.json": json({
          workspaces: ["web/*"],
          packageManager: "yarn@4.18.0",
        }),
        "web/app/package.json": json({ name: "app" }),
        "web/app/yarn.lock": YARN_V1_LOCKFILE,
      },
      "web/app",
      false,
    ],
    [
      "a .yarnrc.yml above a Yarn 1 lockfile in the app",
      { ".yarnrc.yml": "", "web/app/yarn.lock": YARN_V1_LOCKFILE },
      "web/app",
      false,
    ],
    [
      "a Yarn 1 lockfile and a .yarnrc.yml in the same folder",
      { "yarn.lock": YARN_V1_LOCKFILE, ".yarnrc.yml": "" },
      ".",
      false,
    ],
    [
      "yarn@4 in the app and a Yarn 1 lockfile above it",
      {
        "yarn.lock": YARN_V1_LOCKFILE,
        "web/app/package.json": json({ packageManager: "yarn@4.18.0" }),
      },
      "web/app",
      false,
    ],
  ])("returns the answer for %s", (_label, files, app, expected) => {
    vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", "");
    const root = project(files);
    const dir = join(root, app);
    mkdirSync(dir, { recursive: true });
    expect(isYarnClassic(dir)).toBe(expected);
    writeFileSync(join(dir, "design-kit.json"), json({ kitVersion: "0.0.1" }));
    expect(readKitDriftNotice(dir)).toContain(
      `Run "${formatDesignKitCommand(dir, "update")}".`,
    );
  });

  it("stops at the git root", () => {
    const outer = project({ "yarn.lock": YARN_V1_LOCKFILE });
    const inner = join(outer, "repo");
    mkdirSync(join(inner, ".git"), { recursive: true });
    expect(isYarnClassic(inner)).toBe(false);
    expect(isYarnClassic(outer)).toBe(true);
  });
});

describe.each(RUNNER_CASES)("the runner for $label", (runnerCase) => {
  it("detects the package manager", () => {
    const app = runnerProject(runnerCase);
    expect(
      localExecPrefix(detectPackageManager(app), {
        yarnClassic: isYarnClassic(app),
      }),
    ).toBe(runnerCase.prefix);
  });

  it("formats local commands", () => {
    const app = runnerProject(runnerCase);
    expect(formatLocalCommand(app, "playwright", "install chromium")).toBe(
      `${runnerCase.prefix} playwright install chromium`,
    );
    expect(formatLocalCommand(app, "eslint", ["src/a.ts", "src/b.ts"])).toBe(
      `${runnerCase.prefix} eslint src/a.ts src/b.ts`,
    );
    expect(formatLocalCommand(app, "storybook")).toBe(
      `${runnerCase.prefix} storybook`,
    );
    expect(formatDesignKitCommand(app, "update --json")).toBe(
      `${runnerCase.prefix} design-kit update --json`,
    );
  });

  it("names the same update command in readKitDriftNotice and checkLocalDrift", () => {
    vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", "");
    const app = runnerProject(runnerCase);
    writeFileSync(
      join(app, "design-kit.json"),
      json({ schemaVersion: 1, kitVersion: "0.0.1" }),
    );
    const expected = `design-kit.json was written by Design-Kit 0.0.1, but ${KIT_VERSION} is installed. Run "${runnerCase.prefix} design-kit update".`;
    expect(formatDesignKitCommand(app, "update")).toBe(
      `${runnerCase.prefix} design-kit update`,
    );
    expect(readKitDriftNotice(app)).toBe(expected);
    expect(checkLocalDrift(app, { env: {} }).notice).toBe(expected);
  });

  it("names the init command for missing config files", () => {
    const app = runnerProject(runnerCase);
    expect(() => readDesignKitConfig(app)).toThrow(
      `Run "${runnerCase.prefix} design-kit init".`,
    );
    const components = readComponentsConfig(app);
    expect(components.ok).toBe(false);
    expect(!components.ok && components.message).toContain(
      `Run "${runnerCase.prefix} design-kit init" or "npx shadcn init".`,
    );
  });

  it("names the init command when createStorybookTestProject misses a package", () => {
    const app = runnerProject(runnerCase);
    expect(() => createStorybookTestProject({ rootDir: app })).toThrow(
      `Run "${runnerCase.prefix} design-kit init".`,
    );
  });
});

describe("formatLocalCommand", () => {
  it("uses the package manager that the caller passes", () => {
    const app = project({
      "package.json": json({ packageManager: "pnpm@12.21.0" }),
    });
    expect(formatDesignKitCommand(app, "init", "npm")).toBe(
      "npx --no -- design-kit init",
    );
    expect(formatDesignKitCommand(app, "init", "bun")).toBe(
      "bunx --no-install design-kit init",
    );
    expect(formatDesignKitCommand(app, "init", "yarn")).toBe(
      "yarn exec design-kit init",
    );
  });

  it("checks the Yarn version when the caller passes yarn", () => {
    const app = project({ "yarn.lock": YARN_V1_LOCKFILE });
    expect(formatDesignKitCommand(app, "init", "yarn")).toBe(
      "yarn --silent exec -- design-kit init",
    );
  });
});

describe("kitDriftNotice", () => {
  it("names the npm command by default", () => {
    expect(kitDriftNotice("0.0.1", "0.0.2")).toBe(
      'design-kit.json was written by Design-Kit 0.0.1, but 0.0.2 is installed. Run "npx --no -- design-kit update".',
    );
  });

  it("names the command that the caller passes", () => {
    expect(
      kitDriftNotice("0.0.1", "0.0.2", "yarn exec design-kit update"),
    ).toBe(
      'design-kit.json was written by Design-Kit 0.0.1, but 0.0.2 is installed. Run "yarn exec design-kit update".',
    );
  });

  it("returns null without drift, whatever the command", () => {
    expect(
      kitDriftNotice("0.0.2", "0.0.2", "yarn exec design-kit update"),
    ).toBe(null);
  });
});

describe("readKitDriftNotice", () => {
  it("names the runner of a Yarn 4 workspace for an app in web/app", () => {
    vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", "");
    const root = project({
      "package.json": json({
        private: true,
        workspaces: ["web/*"],
        packageManager: "yarn@4.18.0",
      }),
      ".yarnrc.yml": "nodeLinker: node-modules\n",
      "web/app/package.json": json({ name: "app" }),
      "web/app/design-kit.json": json({ kitVersion: "0.0.1" }),
    });
    expect(readKitDriftNotice(join(root, "web/app"))).toContain(
      'Run "yarn exec design-kit update".',
    );
  });

  it("returns null for a design-kit.json with a syntax error", () => {
    vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", "");
    const root = project({ "design-kit.json": '{ "kitVersion": "0.0.1" ' });
    expect(readKitDriftNotice(root)).toBeNull();
  });

  it("reads a package.json with a syntax error the way paths.ts does", () => {
    vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", "");
    const root = project({
      "package.json": '{ "packageManager": "pnpm@12.21.0", }',
      "design-kit.json": json({ kitVersion: "0.0.1" }),
    });
    expect(detectPackageManager(root)).toBe("pnpm");
    expect(readKitDriftNotice(root)).toContain('Run "pnpm exec design-kit');
  });
});

/** A folder in the temporary folder with no `.git` entry, as in an archive. */
function archive(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-archive-")));
  writeFiles(root, files);
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** Checks the command in paths.ts, the drift notice, and the skill. */
function expectRunner(app: string, prefix: string): void {
  vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", "");
  writeFileSync(join(app, "design-kit.json"), json({ kitVersion: "0.0.1" }));
  expect(formatDesignKitCommand(app, "update")).toBe(
    `${prefix} design-kit update`,
  );
  expect(readKitDriftNotice(app)).toContain(
    `Run "${prefix} design-kit update".`,
  );
  const skill = runSkill({ cwd: app, stdout: () => {} });
  expect(skill.ok && skill.content).toContain(`\`${prefix} design-kit `);
}

describe("a project without .git", () => {
  it.each<[string, Record<string, string>, string, string]>([
    [
      "a pnpm-workspace.yaml",
      {
        "pnpm-workspace.yaml": "packages:\n  - web/*\n",
        "pnpm-lock.yaml": "",
        "web/app/package.json": json({ name: "app" }),
      },
      "pnpm",
      "pnpm exec",
    ],
    [
      "a workspaces array",
      {
        "package.json": json({ private: true, workspaces: ["web/*"] }),
        "yarn.lock": YARN_V1_LOCKFILE,
        "web/app/package.json": json({ name: "app" }),
      },
      "yarn",
      "yarn --silent exec --",
    ],
    [
      "workspaces.packages",
      {
        "package.json": json({
          private: true,
          workspaces: { packages: ["web/*"] },
          packageManager: "yarn@4.18.0",
        }),
        "web/app/package.json": json({ name: "app" }),
      },
      "yarn",
      "yarn exec",
    ],
  ])("finds the workspace root with %s", (_label, files, manager, prefix) => {
    const app = join(archive(files), "web/app");
    expect(detectPackageManager(app)).toBe(manager);
    expectRunner(app, prefix);
  });

  it("ignores files above a folder that is not in a workspace", () => {
    const root = archive({
      "pnpm-lock.yaml": "",
      "yarn.lock": YARN_V1_LOCKFILE,
      "package.json": json({ packageManager: "yarn@1.22.22" }),
      "app/package.json": json({ name: "app" }),
    });
    const app = join(root, "app");
    expect(projectFolders(app)).toEqual([app]);
    expect(detectPackageManager(app)).toBe("npm");
    expectRunner(app, "npx --no --");
  });
});

describe("localCommand without node_modules", () => {
  it.each([
    ["yarn@1.22.22", ["yarn", "--silent", "exec", "--"]],
    ["yarn@4.18.0", ["yarn", "exec"]],
  ])("runs the binary through %s", (packageManager, runner) => {
    const app = project({ "package.json": json({ packageManager }) });
    expect(
      localCommand(app, "storybook", ["automigrate", "skills", "--yes"]),
    ).toEqual({
      command: runner[0],
      args: [...runner.slice(1), "storybook", "automigrate", "skills", "--yes"],
    });
  });
});

describe("a symlink to the app", () => {
  it("finds the package manager of the workspace that holds the app", () => {
    const root = project({
      "package.json": json({
        private: true,
        workspaces: ["web/*"],
        packageManager: "yarn@4.18.0",
      }),
      ".yarnrc.yml": "nodeLinker: node-modules\n",
      "web/app/package.json": json({ name: "app" }),
    });
    const outside = archive({});
    const link = join(outside, "app");
    // A junction needs no extra rights on Windows. Other systems ignore the type.
    symlinkSync(join(root, "web/app"), link, "junction");
    expect(projectFolders(link)[0]).toBe(join(root, "web/app"));
    expect(detectPackageManager(link)).toBe("yarn");
    expectRunner(link, "yarn exec");
  });
});

// chmod does not stop root, and Windows ignores it.
const canDenyReads = process.platform !== "win32" && process.getuid?.() !== 0;

describe.skipIf(!canDenyReads)("a file that cannot be read", () => {
  function deny(file: string): void {
    chmodSync(file, 0o000);
    cleanups.unshift(() => chmodSync(file, 0o644));
  }

  it("treats an unreadable yarn.lock as Yarn 2 or later", () => {
    const app = project({
      "package.json": json({ name: "app" }),
      "yarn.lock": YARN_V1_LOCKFILE,
    });
    deny(join(app, "yarn.lock"));
    expect(detectPackageManager(app)).toBe("yarn");
    expect(isYarnClassic(app)).toBe(false);
    expectRunner(app, "yarn exec");
  });

  it("reads the app when the package.json above it cannot be read", () => {
    const root = project({
      "package.json": json({ packageManager: "yarn@1.22.22" }),
      "web/app/package.json": json({ packageManager: "pnpm@12.21.0" }),
    });
    deny(join(root, "package.json"));
    const app = join(root, "web/app");
    expect(detectPackageManager(app)).toBe("pnpm");
    expectRunner(app, "pnpm exec");
  });

  it("skips an unreadable package.json when it looks for a workspace", () => {
    const root = archive({
      "package.json": json({ workspaces: ["app"] }),
      "pnpm-lock.yaml": "",
      "app/package.json": json({ name: "app" }),
    });
    deny(join(root, "package.json"));
    const app = join(root, "app");
    expect(detectPackageManager(app)).toBe("npm");
    expectRunner(app, "npx --no --");
  });
});

describe("packageManager in design-kit.json", () => {
  const config = (packageManager: string) =>
    json({ kitVersion: "0.0.1", packageManager });

  it("names the runner of a project without a lockfile", () => {
    const app = project({
      "package.json": json({ name: "app" }),
      "design-kit.json": config("yarn"),
    });
    expect(detectPackageManager(app)).toBe("yarn");
    expect(detectPackageManagerMetadata(app)).toBeNull();
    expect(readKitDriftNotice(app)).toContain('Run "yarn exec design-kit');
  });

  it.each([
    ["a lockfile", { "package-lock.json": "{}\n" }, "npm", "npx --no --"],
    [
      "a packageManager field",
      { "package.json": json({ packageManager: "pnpm@12.21.0" }) },
      "pnpm",
      "pnpm exec",
    ],
  ])("loses to %s", (_label, files, manager, prefix) => {
    const app = project({ ...files, "design-kit.json": config("bun") });
    expect(detectPackageManager(app)).toBe(manager);
    expect(detectPackageManagerMetadata(app)).toBe(manager);
    expect(readKitDriftNotice(app)).toContain(
      `Run "${prefix} design-kit update".`,
    );
  });

  it("ignores a name that Design-Kit does not know", () => {
    const app = project({ "design-kit.json": config("pip") });
    expect(detectPackageManager(app)).toBe("npm");
  });
});
