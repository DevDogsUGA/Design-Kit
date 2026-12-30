/** Starts and restarts the Storybook process used by the studio. */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { EDITS_PATH } from "./frame-messages";
import {
  REVIEW_CACHE,
  REVIEW_FORCE_PACKAGES,
  REVIEW_ORIGIN_VARIABLE,
  type RestartCause,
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
    /** "asked" when the addon asked for a restart before Storybook was ready. */
    readonly reason: "failed" | "asked" | "loop",
  ) {
    super(message);
  }
}

export type RunningStorybook = ChildServer;

/** Stop after this many restarts in a row for the same reason and the same file. */
export const RESTART_LOOP_LIMIT = 4;
/** A run this long resets the wait before the next restart. */
const SOON_MS = 30_000;

/** Reads the last restart reason printed by the Storybook addon. */
export function restartReasonIn(output: string): string {
  const matches = [
    ...output.matchAll(/^Storybook has to start again\.\s*(.*)$/gm),
  ];
  return matches.at(-1)?.[1]?.trim() ?? "";
}

/** The addon writes this line. It must be complete before anybody reads it. */
const asksForRestart = (output: string): boolean =>
  /^Design-Kit restart: .+\r?\n/m.test(output);

/** Reads the kind of restart and the path the addon could identify. */
export function restartDetailsIn(output: string): {
  cause: RestartCause;
  state: string | undefined;
} {
  const line = [...output.matchAll(/^Design-Kit restart: (.+)$/gm)].at(-1)?.[1];
  if (line !== undefined) {
    try {
      const cause: unknown = JSON.parse(line);
      if (typeof cause === "object" && cause !== null && "kind" in cause) {
        const state =
          "state" in cause && typeof cause.state === "string"
            ? cause.state
            : undefined;
        if (cause.kind === "package")
          return { cause: { kind: "package" }, state };
        if (cause.kind === "file") {
          const file =
            "file" in cause && typeof cause.file === "string"
              ? cause.file
              : null;
          return { cause: { kind: "file", file }, state };
        }
      }
    } catch {
      // A partial line can remain when the process ends.
    }
  }
  return { cause: { kind: "file", file: null }, state: undefined };
}

/**
 * The content of the file that a restart reason names. It is another one after
 * an edit, and the same one in a loop.
 */
export function restartStateOf(appDir: string, reason: string): string {
  const file =
    /^(?:The watcher did not see |The builder keeps the old )(.+)\.$/.exec(
      reason,
    )?.[1] ??
    /^(.+?) (?:changed|is gone|can take over an import)\.$/.exec(reason)?.[1];
  if (file === undefined) return "";
  try {
    return createHash("sha256")
      .update(readFileSync(resolve(appDir, file)))
      .digest("hex");
  } catch {
    return "missing";
  }
}

/** Stops on four consecutive restarts for the same reason and file content. */
export function createRestartGuard({
  now = Date.now,
}: { now?: () => number } = {}) {
  let since = now();
  let last: { reason: string; state: string; count: number } | null = null;
  let rapid = 0;
  return {
    started() {
      since = now();
    },
    record(reason: string, state: string): string | null {
      const at = now();
      rapid = at - since < SOON_MS ? Math.min(rapid + 1, 7) : 0;
      since = at;
      if (state === "") {
        last = null;
        return null;
      }
      const count =
        last?.reason === reason && last.state === state ? last.count + 1 : 1;
      last = { reason, state, count };
      if (count < RESTART_LOOP_LIMIT) return null;
      const shown = reason.replace(/\.$/, "") || "unknown";
      return `Storybook restarted ${count} times in a row for the same reason and file content. Last reason: ${shown}.`;
    },
    delayMs() {
      return rapid < 2 ? 0 : Math.min(30_000, 1000 * 2 ** (rapid - 2));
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
  forcePackages = false,
  signal,
}: {
  appDir: string;
  program: string;
  studioOrigin: string;
  /** The port of the Storybook before this one. */
  port?: number;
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
    asksIn: asksForRestart,
    fail: (message, reason) => new StorybookError(message, reason),
  });
}
