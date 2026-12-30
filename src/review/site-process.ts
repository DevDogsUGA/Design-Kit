/** The server of the site preview, seen from `design-kit review`. */
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { REVIEW_PROCESS_VARIABLE } from "../storybook/review-settings";
import { type ChildServer, startChildServer } from "./child-server";
import type { SiteState, ThemeSwitch } from "./site";
import { SITE_READY_PATH } from "./site-plugin";
import type { SiteServerOptions } from "./site-server";

type ProcessState = Omit<SiteState, "pages" | "status"> & {
  status: Exclude<SiteState["status"], "unavailable">;
};

export interface SiteProcess {
  /** Where the site is once it runs. It never changes. */
  origin: string;
  state: () => ProcessState;
  /** Does nothing while the site starts or runs. */
  start: () => void;
  stop: () => Promise<void>;
  /** Also gives the port back. */
  close: () => Promise<void>;
}

/**
 * The page of the studio names the origins that it may show, and it opens before
 * the site starts. So this keeps a port from the beginning.
 */
export async function createSiteProcess({
  appDir,
  studioOrigin,
  program,
  script,
  readTheme = () => null,
  allowsRemoteBindings = () => false,
}: {
  appDir: string;
  studioOrigin: string;
  /** Path of the built `site-server.ts`. */
  program: string;
  /** Path of the built `site-frame.ts`. */
  script: string;
  readTheme?: () => ThemeSwitch | null;
  /** Asked at each start, so an edit to design-kit.json counts at the next one. */
  allowsRemoteBindings?: () => boolean;
}): Promise<SiteProcess> {
  let held: Server | null = await holdPort(0);
  const address = held?.address();
  if (typeof address !== "object" || !address)
    throw new Error("The system gave no free port for the site preview.");
  const { port } = address;
  const origin = `http://127.0.0.1:${port}`;
  let state: ProcessState = {
    ...{ status: "off", origin: null, error: null },
  };
  let stopping = new AbortController();
  let run: Promise<ChildServer | null> = Promise.resolve(null);
  let isClosed = false;

  async function free() {
    const server = held;
    held = null;
    if (server) await new Promise((resolve) => server.close(resolve));
  }
  async function hold() {
    if (!isClosed) held ??= await holdPort(port);
  }
  async function launch(signal: AbortSignal): Promise<ChildServer | null> {
    try {
      const options: SiteServerOptions = {
        ...{ appDir, port, script },
        folder: join(appDir, "node_modules/.cache/design-kit-site"),
        frame: { origin: studioOrigin, theme: readTheme() },
        remoteBindings: allowsRemoteBindings(),
      };
      await free();
      const server = await startChildServer({
        name: "The app's Vite server",
        args: [program, JSON.stringify(options)],
        cwd: appDir,
        env: { [REVIEW_PROCESS_VARIABLE]: String(process.pid) },
        ...{ port, path: SITE_READY_PATH, signal },
        fail: (message) => new Error(message),
      });
      state = { status: "ready", origin, error: null };
      void server.exited.then(async (output) => {
        if (signal.aborted) return;
        await hold();
        state = {
          ...{ status: "failed", origin: null },
          error: `The app's Vite server stopped.\n${output}`,
        };
      });
      return server;
    } catch (error) {
      await hold();
      if (!signal.aborted)
        state = {
          ...{ status: "failed", origin: null },
          error: error instanceof Error ? error.message : String(error),
        };
      return null;
    }
  }
  async function stop() {
    stopping.abort();
    const server = await run;
    await server?.stop();
    await hold();
    state = { status: "off", origin: null, error: null };
  }
  return {
    origin,
    state: () => state,
    start() {
      if (isClosed || state.status === "starting" || state.status === "ready")
        return;
      state = { status: "starting", origin: null, error: null };
      stopping = new AbortController();
      run = launch(stopping.signal);
    },
    stop,
    async close() {
      isClosed = true;
      await stop();
      await free();
    },
  };
}

/** Null when another program has the port. */
function holdPort(port: number): Promise<Server | null> {
  return new Promise((resolve) => {
    // A program that finds the port must not wait for an answer.
    const server = createServer((socket) => socket.destroy());
    server.once("error", () => resolve(null));
    server.listen(port, "127.0.0.1", () => {
      server.unref();
      resolve(server);
    });
  });
}
