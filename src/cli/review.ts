import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import spawn from "cross-spawn";
import type {
  CommandResult,
  Diagnostic,
  SharedCliOptions,
} from "../core/cli-types";
import { isInteractive } from "../core/notifier";
import { packageRoot } from "../core/package-root";
import { readAppName } from "../core/paths";
import { STATE_FOLDER } from "../core/recovery";
import { EDITS_PATH, PAGE_ATTRIBUTE } from "../review/frame-messages";
import type { ChangedFile } from "../review/item-files";
import {
  MCP_PATH,
  type ReviewServer,
  startReviewServer,
} from "../review/server";
import {
  findStorybook,
  type RunningStorybook,
  START_WAITS_MS,
  startStorybook,
  StorybookError,
} from "../review/storybook";
import { hasLinkedState, writeStudioFile } from "../review/studio-file";
import {
  forgetWebhook,
  readWebhook,
  startWebhook,
  type Webhook,
} from "../review/webhook";
import { REVIEW_ADDON } from "../storybook/review-settings";
import { createResult, errorDiagnostic, loadProject, refuse } from "./add";
import { canLock, withFilesLock } from "./recover";

const DEFAULT_PORT = 4400;
const ADDON_TIMEOUT_MS = 60_000;
/** A walk of the installed packages that takes longer gets a line. */
const SLOW_MS = 2000;
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export interface ReviewOptions extends SharedCliOptions {
  /** Missing when the user passed no --port. */
  port: number | undefined;
  /** False when the user passed --no-open. */
  open: boolean;
}

/**
 * Runs the studio and the app's Storybook until a stop signal. Unlike the other
 * commands it prints while it runs, to stderr, because the user needs the link.
 */
export async function runReview(
  options: ReviewOptions,
): Promise<CommandResult> {
  const result = createResult("review");
  if (await hasLinkedState(options.cwd))
    return refuse(result, 2, {
      ...errorDiagnostic(
        "review.state-linked",
        `${STATE_FOLDER} is a link, so this studio would show and change the review of another folder.`,
      ),
      fix: `Delete the link ${STATE_FOLDER} and start the studio again.`,
    });
  // Storybook must not start with the files of a killed approval, or of a
  // command that runs.
  const recovery = canLock(options.cwd)
    ? await withFilesLock(options.cwd, "review", async (found) => found)
    : [];
  if (recovery.some(({ severity }) => severity === "error")) {
    return refuse(result, 1, ...recovery);
  }
  for (const { message } of recovery) console.error(message);
  const project = loadProject(options.cwd);
  if ("diagnostic" in project) return refuse(result, 2, project.diagnostic);
  const program = findStorybook(options.cwd);
  if (!program) {
    return refuse(result, 2, {
      ...errorDiagnostic(
        "review.no-storybook",
        "Storybook is not installed in this app.",
      ),
      fix: "Run design-kit init, or install the packages in package.json.",
    });
  }

  const webhookConfig = readWebhook(process.env);
  if (webhookConfig && "error" in webhookConfig)
    return refuse(
      result,
      2,
      errorDiagnostic("review.webhook-invalid", webhookConfig.error),
    );

  const { config } = project;
  let requestRestart: (change: ChangedFile) => void;
  const serve = (port: number) =>
    startReviewServer({
      port,
      assets: join(packageRoot(), "dist/review"),
      appDir: options.cwd,
      config,
      followPreviews: true,
      onRestart: (change) => requestRestart(change),
      project: {
        name: readAppName(options.cwd),
      },
    });
  let server: ReviewServer;
  try {
    server = await serve(options.port ?? DEFAULT_PORT);
  } catch (error) {
    if (!isPortInUse(error)) throw error;
    if (options.port !== undefined) {
      return refuse(result, 2, {
        ...errorDiagnostic(
          "review.port-in-use",
          `Port ${options.port} is in use.`,
        ),
        fix: "Pass another --port, or leave it out to get a free one.",
      });
    }
    server = await serve(0);
  }

  const stopping = new AbortController();
  const stop = () => stopping.abort();
  for (const name of STOP_SIGNALS) process.on(name, stop);
  let storybook: RunningStorybook | null = null;
  let removeStudioFile = async () => {};
  let webhook: Webhook | null = null;
  try {
    removeStudioFile = await writeStudioFile(options.cwd, {
      url: server.origin + MCP_PATH,
      token: server.agentToken,
    }).catch((error: unknown) => {
      console.error(`Agents cannot find this studio. ${String(error)}`);
      return removeStudioFile;
    });
    if (webhookConfig)
      webhook = startWebhook({
        ...webhookConfig,
        appDir: options.cwd,
        book: server.book,
        log: (message) => console.error(message),
      });
    else await forgetWebhook(options.cwd);
    console.error("Starting Storybook. The first start can take a minute.");
    const start = async (port?: number): Promise<Start> => {
      const looking = server.beforeStart();
      // Only the first walk can find the names outside the memory of the system.
      const { forcePackages } = await (port === undefined
        ? sayWhenSlow(looking, (line) => console.error(line))
        : looking);
      let next: RunningStorybook;
      try {
        next = await startStorybook({
          ...{ appDir: options.cwd, program, studioOrigin: server.origin },
          ...{ forcePackages, signal: stopping.signal },
          ...(port !== undefined && { port }),
        });
      } catch (error) {
        if (stopping.signal.aborted || !(error instanceof StorybookError))
          throw error;
        const id = port === undefined ? "failed" : "stopped";
        return {
          kind: "failed",
          problem: errorDiagnostic(`review.storybook-${id}`, error.message),
        };
      }
      const problem = await findAddonProblem(next, stopping.signal);
      if (problem === null) {
        server.setStorybook(next.origin);
        return { kind: "ready", storybook: next };
      }
      await next.stop();
      return { kind: "failed", problem };
    };
    /** An edit can break Storybook for a moment, so this tries more than once. */
    const startAgain = async (port: number): Promise<Start> => {
      for (const wait of START_WAITS_MS) {
        const next = await start(port);
        if (next.kind === "ready" || stopping.signal.aborted) return next;
        console.error(
          `${next.problem.message}\nThe next try is in ${wait / 1000} seconds.`,
        );
        await sleep(wait, undefined, { signal: stopping.signal });
      }
      const next = await start(port);
      if (next.kind === "ready") return next;
      const message = `Storybook did not become ready ${START_WAITS_MS.length + 1} times in a row. ${next.problem.message}`;
      return { kind: "failed", problem: { ...next.problem, message } };
    };
    const first = await start();
    if (stopping.signal.aborted && first.kind === "failed") return result;
    if (first.kind === "failed") return refuse(result, 3, first.problem);
    storybook = first.storybook;
    console.error(`\nReview studio: ${server.url}\nPress Ctrl+C to stop it.\n`);
    if (options.open && isInteractive(options)) openBrowser(server.url);

    type End =
      | { kind: "exited"; output: string }
      | { kind: "stale"; change: ChangedFile }
      | { kind: "stopped" };
    const stopped = new Promise<End>((resolve) => {
      const tell = () => resolve({ kind: "stopped" });
      if (stopping.signal.aborted) tell();
      stopping.signal.addEventListener("abort", tell);
    });
    for (;;) {
      const old: RunningStorybook = storybook;
      const end = await Promise.race<End>([
        new Promise<End>((resolve) => {
          requestRestart = (change) => resolve({ kind: "stale", change });
        }),
        old.exited.then((output) => ({ kind: "exited", output })),
        stopped,
      ]);
      // Ctrl+C can reach Storybook first.
      if (end.kind === "stopped" || stopping.signal.aborted) return result;
      if (end.kind === "exited") {
        storybook = null;
        return refuse(
          result,
          3,
          errorDiagnostic(
            "review.storybook-stopped",
            `Storybook stopped.\n${end.output}`,
          ),
        );
      }
      console.error(
        `Storybook starts again, because ${end.change.file} changed.`,
      );
      await old.stop();
      storybook = null;
      const next = await startAgain(Number(new URL(old.origin).port));
      if (next.kind === "failed")
        return stopping.signal.aborted
          ? result
          : refuse(result, 3, next.problem);
      storybook = next.storybook;
      console.error("Storybook runs again.");
    }
  } catch (error) {
    if (stopping.signal.aborted) return result;
    throw error;
  } finally {
    await Promise.all([
      storybook?.stop(),
      server.close(),
      removeStudioFile(),
      webhook?.close(),
    ]);
    for (const name of STOP_SIGNALS) process.off(name, stop);
  }
}

