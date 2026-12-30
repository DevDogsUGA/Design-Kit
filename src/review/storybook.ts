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
    /** Null when Storybook did not end by itself. */
    readonly exitCode: number | null,
  ) {
    super(message);
  }
}

export type RunningStorybook = ChildServer;

/** Stop after this many restarts in a row for the same reason and the same file. */
export const RESTART_LOOP_LIMIT = 4;
/** Stop after this many restarts in a row for a few reasons that come again. */
const RESTART_LIMIT = 30;
export const RESTART_LOOP_WINDOW_MS = 300_000;
/**
 * A loop needs no person, so it restarts Storybook soon after each start. The
 * longest wait of the addon is 12 seconds after the first preview.
 */
const SOON_MS = 30_000;

/** Reads the last restart reason printed by the Storybook addon. */
export function restartReasonIn(output: string): string {
  const matches = [...output.matchAll(/^Storybook starts again\.\s*(.*)$/gm)];
  return matches.at(-1)?.[1]?.trim() ?? "";
}

/** Reads the kind of restart and the path the addon could identify. */
export function restartCauseIn(output: string): RestartCause {
  const line = [...output.matchAll(/^Design-Kit restart: (.+)$/gm)].at(-1)?.[1];
  if (line !== undefined) {
    try {
      const cause: unknown = JSON.parse(line);
      if (typeof cause === "object" && cause !== null && "kind" in cause) {
        if (cause.kind === "package") return { kind: "package" };
        if (
          cause.kind === "file" &&
          "file" in cause &&
          typeof cause.file === "string"
        )
          return { kind: "file", file: cause.file };
      }
    } catch {
      // A partial line can remain when the process ends.
    }
  }
  return { kind: "file", file: null };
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

/**
 * Stops a restart loop. It counts only the restarts that come soon after the
 * start of the run before. So a person or an agent who edits files for hours
 * does not end the review.
 */
export function createRestartGuard({
  maxRepeats = RESTART_LOOP_LIMIT,
  windowMs = RESTART_LOOP_WINDOW_MS,
  now = Date.now,
}: {
  maxRepeats?: number;
  windowMs?: number;
  now?: () => number;
} = {}): {
  /** Storybook runs. */
  started: () => void;
  /** Storybook ended to start again. Returns why it must not. */
  record: (reason: string, state?: string) => string | null;
} {
  /** The last start, or the last restart before anyone called `started`. */
  let since = -Infinity;
  let last: { reason: string; state: string; times: number[] } | null = null;
  let count = 0;
  let reasons = new Set<string>();
  return {
    started() {
      since = now();
    },
    record(reason, state = "") {
      const at = now();
      if (at - since >= SOON_MS) {
        last = null;
        count = 0;
        reasons = new Set();
      }
      since = at;
      count += 1;
      reasons.add(reason);
      const shown = reason.replace(/\.$/, "") || "unknown";
      // Many different files are the work of somebody.
      if (count >= RESTART_LIMIT && reasons.size * 4 <= count)
        return `Storybook restarted ${count} times in a row, each time soon after its start. Last reason: ${shown}.`;
      if (last?.reason !== reason || last.state !== state) {
        last = { reason, state, times: [at] };
        return null;
      }
      last.times = last.times.filter((one) => at - one <= windowMs);
      last.times.push(at);
      if (last.times.length < maxRepeats) return null;
      return `Storybook restarted ${maxRepeats} times in a row, each time soon after its start and for the same reason: ${shown}.`;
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
    fail: (message, exitCode) => new StorybookError(message, exitCode),
  });
}
