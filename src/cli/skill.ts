import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Agent skills in the package. Each one is a folder in skills/. */
export const BUNDLED_SKILLS = ["design-system", "design-prototype"] as const;

export type BundledSkillName = (typeof BUNDLED_SKILLS)[number];

/** Short names that `design-kit skill` also accepts. */
const SKILL_ALIASES: ReadonlyMap<string, BundledSkillName> = new Map([
  ["system", "design-system"],
  ["prototype", "design-prototype"],
]);

export type RunSkillResult =
  | { ok: true; exitCode: 0; content: string }
  | { ok: false; exitCode: 2; message: string };

/**
 * The nearest directory above this module that has a package.json. The walk
 * works from src/cli/ and from dist/, whose depths differ.
 */
function packageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, "package.json"))) {
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error("Cannot find the @devdogsuga/design-kit package root.");
    }
    dir = parent;
  }
  return dir;
}

/** Text of a skill that ships in the installed package. */
export function readBundledSkill(
  name: BundledSkillName = "design-system",
): string {
  return readFileSync(join(packageRoot(), "skills", name, "SKILL.md"), "utf8");
}

/**
 * Runs `design-kit skill [name]`. It prints the bundled skill byte for byte.
 * For an unknown name it prints nothing and returns the error message.
 */
export function runSkill(
  options: { name?: string; stdout?: (text: string) => void } = {},
): RunSkillResult {
  const { name = "design-system" } = options;
  const skill =
    BUNDLED_SKILLS.find((bundled) => bundled === name) ??
    SKILL_ALIASES.get(name);
  if (!skill) {
    return {
      ok: false,
      exitCode: 2,
      message: `unknown skill '${name}'. Use one of these names: ${BUNDLED_SKILLS.join(", ")}.`,
    };
  }
  const content = readBundledSkill(skill);
  const stdout =
    options.stdout ?? ((text: string) => process.stdout.write(text));
  stdout(content);
  return { ok: true, exitCode: 0, content };
}
