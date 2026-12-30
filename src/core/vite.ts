import { createRequire } from "node:module";
import { join } from "node:path";

/**
 * The file of the Vite that the app uses. An app with Vite+ can list only
 * `vite-plus`, which has a Vite of its own under the same name. Throws without
 * an installed Vite.
 */
export function resolveVite(appDir: string): string {
  const app = createRequire(join(appDir, "package.json"));
  try {
    return app.resolve("vite");
  } catch (error) {
    let vitePlus: string;
    try {
      vitePlus = app.resolve("vite-plus/package.json");
    } catch {
      throw error;
    }
    return createRequire(vitePlus).resolve("vite");
  }
}
