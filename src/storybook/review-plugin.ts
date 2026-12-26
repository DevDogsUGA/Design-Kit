import type * as CoreServer from "storybook/internal/core-server";
import type { Plugin, ViteDevServer } from "vite";
import { APPROVALS_FOLDER, DESIGN_FILE_NAME } from "../review/contract";
import {
  type Edit,
  EDIT_EVENT,
  PAGE_ATTRIBUTE,
} from "../review/frame-messages";

/** `design-kit review` sets this variable when it starts Storybook. */
export const REVIEW_ORIGIN_VARIABLE = "DESIGN_KIT_REVIEW_ORIGIN";
/** The process id of `design-kit review`. */
export const REVIEW_PROCESS_VARIABLE = "DESIGN_KIT_REVIEW_PROCESS";
const PROCESS_CHECK_MS = 2000;

/**
 * `GET <path>?id=<component id>` returns the prop types that Storybook reads
 * from the component's source. A preview frame cannot ask for them, because
 * Storybook answers only its own page.
 */
export const REVIEW_PROPS_PATH = "/__design-kit/props";

const ENTRY = "@devdogsuga/design-kit/storybook/review-frame";
/**
 * Vite finds these only when a story asks for them. It then replaces its files,
 * and a preview that is loading fails.
 */
const LATE_ENTRIES = [
  "@devdogsuga/design-kit/storybook",
  "@devdogsuga/design-kit/storybook/next-link",
  "@devdogsuga/design-kit/storybook/next-navigation",
];
/**
 * The studio writes these files at every action. With Tailwind, a change to any
 * file in the app updates the styles, and Storybook then stops a story whose
 * play function still runs.
 */
const REVIEW_FILES = [
  "**/.design-kit/**",
  `**/${APPROVALS_FOLDER}/**`,
  `**/${DESIGN_FILE_NAME}`,
];
const MODULE = "virtual:design-kit-review";
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;

/**
 * Adds the review script to every preview page of a dev server. It never runs in
 * a build. The studio's origin comes from the server's environment, because a
 * page that embeds the preview could put any origin in its URL.
 */
export function reviewFramePlugin(origin: string): Plugin {
  if (!LOOPBACK.test(origin))
    throw new Error(
      `${REVIEW_ORIGIN_VARIABLE} must be a loopback origin, such as http://127.0.0.1:4173. It is "${origin}".`,
    );
  let openPage = () => 0;
  return {
    name: "design-kit:review-frame",
    apply: "serve",
    // The app's own Storybook can run at the same time. The two have different
    // dependencies, and in one cache folder each would delete the other's files.
    config: () => ({
      cacheDir: "node_modules/.cache/design-kit-review",
      optimizeDeps: { include: [ENTRY, ...LATE_ENTRIES] },
      server: { watch: { ignored: REVIEW_FILES } },
    }),
    configureServer: (server) => {
      const { middlewares } = server;
      stopWithReview();
      openPage = followEdits(server);
      middlewares.use(REVIEW_PROPS_PATH, (request, response) => {
        const { searchParams } = new URL(request.url ?? "", "http://localhost");
        void readProps(searchParams.get("id") ?? "").then(
          (argTypes) => sendJson(response, 200, { argTypes }),
          (error: unknown) =>
            sendJson(response, 500, {
              error: error instanceof Error ? error.message : String(error),
            }),
        );
      });
    },
    resolveId: (id) => (id === MODULE ? `\0${MODULE}` : undefined),
    load: (id) =>
      id === `\0${MODULE}`
        ? `import { startReviewFrame } from ${JSON.stringify(ENTRY)};\nstartReviewFrame(${JSON.stringify(origin)}, import.meta.hot);`
        : undefined,
    transformIndexHtml: () => [
      {
        tag: "script",
        attrs: { [PAGE_ATTRIBUTE]: String(openPage()) },
        // A browser remembers only 250 files, and the script needs them all.
        children: "performance.setResourceTimingBufferSize(100000)",
        injectTo: "head-prepend",
      },
      {
        tag: "script",
        attrs: { type: "module", src: `/@id/${MODULE}` },
        injectTo: "head",
      },
    ],
  };
}

/**
 * Makes every page show the code of its time, and tells the pages about edits.
 *
 * The studio can read an edit before Vite's watcher does. Vite would then give a
 * new page the old code. So Vite reads each file again whose time has changed,
 * before a page opens. The returned function does that, and numbers the pages.
 */
function followEdits(server: ViteDevServer): () => number {
  const fs = process.getBuiltinModule("node:fs");
  const { moduleGraph, watcher, ws } = server;
  const timeOf = (file: string) =>
    fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  /** The time of each file, and the first page that has its code. */
  const seen = new Map<string, { time: number; page: number }>();
  let page = 0;
  let openedAt = Date.now();

  watcher.on("all", (_event, path) => {
    const file = path.replaceAll("\\", "/");
    // Vite's own message does not say what changed. It names the story list for
    // a story file, and with Tailwind the styles for every file.
    const modules = [...(moduleGraph.getModulesByFile(file) ?? [])].flatMap(
      // The browser never loads a style sheet that another one imports.
      (module) =>
        file.endsWith(".css") ? [module, ...module.importers] : [module],
    );
    if (modules.length === 0) return;
    const known = seen.get(file);
    const edit: Edit = {
      urls: modules.map(({ url }) => url),
      page: known && known.time === timeOf(file) ? known.page : page + 1,
    };
    ws.send(EDIT_EVENT, edit);
  });
  return () => {
    page += 1;
    // The clock of a file system can be a little behind.
    const since = openedAt - 100;
    openedAt = Date.now();
    for (const file of moduleGraph.fileToModulesMap.keys()) {
      // A virtual file has a name that no file can have.
      if (file.includes("/node_modules/") || file.includes("\0")) continue;
      const time = timeOf(file);
      const known = seen.get(file);
      if (time === undefined || time === known?.time) continue;
      if (known || time > since) moduleGraph.onFileChange(file);
      seen.set(file, { time, page });
    }
    return page;
  };
}

/** The command cannot stop Storybook when something kills the command itself. */
function stopWithReview() {
  const review = Number(process.env[REVIEW_PROCESS_VARIABLE]);
  if (!Number.isInteger(review) || review <= 0) return;
  setInterval(() => {
    try {
      // Signal 0 only asks whether the process exists.
      process.kill(review, 0);
    } catch {
      process.kill(process.pid, "SIGTERM");
    }
  }, PROCESS_CHECK_MS).unref();
}

/**
 * Storybook's preview page also loads this file. A literal import would put
 * Storybook's server into the browser bundle.
 */
const load = (specifier: string): Promise<typeof CoreServer> =>
  import(/* @vite-ignore */ specifier);

async function readProps(id: string): Promise<unknown> {
  const { getService } = await load("storybook/internal/core-server");
  // Storybook may change an internal service in any release. The studio then
  // shows the error and edits only the props that the story sets.
  const service = getService("core/docgen", { internal: true });
  const docgen = await service.commands.extractDocgen({ id });
  return docgen?.argTypes ?? {};
}

/** The part of Node's response that this file uses. It cannot import `node:`. */
interface JsonResponse {
  statusCode: number;
  setHeader: (name: string, value: string) => unknown;
  end: (body: string) => unknown;
}

function sendJson(response: JsonResponse, status: number, body: unknown) {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}
