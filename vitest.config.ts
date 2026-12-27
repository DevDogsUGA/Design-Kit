import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { defineConfig } from "vitest/config";

/**
 * On a GitHub runner with Windows, the temporary folder is
 * `C:\Users\RUNNER~1\...`. Vite and `realpathSync.native` give the long name of
 * the same folder, so a test would compare two names of one file.
 */
function longTemporaryFolder(): Record<string, string> {
  if (process.platform !== "win32") return {};
  const folder = realpathSync.native(tmpdir());
  return { TEMP: folder, TMP: folder };
}

export default defineConfig({
  test: {
    include: ["tests/**/*.test.{ts,tsx}"],
    env: longTemporaryFolder(),
    // Many tests wait until the disk has a file. On a GitHub runner with a slow
    // disk, one of them took 12 seconds instead of a fraction of one.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
