/** A dev server of the app that runs as a child of `design-kit review`. */
import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const START_TIMEOUT_MS = 180_000;
const OUTPUT_LINES = 30;

export interface ChildServer {
  origin: string;
  /** Resolves with the last lines of output when the server stops by itself. */
  exited: Promise<string>;
  /** Resolves with the last lines of output when the server asks for a restart. */
  asked: Promise<string>;
  stop: () => Promise<void>;
}

/** Starts a Node program and waits until it answers on its port. */
export async function startChildServer({
  name,
  args,
  cwd,
  env,
  port,
  path,
  signal,
  check = (response) => response.ok,
  asksIn = () => false,
  fail,
}: {
  /** For the messages. */
  name: string;
  /** The program and its arguments. */
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  port: number;
  /** Path polled to check whether the server is ready. */
  path: string;
  signal: AbortSignal;
  /** Verifies that the HTTP answer came from this child server. */
  check?: (
    response: Response,
    output: () => string,
    signal: AbortSignal,
  ) => boolean | Promise<boolean>;
  /** True when the output asks for a restart. The server itself goes on. */
  asksIn?: (output: string) => boolean;
  /** Makes the error of a server that did not start. */
  fail: (message: string, reason: "failed" | "asked") => Error;
}): Promise<ChildServer> {
  const child = spawn(process.execPath, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
    // The server starts processes of its own. A group stops them together.
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  let output = "";
  let hasAsked = false;
  let tellAsked: (text: string) => void;
  const asked = new Promise<string>((resolve) => (tellAsked = resolve));
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-20_000);
      if (hasAsked || !asksIn(output)) return;
      hasAsked = true;
      tellAsked(lastLines());
    });
  const lastLines = () =>
    output.trim().split("\n").slice(-OUTPUT_LINES).join("\n");
  let done = false;
  const childExited = new AbortController();
  const exited = new Promise<string>((resolve) => {
    const finish = (text: string) => {
      done = true;
      childExited.abort();
      resolve(text);
    };
    child.once("error", (error) => finish(error.message));
    child.once("exit", () => {
      // What it started can outlive a crash, and nobody else would end it.
      signalGroup(child, "SIGKILL");
      finish(lastLines());
    });
  });
  const stop = () => stopTree(child, exited);

  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + START_TIMEOUT_MS;
  const waitSignal = AbortSignal.any([signal, childExited.signal]);
  try {
    while (!signal.aborted) {
      if (done) throw fail(`${name} did not start.\n${await exited}`, "failed");
      if (hasAsked) throw fail(await asked, "asked");
      if (Date.now() > deadline)
        throw fail(
          `${name} did not answer in ${START_TIMEOUT_MS / 1000} seconds.\n${lastLines()}`,
          "failed",
        );
      const attempt = AbortSignal.any([
        waitSignal,
        AbortSignal.timeout(30_000),
      ]);
      const answered = await Promise.race([
        exited.then(() => false),
        asked.then(() => false),
        fetch(origin + path, { signal: attempt })
          .then((response) => check(response, () => output, attempt))
          .catch(() => false),
      ]);
      if (answered && !waitSignal.aborted)
        return { origin, exited, asked, stop };
      if (!done && !hasAsked)
        await sleep(200, undefined, { signal: waitSignal }).catch(() => {});
    }
    throw fail(`${name} was stopped while it started.`, "failed");
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Reaches a child that leads a process group, and everything it started. */
function signalGroup({ pid }: ChildProcess, name: NodeJS.Signals): void {
  if (pid === undefined || process.platform === "win32") return;
  try {
    process.kill(-pid, name);
  } catch {
    // Every process of the group has ended.
  }
}

/** Ends a child that leads a process group, and everything that it started. */
export async function stopTree(
  child: ChildProcess,
  exited: Promise<string>,
): Promise<void> {
  const { pid } = child;
  if (pid === undefined) return;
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
  signalGroup(child, "SIGTERM");
  await Promise.race([exited, sleep(3000, undefined, { ref: false })]);
  // Also ends a process that outlived the first one.
  signalGroup(child, "SIGKILL");
  await exited;
}

export function findFreePort(): Promise<number> {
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
