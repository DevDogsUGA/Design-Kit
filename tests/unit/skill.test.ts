import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/index";
import { KIT_VERSION } from "../../src/core/version";
import { TOOLS } from "../../src/review/agent-tools";
import { parseDesignFile } from "../../src/review/design-file";
import {
  BUNDLED_SKILLS,
  readBundledSkill,
  runSkill,
} from "../../src/cli/skill";
import {
  createRunnerProject,
  RUNNER_CASES,
  withRunner,
} from "./package-managers";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");

const skillDir = "skills/design-system";
const prototypeDir = "skills/design-prototype";
const listFiles = (dir: string) =>
  readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
const skillFiles = listFiles(skillDir);
const prototypeFiles = listFiles(prototypeDir);
const skill = read(`${skillDir}/SKILL.md`);
const prototype = read(`${prototypeDir}/SKILL.md`);
const shim = read("templates/skill-shim.md");

/**
 * The text between the two `---` lines. The package has no YAML parser, so the
 * tests compare lines.
 */
function frontmatter(text: string): string[] {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  expect(match, "frontmatter").not.toBeNull();
  return match![1]!.split("\n");
}

/** The text under a `##` heading of a skill, up to the next one. */
function section(heading: string, text = skill): string {
  const found = text
    .split(/^## /m)
    .find((part) => part.startsWith(`${heading}\n`));
  expect(found, heading).toBeDefined();
  return found!;
}

/** The names in backticks that look like a tool, such as `list_work`. */
const toolsIn = (text: string) =>
  [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map(([, name]) => name!);

const lineCount = (text: string) => text.replace(/\n$/, "").split("\n").length;

describe("skills/design-system", () => {
  it("has the name, description and path globs", () => {
    const lines = frontmatter(skill);
    expect(lines[0]).toBe("name: design-system");
    // A ": " or " #" in an unquoted YAML value would change its meaning.
    expect(lines[1]).toMatch(/^description: \S/);
    expect(lines[1]!.slice("description: ".length)).not.toMatch(/: | #|---/);
    expect(lines.slice(2)).toEqual([
      "paths:",
      '  - "**/design-kit.json"',
      '  - "**/components/ui-draft/**"',
      '  - "**/components/ui/**"',
      '  - "**/src/ui/**"',
      '  - "**/*.stories.{ts,tsx,js,jsx}"',
      '  - "**/src/design/**"',
    ]);
  });

  it("turns off implicit invocation in Codex", () => {
    expect(read(`${skillDir}/agents/openai.yaml`)).toBe(
      "policy:\n  allow_implicit_invocation: false\n",
    );
  });

  it("stays under 120 lines", () => {
    const total = skillFiles.reduce(
      (sum, file) => sum + lineCount(readFileSync(file, "utf8")),
      0,
    );
    expect(total).toBeLessThan(120);
  });

  it("forbids agents from weakening lint", () => {
    const rules = section("Lint rules");
    expect(rules).toContain(
      "Do not edit `arbitraryValuesAllow`, `restyleAllow`, or `restyleContracts`.",
    );
    expect(rules).toContain(
      "Do not add an `eslint-disable` comment, turn a rule off, or lower its severity.",
    );
    expect(rules).toContain("ask the user");
  });

  it("forbids agents from hiding legacy styles from lint", () => {
    const rules = section("Lint rules");
    expect(rules).toContain(
      "Do not import a legacy page or component stylesheet into the theme CSS file to clear `shadcn/no-unknown-classes`.",
    );
    expect(rules).toContain(
      "Do not move legacy styles into CSS Modules (`*.module.css`).",
    );
  });

  it("explains how to adopt an existing component in place", () => {
    const steps = section("Adopt an existing component");
    const order = [
      "`storyCoverage.exclude`",
      "`proposed`",
      "`npx --no -- design-kit add <name> --json`",
      "real states",
      "After the user approves it in another way",
      "`npx --no -- design-kit promote <name> --json`",
      "`agreed`",
    ].map((text) => steps.indexOf(text));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("explains the review in the studio", () => {
    const steps = section("Review in the studio");
    const order = [
      "one story for each variation",
      "`design-review.json`",
      "Ask the user to start `npx --no -- design-kit review`",
      "`npx --no -- design-kit mcp`",
      "`list_work`",
      "`get_item`",
      "`mark_addressed` with the `comment` id, the `version` from `get_item`",
      "`mark_change_addressed` with the `change` id",
      "Only the user approves",
      "Do not create, edit, or delete a file in `design-approvals/`",
    ].map((text) => steps.indexOf(text));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("does not promote again after an approval in the studio", () => {
    expect(section("Promote")).toContain("Do not promote it again.");
  });

  it("runs only the installed CLI", () => {
    for (const text of [skill, shim]) {
      expect(text).not.toMatch(/npx\s+(?!--no -- design-kit)[^`\n]*design-kit/);
      for (const [command] of text.matchAll(/`[^`\n]*design-kit [^`\n]*`/g)) {
        expect(command).toMatch(/^`npx --no -- design-kit /);
      }
    }
    expect(skill).toContain("npx --no -- design-kit update");
  });

  it("has no home paths, CODEOWNERS claims or non-ASCII punctuation", () => {
    for (const text of [
      shim,
      ...skillFiles.map((file) => readFileSync(file, "utf8")),
    ]) {
      expect(text).not.toMatch(/\/home\/|\/Users\/|~\/|[A-Z]:\\|CODEOWNERS/);
      // eslint-disable-next-line no-control-regex
      expect(text).not.toMatch(/[^\x00-\x7F]/);
    }
  });
});

describe("skills/design-prototype", () => {
  it("has only a name and a one-line description", () => {
    const lines = frontmatter(prototype);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("name: design-prototype");
    expect(lines[1]).toMatch(/^description: \S/);
    expect(lines[1]!.slice("description: ".length)).not.toMatch(/: | #|---/);
  });

  it("turns off implicit invocation in Codex", () => {
    expect(read(`${prototypeDir}/agents/openai.yaml`)).toBe(
      "policy:\n  allow_implicit_invocation: false\n",
    );
  });

  it("stays under 120 lines", () => {
    const total = prototypeFiles.reduce(
      (sum, file) => sum + lineCount(readFileSync(file, "utf8")),
      0,
    );
    expect(total).toBeLessThan(120);
  });

  it("has no home paths, CODEOWNERS claims or non-ASCII punctuation", () => {
    for (const file of prototypeFiles) {
      const text = readFileSync(file, "utf8");
      expect(text).not.toMatch(/\/home\/|\/Users\/|~\/|[A-Z]:\\|CODEOWNERS/);
      // eslint-disable-next-line no-control-regex
      expect(text).not.toMatch(/[^\x00-\x7F]/);
    }
  });

  it("runs only the installed CLI", () => {
    const commands = [...prototype.matchAll(/`[^`\n]*design-kit [^`\n]*`/g)];
    expect(commands.length).toBeGreaterThan(0);
    for (const [command] of commands) {
      expect(command).toMatch(/^`npx --no -- design-kit /);
    }
    expect(prototype).not.toMatch(/npx\s+(?!--no -- design-kit )/);
  });

  it("names the complementary skills and rejects the shadcn flow", () => {
    const scope = section("Scope", prototype);
    for (const name of [
      "`impeccable`",
      "`frontend-design`",
      "`web-design-guidelines`",
      "`agent-browser`",
      "`@playwright/cli`",
    ]) {
      expect(scope).toContain(name);
    }
    expect(scope).toContain("Do not follow the `design-system.md` flow");
    expect(scope).toContain("`shadcn add --all`");
  });

  it("builds isolated variants as stories", () => {
    const steps = section("1. Diverge", prototype);
    expect(steps).toContain("Build 2 to 5 variants");
    expect(steps).toContain("`src/prototypes/<slug>/`");
    expect(steps).toContain("one data fixture that every variant uses");
    expect(steps).toContain("one story file for each variant");
    expect(steps).toContain("Do not use `PrototypeCanvas`");
    expect(steps).toContain(
      "Do not edit the files at `paths.theme` or `paths.ui`",
    );
    for (const axis of ["Tokens", "Layout", "Density", "Interaction"]) {
      expect(steps).toMatch(new RegExp(`^\\| ${axis} +\\|`, "m"));
    }
  });

  it("has a design-review.json that the studio accepts", () => {
    const [, json] = /```json\n([^]*?)```/.exec(prototype)!;
    expect(parseDesignFile(json!)).toMatchObject({ ok: true });
  });

  it("collects the comments as one batch in the studio", () => {
    const steps = section("2. Review in the studio", prototype);
    const order = [
      "Ask the user to start `npx --no -- design-kit review`",
      "keep, change, or drop",
      "press Send feedback once",
      "`list_work`",
      "`get_item`",
      "Read every comment and every requested change before you edit",
      "`mark_addressed` with the `comment` id, the `version` from `get_item`",
      "Only the user resolves, decides, and approves",
    ].map((text) => steps.indexOf(text));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(prototype).not.toMatch(/agentation|canvas in the browser/i);
  });

  it("plans three layers on one token layer before any code", () => {
    const steps = section("3. Plan the synthesis", prototype);
    expect(steps).toContain("approval before you write code");
    const layers = [
      "**System tokens.** Lock one winning token layer first.",
      "**Layout and information architecture.**",
      "**Component mechanics.**",
    ].map((text) => steps.indexOf(text));
    expect(layers).not.toContain(-1);
    expect(layers).toEqual([...layers].sort((a, b) => a - b));
    expect(steps).toContain(
      "Do not copy raw colors, font sizes, or radii from another variant.",
    );
  });

  it("checks contrast and custom token names on the candidate", () => {
    const steps = section("4. Synthesize and refine", prototype);
    expect(steps).toContain("WCAG contrast ratio");
    expect(steps).toContain("`--text-*` and `--spacing-*`");
  });

  it("deletes the prototypes and hands off to design-system", () => {
    const steps = section("5. Hand off to Design-Kit", prototype);
    const order = [
      "`paths.theme`",
      "`src/design/contrast.ts`",
      "`Foundations*.mdx`",
      "`npx --no -- design-kit add <name> --json`",
      "Delete `src/prototypes/<slug>/`",
      "Switch to the `design-system` skill",
      "`npx --no -- design-kit promote <name> --json`",
    ].map((text) => steps.indexOf(text));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(steps).toContain("`disallowedPairs`");
    expect(steps).toContain("Do not run `shadcn add`.");
    expect(steps).toContain("Never write the `agreed` tag yourself.");
  });
});

describe("the tools in the skills", () => {
  it.each([
    ["design-system", skill],
    ["design-prototype", prototype],
  ])("exist, with their arguments, in %s", (_name, text) => {
    const names = toolsIn(text);
    expect(names).toContain("mark_addressed");
    expect(Object.keys(TOOLS)).toEqual(expect.arrayContaining(names));
    const { shape } = TOOLS.mark_addressed.input;
    expect(Object.keys(shape)).toEqual(
      expect.arrayContaining(["comment", "version", "summary"]),
    );
    expect(TOOLS.mark_change_addressed.input.shape).toHaveProperty("change");
    expect(TOOLS.get_item.input.shape).toHaveProperty("item");
    expect(TOOLS.wait_for_event.input.shape).toHaveProperty("cursor");
  });
});

describe("templates/skill-shim.md", () => {
  it("has the same frontmatter as the skill", () => {
    expect(frontmatter(shim)).toEqual(frontmatter(skill));
  });

  it("is 8 to 14 lines and points at the skill command", () => {
    expect(lineCount(shim)).toBeGreaterThanOrEqual(8);
    expect(lineCount(shim)).toBeLessThanOrEqual(14);
    expect(
      shim.endsWith(
        "\n---\n\nRun `npx --no -- design-kit skill` and follow its instructions.\n",
      ),
    ).toBe(true);
  });
});

describe("templates/prototype-skill-shim.md", () => {
  const prototypeShim = read("templates/prototype-skill-shim.md");

  it("has the same frontmatter as the skill", () => {
    expect(frontmatter(prototypeShim)).toEqual(frontmatter(prototype));
  });

  it("points at a command that prints the skill", () => {
    expect(
      prototypeShim.endsWith(
        "\n---\n\nRun `npx --no -- design-kit skill prototype` and follow its instructions.\n",
      ),
    ).toBe(true);
    const [, name] = /design-kit skill (\S+)`/.exec(prototypeShim)!;
    expect(runSkill({ name, stdout: () => {} })).toEqual({
      ok: true,
      exitCode: 0,
      content: prototype,
    });
  });

  it("has no home paths or non-ASCII punctuation", () => {
    expect(prototypeShim).not.toMatch(/\/home\/|\/Users\/|~\/|[A-Z]:\\/);
    // eslint-disable-next-line no-control-regex
    expect(prototypeShim).not.toMatch(/[^\x00-\x7F]/);
  });
});

describe("runSkill", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns and prints the whole bundled skill", () => {
    const printed: string[] = [];
    const result = runSkill({ stdout: (text) => printed.push(text) });
    expect(readBundledSkill()).toBe(skill);
    expect(result).toEqual({ ok: true, exitCode: 0, content: skill });
    expect(printed).toEqual([skill]);
  });

  it("writes to process.stdout by default", () => {
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    runSkill();
    expect(write.mock.calls).toEqual([[skill]]);
  });

  it("lists every folder in skills/", () => {
    expect(readdirSync(join(root, "skills")).sort()).toEqual(
      [...BUNDLED_SKILLS].sort(),
    );
  });

  it.each([
    [undefined, skill],
    ["design-system", skill],
    ["system", skill],
    ["design-prototype", prototype],
    ["prototype", prototype],
  ])("prints the skill for the name %s", (name, content) => {
    const printed: string[] = [];
    const result = runSkill({ name, stdout: (text) => printed.push(text) });
    expect(result).toEqual({ ok: true, exitCode: 0, content });
    expect(printed).toEqual([content]);
  });

  it("reads each bundled skill by its full name", () => {
    expect(readBundledSkill("design-system")).toBe(skill);
    expect(readBundledSkill("design-prototype")).toBe(prototype);
  });

  it.each(["nope", "", "constructor", "../design-system"])(
    "returns 2 and prints nothing for the unknown name %j",
    (name) => {
      const stdout = vi.fn();
      expect(runSkill({ name, stdout })).toEqual({
        ok: false,
        exitCode: 2,
        message: `unknown skill '${name}'. Use one of these names: design-system, design-prototype.`,
      });
      expect(stdout).not.toHaveBeenCalled();
    },
  );

  it("prints the bundled skill byte-for-byte from the built CLI in an npm project", async () => {
    const { execFileSync } = await import("node:child_process");
    // The folder has no package.json and no lockfile, so the runner is npm.
    const cwd = mkdtempSync(join(tmpdir(), "design-kit-skill-"));
    try {
      const output = execFileSync(
        process.execPath,
        [join(root, "dist/cli.js"), "skill"],
        { cwd, encoding: "utf8" },
      );
      expect(output).toBe(skill);
      const prototypeOutput = execFileSync(
        process.execPath,
        [join(root, "dist/cli.js"), "skill", "prototype"],
        { cwd, encoding: "utf8" },
      );
      expect(prototypeOutput).toBe(read("skills/design-prototype/SKILL.md"));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("prints the pnpm commands from the built CLI in this repository", async () => {
    const { execFileSync } = await import("node:child_process");
    const output = execFileSync(
      process.execPath,
      [join(root, "dist/cli.js"), "skill", "--cwd", root],
      { cwd: tmpdir(), encoding: "utf8" },
    );
    expect(output).toBe(withRunner(skill, "pnpm exec"));
  });

  it("keeps readBundledSkill raw when it renders the commands", () => {
    const rendered = runSkill({ packageManager: "pnpm", stdout: () => {} });
    expect(rendered).toMatchObject({ ok: true });
    expect(rendered.ok && rendered.content).toBe(
      withRunner(skill, "pnpm exec"),
    );
    expect(readBundledSkill()).toBe(skill);
  });

  it.each([
    ["npm", "npx --no --"],
    ["pnpm", "pnpm exec"],
    ["yarn", "yarn exec"],
    ["bun", "bunx --no-install"],
  ] as const)(
    "renders the commands for packageManager %s",
    (packageManager, prefix) => {
      for (const name of ["design-system", "design-prototype"]) {
        const result = runSkill({ name, packageManager, stdout: () => {} });
        const raw = readBundledSkill(name as "design-system");
        expect(result).toEqual({
          ok: true,
          exitCode: 0,
          content: withRunner(raw, prefix),
        });
        if (packageManager !== "npm") {
          expect(result.ok && result.content).not.toContain("npx --no");
        }
      }
    },
  );
});

describe("design-kit skill [name]", () => {
  async function run(...argv: string[]) {
    let stdout = "";
    let stderr = "";
    vi.spyOn(process.stdout, "write").mockImplementation((text) => {
      stdout += String(text);
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((text) => {
      stderr += String(text);
      return true;
    });
    const exitCode = await runCli(argv);
    return { exitCode, stdout, stderr };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
  });

  it.each([
    [["skill"], skill],
    [["skill", "system"], skill],
    [["skill", "design-system"], skill],
    [["skill", "prototype"], prototype],
    [["skill", "design-prototype"], prototype],
  ])("prints the skill for %j", async (argv, content) => {
    // The tests run in this repository, which uses pnpm.
    expect(await run(...argv)).toEqual({
      exitCode: 0,
      stdout: withRunner(content, "pnpm exec"),
      stderr: "",
    });
  });

  describe.each(RUNNER_CASES)("with --cwd in $label", (runnerCase) => {
    let project: ReturnType<typeof createRunnerProject>;

    beforeEach(() => {
      project = createRunnerProject(runnerCase);
    });

    afterEach(() => {
      project.remove();
    });

    it.each([
      [[], skill],
      [["prototype"], prototype],
    ])("prints %j with the runner of the project", async (args, content) => {
      const { exitCode, stdout, stderr } = await run(
        "skill",
        ...args,
        "--cwd",
        project.app,
      );
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
      expect(stdout).toBe(withRunner(content, runnerCase.prefix));
      const commands = [...stdout.matchAll(/`[^`\n]*design-kit [^`\n]*`/g)];
      expect(commands.length).toBeGreaterThan(0);
      for (const [command] of commands) {
        expect(command.startsWith(`\`${runnerCase.prefix} design-kit `)).toBe(
          true,
        );
      }
      if (runnerCase.prefix !== "npx --no --") {
        expect(stdout).not.toContain("npx --no");
      }
    });

    it("prints the drift notice with the runner of the project", async () => {
      vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", "");
      writeFileSync(
        join(project.app, "design-kit.json"),
        JSON.stringify({ kitVersion: "0.0.1" }),
      );
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const { exitCode } = await run("skill", "--cwd", project.app);
      expect(exitCode).toBe(0);
      expect(error.mock.calls).toEqual([
        [
          `design-kit.json was written by Design-Kit 0.0.1, but ${KIT_VERSION} is installed. Run "${runnerCase.prefix} design-kit update".`,
        ],
      ]);
    });
  });

  it("exits 2 for an unknown name and lists the skills on stderr", async () => {
    expect(await run("skill", "nope")).toEqual({
      exitCode: 2,
      stdout: "",
      stderr:
        "error: unknown skill 'nope'. Use one of these names: design-system, design-prototype.\n",
    });
  });

  it("rejects --json with a JSON error, also for an unknown name", async () => {
    const { exitCode, stdout } = await run("skill", "nope", "--json");
    expect(exitCode).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({
      command: "skill",
      ok: false,
      exitCode: 2,
      diagnostics: [
        {
          id: "cli.invalid-arguments",
          severity: "error",
          message: "unknown option '--json'",
        },
      ],
    });
  });
});
