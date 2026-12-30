/** Decides whether an app has Tailwind CSS, for every part of the kit. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, type ParseError } from "jsonc-parser";
import { projectFolders } from "./paths";
import { importsTailwind } from "./theme-files";

/**
 * Without Tailwind CSS, rules for lint and checks are off. So the answer is yes
 * when a file cannot be read. It is no only when no package.json, of the app or
 * of a folder above it in the repository, lists Tailwind CSS, and no CSS file
 * that the theme loads imports it. `theme` is `paths.theme`, or null before
 * the app has one.
 */
export function hasTailwind(appDir: string, theme: string | null): boolean {
  // Without a file for the app itself, nothing says which packages it has.
  if (!existsSync(join(appDir, "package.json"))) return true;
  if (projectFolders(appDir).some(mayListTailwind)) return true;
  if (theme === null) return false;
  try {
    return importsTailwind([theme], appDir);
  } catch {
    return true;
  }
}

function mayListTailwind(folder: string): boolean {
  const file = join(folder, "package.json");
  if (!existsSync(file)) return false;
  let manifest: unknown;
  const errors: ParseError[] = [];
  try {
    manifest = parse(readFileSync(file, "utf8"), errors);
  } catch {
    return true;
  }
  if (errors.length > 0 || typeof manifest !== "object" || manifest === null)
    return true;
  return Object.entries(manifest).some(
    ([field, packages]) =>
      /^(?:d|devD|peerD|optionalD)ependencies$/.test(field) &&
      typeof packages === "object" &&
      packages !== null &&
      Object.keys(packages).some(
        (name) => name === "tailwindcss" || name.startsWith("@tailwindcss/"),
      ),
  );
}