/** With a cold cache, the walk of a large repository can take a minute. */
export async function sayWhenSlow<T>(
  walk: Promise<T>,
  say: (line: string) => void,
): Promise<T> {
  const timer = setTimeout(
    () =>
      say(
        "Reading the names and times of all files in node_modules, to notice a change later. The next start is faster.",
      ),
    SLOW_MS,
  );
  try {
    return await walk;
  } finally {
    clearTimeout(timer);
  }
}

type Start =
  | { kind: "ready"; storybook: RunningStorybook }
  | { kind: "failed"; problem: Diagnostic };

/** Without the addon, no preview would answer the studio. */
async function findAddonProblem(
  storybook: RunningStorybook,
  signal: AbortSignal,
): Promise<Diagnostic | null> {
  const exited = new AbortController();
  const exitMessage = storybook.exited.then((output) => {
    exited.abort();
    return output;
  });
  const failed = (message: string) =>
    errorDiagnostic("review.storybook-stopped", message);
  const missing = async (): Promise<Diagnostic> =>
    exited.signal.aborted
      ? failed(`Storybook stopped.\n${await exitMessage}`)
      : {
          ...errorDiagnostic(
            "review.addon-missing",
            "The previews of the studio do not work, because the Storybook of this app does not load the addon of Design-Kit.",
          ),
          fix: `Add "${REVIEW_ADDON}" to addons in .storybook/main.ts.`,
        };
  const probeSignal = AbortSignal.any([
    signal,
    exited.signal,
    AbortSignal.timeout(ADDON_TIMEOUT_MS),
  ]);
  try {
    const response = await fetch(`${storybook.origin}${EDITS_PATH}?since=0`, {
      signal: probeSignal,
    });
    const body: unknown = await response.json().catch(() => null);
    if (typeof body !== "object" || body === null) return await missing();
    if (response.ok && "edits" in body) {
      const preview = await fetch(`${storybook.origin}/iframe.html`, {
        signal: probeSignal,
      });
      return preview.ok &&
        (await preview.text()).includes(` ${PAGE_ATTRIBUTE}="`)
        ? null
        : failed(
            "The Storybook preview has no Design-Kit script. If .storybook/main.ts defines previewHead, include the head argument in what it returns.",
          );
    }
    if (
      response.status === 500 &&
      "error" in body &&
      typeof body.error === "string"
    )
      return failed(body.error);
    return await missing();
  } catch {
    return missing();
  }
}

function isPortInUse(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && error.code === "EADDRINUSE"
  );
}

/** The link stays in the terminal, so a failure here needs no message. */
function openBrowser(url: string): void {
  const [command, ...args]: [string, ...string[]] =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", "", url]
        : ["xdg-open", url];
  spawn(command, args, { stdio: "ignore", detached: true })
    .on("error", () => {})
    .unref();
}
