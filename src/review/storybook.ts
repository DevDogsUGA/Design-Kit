import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { EDITS_PATH } from "./frame-messages";
import {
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

  constructor(
    message: string,
    /** Null when Storybook did not end by itself. */
    readonly exitCode: number | null,
  ) {
    super(message);
  }
}

export type RunningStorybook = ChildServer;

/** Stop after this many consecutive restarts for the same reason in the window. */
export const RESTART_LOOP_LIMIT = 4;
const RESTART_LIMIT = 30;
export const RESTART_LOOP_WINDOW_MS = 120_000;

/** Reads the last restart reason printed by the Storybook addon. */
export function restartReasonIn(output: string): string {
  const matches = [...output.matchAll(/^Storybook starts again\.\s*(.*)$/gm)];
  return matches.at(-1)?.[1]?.trim() ?? "";
}

/**
 * Stops a restart loop when Storybook restarts repeatedly for the same reason
 * within a short window. A longer streak with any reason also stops the loop.
 */
export function createRestartGuard({
  maxRepeats = RESTART_LOOP_LIMIT,
  windowMs = RESTART_LOOP_WINDOW_MS,
  now = Date.now,
}: {
  maxRepeats?: number;
  windowMs?: number;
  now?: () => number;
} = {}): { record: (reason: string) => string | null } {
  let lastReason: string | null = null;
  let times: number[] = [];
  let lastStartedAt = -Infinity;
  let consecutive = 0;
  return {
    record(reason) {
      const at = now();
      consecutive = at - lastStartedAt <= windowMs ? consecutive + 1 : 1;
      lastStartedAt = at;
      if (consecutive >= RESTART_LIMIT)
        return `Storybook restarted ${RESTART_LIMIT} times without a ${Math.round(windowMs / 1000)}-second break. Last reason: ${reason || "unknown"}.`;
      if (reason !== lastReason) {
        lastReason = reason;
        times = [at];
        return null;
      }
      times = times.filter((one) => at - one <= windowMs);
      times.push(at);
      if (times.length < maxRepeats) return null;
      const suffix = reason ? `: ${reason}` : ".";
      return `Storybook restarted ${maxRepeats} times in a row within ${Math.round(windowMs / 1000)} seconds for the same reason${suffix}`;
    },
  };
}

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
  signal,
}: {
  appDir: string;
  program: string;
  studioOrigin: string;
  /** The port of the Storybook before this one. */
  port?: number;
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
      CACHE_DIR: join(appDir, "node_modules/.cache/design-kit-review"),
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
    fail: (message, exitCode) => new StorybookError(message, exitCode),
  });
}
