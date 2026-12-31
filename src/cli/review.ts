import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import spawn from "cross-spawn";
import type { CommandResult, SharedCliOptions } from "../core/cli-types";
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
  createRestartGuard,
  findStorybook,
  restartDetailsIn,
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
import { REVIEW_ADDON } from "../storybook/review-settings";
import { createResult, errorDiagnostic, loadProject, refuse } from "./add";
import { canLock, withFilesLock } from "./recover";

const DEFAULT_PORT = 4400;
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
  let hasStartedStorybook = false;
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
    const restarts = createRestartGuard();
    /** The addon asked for it. Only this command ends Storybook for a restart. */
    async function restart(
      output: string,
      stopOld: () => Promise<void> = async () => {},
    ): Promise<boolean> {
      const reason = restartReasonIn(output);
      const { cause, state } = restartDetailsIn(output);
      const loopError = restarts.record(
        reason,
        state ?? restartStateOf(options.cwd, reason),
      );
      if (loopError !== null) throw new StorybookError(loopError, "loop");
      // The server has to know it first, so a question waits for the next start.
      server.restartStorybook();
      console.error(
        reason
          ? `Storybook starts again. ${reason}`
          : "Storybook starts again, because a new file takes the place of one that a preview has loaded.",
      );
      await stopOld();
      const delay = restarts.delayMs();
      if (delay > 0)
        await sleep(delay, undefined, { signal: stopping.signal }).catch(
          () => {},
        );
      return cause.kind === "package";
    }
    const start = async (port?: number, forcePackages = false) => {
      while (!stopping.signal.aborted) {
        await server.beforeStart();
        restarts.started();
        try {
          const next = await startStorybook({
            ...{ appDir: options.cwd, program, studioOrigin: server.origin },
            ...(port !== undefined && { port }),
            forcePackages,
            signal: stopping.signal,
          });
          restarts.started();
          return next;
        } catch (error) {
          if (
            stopping.signal.aborted ||
            !(error instanceof StorybookError) ||
            error.reason !== "asked"
          )
            throw error;
          forcePackages = (await restart(error.message)) || forcePackages;
        }
      }
      throw stopping.signal.reason;
    };
    /** Null when the previews work. */
    const refuseBroken = async (
      running: RunningStorybook,
    ): Promise<CommandResult | null> => {
      const addon = await checkReviewAddon(running, stopping.signal);
      if (addon.kind === "ready") return null;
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
    };
    storybook = await start();
    const broken = await refuseBroken(storybook);
    if (broken) return broken;
    server.setStorybook(storybook.origin);
    hasStartedStorybook = true;
    console.error(`\nReview studio: ${server.url}\nPress Ctrl+C to stop it.\n`);
    if (options.open && isInteractive(options)) openBrowser(server.url);

    type End =
      | { kind: "asked" | "exited"; output: string }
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
        old.asked.then((output) => ({ kind: "asked", output })),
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
      let forcePackages = false;
      if (end.kind === "stale") {
        console.error(
          `Storybook starts again, because ${end.change.file} changed.`,
        );
        await old.stop();
      } else if (end.kind === "asked")
        forcePackages = await restart(end.output, old.stop);
      storybook = null;
      if (stopping.signal.aborted) return result;
      storybook = await start(Number(new URL(old.origin).port), forcePackages);
      const brokenNow = await refuseBroken(storybook);
      if (brokenNow) return brokenNow;
      server.setStorybook(storybook.origin);
      console.error("Storybook runs again.");
    }
  } catch (error) {
    if (stopping.signal.aborted) return result;
    if (!(error instanceof StorybookError)) throw error;
    return refuse(
      result,
      3,
      errorDiagnostic(
        hasStartedStorybook || error.reason === "loop"
          ? "review.storybook-stopped"
          : "review.storybook-failed",
        error.message,
      ),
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
