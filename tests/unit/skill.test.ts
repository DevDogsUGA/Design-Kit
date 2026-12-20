import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readBundledSkill, runSkill } from "../../src/cli/skill";

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");

const skillDir = "skills/design-system";
const skillFiles = readdirSync(join(root, skillDir), {
  recursive: true,
  withFileTypes: true,
})
  .filter((entry) => entry.isFile())
  .map((entry) => join(entry.parentPath, entry.name));
const skill = read(`${skillDir}/SKILL.md`);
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

/** The text under a `##` heading of the skill, up to the next one. */
function section(heading: string): string {
  const found = skill
    .split(/^## /m)
    .find((text) => text.startsWith(`${heading}\n`));
  expect(found, heading).toBeDefined();
  return found!;
}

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
      '  - "**/*.stories.{ts,tsx}"',
      '  - "**/src/design/**"',
    ]);
  });

  it("turns off implicit invocation in Codex", () => {
    expect(read(`${skillDir}/agents/openai.yaml`)).toBe(
      "policy:\n  allow_implicit_invocation: false\n",
    );
  });

  it("stays within 180 lines", () => {
    const total = skillFiles.reduce(
      (sum, file) => sum + lineCount(readFileSync(file, "utf8")),
      0,
    );
    expect(total).toBeLessThanOrEqual(180);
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
      "`npx --no design-kit add <name> --json`",
      "real states",
      "After the user approves it",
      "`npx --no design-kit promote <name> --json`",
      "`agreed`",
    ].map((text) => steps.indexOf(text));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("runs only the installed CLI", () => {
    for (const text of [skill, shim]) {
      expect(text).not.toMatch(/npx\s+(?!--no design-kit)[^`\n]*design-kit/);
      for (const [command] of text.matchAll(/`[^`\n]*design-kit [^`\n]*`/g)) {
        expect(command).toMatch(/^`npx --no design-kit /);
      }
    }
    expect(skill).toContain("npx --no design-kit update");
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

describe("templates/skill-shim.md", () => {
  it("has the same frontmatter as the skill", () => {
    expect(frontmatter(shim)).toEqual(frontmatter(skill));
  });

  it("is 8 to 14 lines and points at the skill command", () => {
    expect(lineCount(shim)).toBeGreaterThanOrEqual(8);
    expect(lineCount(shim)).toBeLessThanOrEqual(14);
    expect(
      shim.endsWith(
        "\n---\n\nRun `npx --no design-kit skill` and follow its instructions.\n",
      ),
    ).toBe(true);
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

  it("prints the bundled skill byte-for-byte from the built CLI", async () => {
    const { execFileSync } = await import("node:child_process");
    const output = execFileSync(
      process.execPath,
      [join(root, "dist/cli.js"), "skill"],
      { encoding: "utf8" },
    );
    expect(output).toBe(skill);
  });
});
