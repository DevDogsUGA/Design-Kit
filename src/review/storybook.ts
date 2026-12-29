import { createRequire } from "node:module";
import { join } from "node:path";
import {
  REVIEW_ORIGIN_VARIABLE,
  REVIEW_PROCESS_VARIABLE,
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
  signal,
}: {
  appDir: string;
  program: string;
  studioOrigin: string;
  signal: AbortSignal;
}): Promise<RunningStorybook> {
  const port = await findFreePort();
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
      // Storybook's own cache. The app's own Storybook can run at the same time.
      CACHE_DIR: join(appDir, "node_modules/.cache/design-kit-review"),
    },
    port,
    // An index with an error also answers. The studio shows that error.
    path: "/index.json",
    signal,
    fail: (message) => new StorybookError(message),
  });
}
