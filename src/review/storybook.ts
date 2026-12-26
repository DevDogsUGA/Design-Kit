import { type ChildProcess, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  REVIEW_ORIGIN_VARIABLE,
  REVIEW_PROCESS_VARIABLE,
} from "../storybook/review-plugin";

const START_TIMEOUT_MS = 180_000;
const OUTPUT_LINES = 30;

export class StorybookError extends Error {
  override name = "StorybookError";
}

export interface RunningStorybook {
  origin: string;
  /** Resolves with the last lines of output when Storybook stops by itself. */
  exited: Promise<string>;
  stop: () => Promise<void>;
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
  signal,
}: {
  appDir: string;
  program: string;
  studioOrigin: string;
  signal: AbortSignal;
}): Promise<RunningStorybook> {
  const port = await findFreePort();
  const child = spawn(
    process.execPath,
    [
      program,
      "dev",
      "--ci",
      "--exact-port",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
    ],
    {
      cwd: appDir,
      env: {
        ...process.env,
        [REVIEW_ORIGIN_VARIABLE]: studioOrigin,
        [REVIEW_PROCESS_VARIABLE]: String(process.pid),
      },
      stdio: ["ignore", "pipe", "pipe"],
      // Storybook starts processes of its own. A group stops them together.
      detached: process.platform !== "win32",
      windowsHide: true,
    },
  );
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-20_000);
    });
  const lastLines = () =>
    output.trim().split("\n").slice(-OUTPUT_LINES).join("\n");
  let done = false;
  const exited = new Promise<string>((resolve) => {
    const finish = (text: string) => {
      done = true;
      resolve(text);
    };
    child.once("error", (error) => finish(error.message));
    child.once("exit", () => finish(lastLines()));
  });
  const stop = () => stopTree(child, exited);

  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + START_TIMEOUT_MS;
  try {
    while (!signal.aborted) {
      if (done)
        throw new StorybookError(`Storybook did not start.\n${await exited}`);
      if (Date.now() > deadline)
        throw new StorybookError(
          `Storybook did not answer in ${START_TIMEOUT_MS / 1000} seconds.\n${lastLines()}`,
        );
      // An index with an error also answers. The studio shows that error.
      const answered = await fetch(`${origin}/index.json`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      }).then(
        () => true,
        () => false,
      );
      if (answered) return { origin, exited, stop };
      await sleep(200);
    }
    throw new StorybookError("Storybook was stopped while it started.");
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Ends a child that leads a process group, and everything that it started. */
export async function stopTree(
  child: ChildProcess,
  exited: Promise<string>,
): Promise<void> {
  const { pid } = child;
  if (pid === undefined) return;
  const signalTree = (name: NodeJS.Signals) => {
    try {
      process.kill(-pid, name);
    } catch {
      // Every process of the group has ended.
    }
  };
  if (process.platform === "win32") {
    if (child.exitCode === null)
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      }).on("error", () => child.kill());
    const isDone = await Promise.race([
      exited.then(() => true),
      sleep(5000, false, { ref: false }),
    ]);
    // taskkill can fail without an "error" event.
    if (!isDone) child.kill();
    return;
  }
  signalTree("SIGTERM");
  await Promise.race([exited, sleep(3000, undefined, { ref: false })]);
  // Also ends a process that outlived the first one.
  signalTree("SIGKILL");
  await exited;
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("The system gave no free port.")),
      );
    });
  });
}
