import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import spawn from "cross-spawn";
import type { CommandResult, SharedCliOptions } from "../core/cli-types";
import { isInteractive } from "../core/notifier";
import { packageRoot } from "../core/package-root";
import { STATE_FOLDER } from "../core/recovery";
import {
  MCP_PATH,
  type ReviewServer,
  startReviewServer,
} from "../review/server";
import {
  findStorybook,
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
import { createResult, errorDiagnostic, loadProject, refuse } from "./add";
import { canLock, withFilesLock } from "./recover";

const DEFAULT_PORT = 4400;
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
      project: {
        name: readName(options.cwd),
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
    storybook = await startStorybook({
      appDir: options.cwd,
      program,
      studioOrigin: server.origin,
      signal: stopping.signal,
    });
    server.setStorybook(storybook.origin);
    console.error(`\nReview studio: ${server.url}\nPress Ctrl+C to stop it.\n`);
    if (options.open && isInteractive(options)) openBrowser(server.url);

    const output = await Promise.race([
      storybook.exited,
      new Promise<null>((resolve) => {
        if (stopping.signal.aborted) resolve(null);
        stopping.signal.addEventListener("abort", () => resolve(null));
      }),
    ]);
    // Ctrl+C can reach Storybook first.
    if (output !== null && !stopping.signal.aborted)
      return refuse(
        result,
        3,
        errorDiagnostic(
          "review.storybook-stopped",
          `Storybook stopped.\n${output}`,
        ),
      );
    return result;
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

function isPortInUse(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && error.code === "EADDRINUSE"
  );
}

function readName(appDir: string): string {
  try {
    const manifest: unknown = JSON.parse(
      readFileSync(join(appDir, "package.json"), "utf8"),
    );
    if (
      typeof manifest === "object" &&
      manifest !== null &&
      "name" in manifest &&
      typeof manifest.name === "string" &&
      manifest.name
    )
      return manifest.name;
  } catch {
    // The folder name is good enough for a title.
  }
  return basename(appDir);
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
