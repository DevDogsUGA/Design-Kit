/**
 * Runs the app's own Vite for the site preview. `design-kit review` starts this
 * program as a child, so the app's config, plugins and server code never run
 * inside the command.
 */
import { cpSync, existsSync, rmSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as Vite from "vite";
import { stopWithReview } from "../storybook/review-plugin";
import type { SiteFrameOptions } from "./site-frame";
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
}

const STOP_MS = 3000;

async function run({ appDir, port, folder, script, frame }: SiteServerOptions) {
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

  process.env.TSR_TMP_DIR = join(folder, "tanstack");
  process.env.MINIFLARE_CACHE_DIR = join(folder, "miniflare");
  keepLocalData(appDir, join(folder, "wrangler"));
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
      sitePlugin({ script, cacheDir: join(folder, "vite"), writes, frame }),
    ],
  });
  await server.listen();
}

/** Vite's bundle of the config imports packages by the address of their file. */
const CLOUDFLARE = "/node_modules/@cloudflare/vite-plugin/";
const WRAPPER = "design-kit-site:";

/**
 * Cloudflare's local databases are files, and another program writes them. So
 * the preview works on a copy from its start. A page shows the data that the
 * app has, and a form in the preview changes only the copy.
 */
function keepLocalData(appDir: string, folder: string) {
  function copyState(options: { persistState?: unknown } = {}) {
    const { persistState } = options;
    if (persistState === false) return options;
    const own =
      typeof persistState === "object" &&
      persistState !== null &&
      "path" in persistState
        ? String(persistState.path)
        : ".wrangler/state";
    rmSync(folder, { recursive: true, force: true });
    const from = resolve(appDir, own);
    if (existsSync(from))
      cpSync(from, folder, {
        recursive: true,
        // Traces of old requests, which no page reads.
        filter: (path) => basename(path) !== "observability",
      });
    return { ...options, persistState: { path: folder } };
  }
  Reflect.set(globalThis, Symbol.for(WRAPPER), copyState);
  registerHooks({
    resolve(specifier, context, next) {
      const found = next(specifier, context);
      const parent = context.parentURL ?? "";
      const isOutside =
        !parent.startsWith(WRAPPER) && !parent.includes(CLOUDFLARE);
      return found.url.includes(CLOUDFLARE) && isOutside
        ? {
            url: WRAPPER + encodeURIComponent(found.url),
            format: "module",
            shortCircuit: true,
          }
        : found;
    },
    load(url, context, next) {
      if (!url.startsWith(WRAPPER)) return next(url, context);
      const real = JSON.stringify(
        decodeURIComponent(url.slice(WRAPPER.length)),
      );
      return {
        format: "module",
        shortCircuit: true,
        source: `import * as real from ${real};
export * from ${real};
export const cloudflare = (options) =>
  real.cloudflare(globalThis[Symbol.for("${WRAPPER}")](options));`,
      };
    },
  });
}

const [, , options] = process.argv;
if (options)
  await run(JSON.parse(options)).catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
