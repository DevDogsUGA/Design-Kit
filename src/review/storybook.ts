/** Starts and restarts the Storybook process used by the studio. */
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { EDITS_PATH } from "./frame-messages";
import {
  REVIEW_CACHE,
  REVIEW_FORCE_PACKAGES,
  REVIEW_ORIGIN_VARIABLE,
  REVIEW_PROCESS_VARIABLE,
  REVIEW_TOKEN_HEADER,
  REVIEW_TOKEN_VARIABLE,
} from "../storybook/review-settings";
import {
  type ChildServer,
  findFreePort,
  startChildServer,
} from "./child-server";

export class StorybookError extends Error {
  override name = "StorybookError";
}

export type RunningStorybook = ChildServer;

/**
 * How long a restart waits after each start in a row that did not work. After one
 * more such start the review ends, and nothing else ends it for a restart.
 */
export const START_WAITS_MS = [1000, 5000, 30_000] as const;

/** Path of Storybook's program in the app, or null when it is not installed. */
export function findStorybook(appDir: string): string | null {
  try {
    return createRequire(join(appDir, "package.json")).resolve(
      "storybook/internal/bin/dispatcher",
    );
  } catch {
    return null;
  }
}

/**
 * Starts the app's Storybook for previews inside the studio at `studioOrigin`.
 * It uses a free port, so the app's own Storybook can run beside it.
 */
export async function startStorybook({
  appDir,
  program,
  studioOrigin,
  port: given,
  forcePackages = false,
  signal,
}: {
  appDir: string;
  program: string;
  studioOrigin: string;
  /** The port of the Storybook before this one. */
  port?: number;
  /** Vite prepares the installed packages again. */
  forcePackages?: boolean;
  signal: AbortSignal;
}): Promise<RunningStorybook> {
  const port = given ?? (await findFreePort());
  const token = randomBytes(16).toString("hex");
  return startChildServer({
    name: "Storybook",
    args: [
      program,
      ...["dev", "--ci", "--exact-port", "--host", "127.0.0.1"],
      ...["--port", String(port)],
    ],
    cwd: appDir,
    env: {
      [REVIEW_ORIGIN_VARIABLE]: studioOrigin,
      [REVIEW_PROCESS_VARIABLE]: String(process.pid),
      [REVIEW_TOKEN_VARIABLE]: token,
      // Storybook's own cache. The app's own Storybook can run at the same time.
      CACHE_DIR: join(appDir, REVIEW_CACHE),
      [REVIEW_FORCE_PACKAGES]: forcePackages ? "1" : "0",
    },
    port,
    // An index with an error also answers. The studio shows that error.
    path: "/index.json",
    signal,
    async check(response, output, attempt) {
      if (response.headers.get(REVIEW_TOKEN_HEADER) === token) return true;
      // Storybook handles /index.json before experimental_devServer, so verify
      // the per-process token on the addon's own endpoint too.
      const addonOk = await fetch(
        `http://127.0.0.1:${port}${EDITS_PATH}?since=0`,
        { signal: AbortSignal.any([attempt, AbortSignal.timeout(5000)]) },
      ).then(
        (res) => res.headers.get(REVIEW_TOKEN_HEADER) === token,
        () => false,
      );
      if (addonOk) return true;
      // On a restart the addon is already known to be installed, so require its token.
      if (given !== undefined) return false;
      // Without the addon, accept only after this child announces the port so
      // `design-kit review` can report `review.addon-missing`.
      return output().includes(`http://127.0.0.1:${port}`);
    },
    fail: (message) => new StorybookError(message),
  });
}
