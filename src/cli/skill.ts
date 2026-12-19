import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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

/** Text of the design-system skill that ships in the installed package. */
export function readBundledSkill(): string {
  return readFileSync(
    join(packageRoot(), "skills", "design-system", "SKILL.md"),
    "utf8",
  );
}

/** Runs `design-kit skill`. It prints the bundled skill byte for byte. */
export function runSkill(io: { stdout?: (text: string) => void } = {}): {
  ok: true;
  exitCode: 0;
  content: string;
} {
  const content = readBundledSkill();
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(text));
  stdout(content);
  return { ok: true, exitCode: 0, content };
}
