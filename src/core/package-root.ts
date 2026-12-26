import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Folder that holds this package's package.json. It searches upwards, so it
 * works from src/ and from dist/, whose depths differ.
 */
export function packageRoot(): string {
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
