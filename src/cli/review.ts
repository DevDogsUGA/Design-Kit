import { join } from "node:path";
import spawn from "cross-spawn";
import type { CommandResult, SharedCliOptions } from "../core/cli-types";
import { isInteractive } from "../core/notifier";
import { packageRoot } from "../core/package-root";
import { readAppName } from "../core/paths";
import { STATE_FOLDER } from "../core/recovery";
import { EDITS_PATH, PAGE_ATTRIBUTE } from "../review/frame-messages";
import {
  MCP_PATH,
  type ReviewServer,
  startReviewServer,
} from "../review/server";
import {
  createRestartGuard,
  findStorybook,
  restartCauseIn,
  restartReasonIn,
  restartStateOf,
  type RunningStorybook,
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
import { RESTART_EXIT_CODE, REVIEW_ADDON } from "../storybook/review-settings";
import { createResult, errorDiagnostic, loadProject, refuse } from "./add";
import { canLock, withFilesLock } from "./recover";

const DEFAULT_PORT = 4400;
/** Restarts in a row without an answer. */
const START_TRIES = 5;
const ADDON_TIMEOUT_MS = 60_000;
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
  const serve = (port: number) =>
    startReviewServer({
      port,
      assets: join(packageRoot(), "dist/review"),
      appDir: options.cwd,
      config,
      provePreviews: true,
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
    const start = (port?: number, forcePackages = false) =>
      startStorybook({
        ...{ appDir: options.cwd, program, studioOrigin: server.origin },
        ...(port !== undefined && { port }),
        forcePackages,
        signal: stopping.signal,
      });
    storybook = await start();
    const addon = await checkReviewAddon(storybook, stopping.signal);
    if (addon.kind !== "ready") {
      if (stopping.signal.aborted) return result;
      if (addon.kind === "failed")
        return refuse(
          result,
          3,
          errorDiagnostic("review.storybook-stopped", addon.message),
        );
      return refuse(result, 3, {
        ...errorDiagnostic(
          "review.addon-missing",
          "The previews of the studio do not work, because the Storybook of this app does not load the addon of Design-Kit.",
        ),
        fix: `Add "${REVIEW_ADDON}" to addons in .storybook/main.ts.`,
      });
    }
    server.setStorybook(storybook.origin);
    console.error(`\nReview studio: ${server.url}\nPress Ctrl+C to stop it.\n`);
    if (options.open && isInteractive(options)) openBrowser(server.url);

    const stopped = new Promise<null>((resolve) => {
      if (stopping.signal.aborted) resolve(null);
      stopping.signal.addEventListener("abort", () => resolve(null));
    });
    const restarts = createRestartGuard();
    restarts.started();
    for (;;) {
      const output = await Promise.race([storybook.exited, stopped]);
      // Ctrl+C can reach Storybook first.
      if (output === null || stopping.signal.aborted) return result;
      const { origin } = storybook;
      const isRestart = storybook.exitCode() === RESTART_EXIT_CODE;
      storybook = null;
      if (!isRestart)
        return refuse(
          result,
          3,
          errorDiagnostic(
            "review.storybook-stopped",
            `Storybook stopped.\n${output}`,
          ),
        );
      const reason = restartReasonIn(output);
      const loopError = restarts.record(
        reason,
        restartStateOf(options.cwd, reason),
      );
      if (loopError !== null)
        return refuse(
          result,
          3,
          errorDiagnostic("review.storybook-stopped", loopError),
        );
      const cause = restartCauseIn(output);
      const taken = server.restartStorybook(cause);
      console.error(
        reason
          ? `Storybook starts again. ${reason}`
          : "Storybook starts again, because a new file takes the place of one that a preview has loaded.",
      );
      const next = await startAgain(() =>
        start(Number(new URL(origin).port), cause.kind === "package"),
      );
      if (next instanceof StorybookError) {
        if (stopping.signal.aborted) return result;
        return refuse(
          result,
          3,
          errorDiagnostic("review.storybook-stopped", next.message),
        );
      }
      storybook = next;
      server.setStorybook(storybook.origin);
      await taken;
      restarts.started();
      console.error("Storybook runs again.");
    }
  } catch (error) {
    if (stopping.signal.aborted) return result;
    if (!(error instanceof StorybookError)) throw error;
    return refuse(
      result,
      3,
      errorDiagnostic("review.storybook-failed", error.message),
    );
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

/**
 * Another file can take over while Storybook starts, and then it ends again
 * before it answers.
 */
async function startAgain(
  start: () => Promise<RunningStorybook>,
): Promise<RunningStorybook | StorybookError> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await start();
    } catch (error) {
      if (!(error instanceof StorybookError)) throw error;
      if (error.exitCode !== RESTART_EXIT_CODE || tries === START_TRIES)
        return error;
    }
  }
}

type AddonCheck =
  { kind: "ready" } | { kind: "missing" } | { kind: "failed"; message: string };

/** Without the addon, no preview would answer the studio. */
async function checkReviewAddon(
  storybook: RunningStorybook,
  signal: AbortSignal,
): Promise<AddonCheck> {
  const exited = new AbortController();
  const exitMessage = storybook.exited.then((output) => {
    exited.abort();
    return output;
  });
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
    if (
      response.ok &&
      typeof body === "object" &&
      body !== null &&
      "edits" in body
    ) {
      const preview = await fetch(`${storybook.origin}/iframe.html`, {
        signal: probeSignal,
      });
      if (preview.ok && (await preview.text()).includes(` ${PAGE_ATTRIBUTE}="`))
        return { kind: "ready" };
      return {
        kind: "failed",
        message:
          "The Storybook preview has no Design-Kit script. If .storybook/main.ts defines previewHead, include the head argument in what it returns.",
      };
    }
    if (
      response.status === 500 &&
      typeof body === "object" &&
      body !== null &&
      "error" in body &&
      typeof body.error === "string"
    )
      return { kind: "failed", message: body.error };
    if (exited.signal.aborted)
      return {
        kind: "failed",
        message: `Storybook stopped.\n${await exitMessage}`,
      };
    return { kind: "missing" };
  } catch {
    if (exited.signal.aborted)
      return {
        kind: "failed",
        message: `Storybook stopped.\n${await exitMessage}`,
      };
    return { kind: "missing" };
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
