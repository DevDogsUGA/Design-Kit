/**
 * Runs the app's own Vite for the site preview. `design-kit review` starts this
 * program as a child, so the app's config, plugins and server code never run
 * inside the command.
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type * as Vite from "vite";
import { stopWithReview } from "../storybook/review-plugin";
import { SiteStartError, wrapCloudflare } from "./site-cloudflare";
import type { SiteFrameOptions } from "./site-frame";
import { listenOnlyHere } from "./site-host";
import { sitePlugin } from "./site-plugin";
import { keepWritesOut } from "./site-writes";

/** The one argument of this program, as JSON. */
export interface SiteServerOptions {
  appDir: string;
  port: number;
  /** Private folder for caches and for what the app's tools write. */
  folder: string;
  /** Path of the built script for pages. */
  script: string;
  frame: SiteFrameOptions;
  /** `review.remoteBindings` of design-kit.json. */
  remoteBindings: boolean;
}

const STOP_MS = 3000;

async function run({
  appDir,
  port,
  folder,
  script,
  frame,
  remoteBindings,
}: SiteServerOptions) {
  let server: Vite.ViteDevServer | null = null;
  let isStopping = false;
  /** Also ends what the app's plugins started. This process leads the group. */
  async function stop() {
    if (isStopping) return;
    isStopping = true;
    setTimeout(end, STOP_MS).unref();
    await server?.close().catch(() => {});
    end();
  }
  function end() {
    try {
      // The app's tools delete their temporary files here. Wrangler has some in
      // the folder of the app, and the signal below would leave them.
      process.emit("exit", 0);
    } catch {
      // An error of a tool must not keep the others running.
    }
    if (process.platform !== "win32") {
      try {
        process.kill(-process.pid, "SIGKILL");
      } catch {
        // Nobody else is in the group, or this process leads none.
      }
    }
    process.exit(0);
  }
  process.once("SIGTERM", () => void stop());
  process.once("SIGINT", () => void stop());
  stopWithReview(() => void stop());

  // Before the config of the app runs, because it can start a server too.
  listenOnlyHere();
  process.env.TSR_TMP_DIR = join(folder, "tanstack");
  process.env.MINIFLARE_CACHE_DIR = join(folder, "miniflare");
  const { check } = wrapCloudflare({
    ...{ appDir, remoteBindings },
    folder: join(folder, "wrangler"),
  });
  const writes = keepWritesOut({
    appDir,
    folder: join(folder, "files"),
    // The watcher sees only the app's own files.
    onWrite(path) {
      const file = path.replaceAll("\\", "/");
      if (server?.moduleGraph.getModulesByFile(file)?.size)
        server.watcher.emit("change", path);
    },
  });
  const found = createRequire(join(appDir, "package.json")).resolve("vite");
  const vite: typeof Vite = await import(pathToFileURL(found).href);
  server = await vite.createServer({
    root: appDir,
    clearScreen: false,
    server: { host: "127.0.0.1", port, strictPort: true, open: false },
    plugins: [
      sitePlugin({
        ...{ script, writes, frame, check },
        cacheDir: join(folder, "vite"),
      }),
    ],
  });
  await server.listen();
}

const [, , options] = process.argv;
if (options)
  await run(JSON.parse(options)).catch((error: unknown) => {
    console.error(error instanceof SiteStartError ? error.message : error);
    process.exit(1);
  });
