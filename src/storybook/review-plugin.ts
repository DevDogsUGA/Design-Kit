import type * as CoreServer from "storybook/internal/core-server";
import type { ModuleNode, Plugin, ViteDevServer } from "vite";
import { APPROVALS_FOLDER, DESIGN_FILE_NAME } from "../review/contract";
import {
  type Edit,
  EDIT_EVENT,
  PAGE_ATTRIBUTE,
} from "../review/frame-messages";
import { ADDRESS_SCRIPT, fixScripts } from "./frame-addresses";
import { STORAGE_SCRIPT } from "./frame-storage";

/** `design-kit review` sets this variable when it starts Storybook. */
export const REVIEW_ORIGIN_VARIABLE = "DESIGN_KIT_REVIEW_ORIGIN";
/** The process id of `design-kit review`. */
export const REVIEW_PROCESS_VARIABLE = "DESIGN_KIT_REVIEW_PROCESS";
/**
 * `design-kit bundle` sets this variable when it builds Storybook. It holds the
 * origin of the review page, or `OWN_ORIGIN`.
 */
export const BUNDLE_ORIGIN_VARIABLE = "DESIGN_KIT_BUNDLE_ORIGIN";
export const OWN_ORIGIN = "own";
/** The name of the `meta` tag in the preview page of a bundle. */
export const BUNDLE_META = "design-kit-bundle";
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
export const REVIEW_FILES = [
  "**/.design-kit/**",
  `**/${APPROVALS_FOLDER}/**`,
  `**/${DESIGN_FILE_NAME}`,
];
const MODULE = "virtual:design-kit-review";
const REACT_HOOK = "__REACT_DEVTOOLS_GLOBAL_HOOK__";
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
  let openPage = () => Promise.resolve(0);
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
    transformIndexHtml: async () => [
      {
        tag: "script",
        attrs: { [PAGE_ATTRIBUTE]: String(await openPage()) },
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
 * True for the origin of a web page, without a path or a slash at the end. A
 * star would match no page, because the script compares the whole text.
 */
export function isPageOrigin(value: string): boolean {
  if (!/^https?:\/\/[^*]+$/.test(value) || !URL.canParse(value)) return false;
  return new URL(value).origin === value;
}

/**
 * Adds the review script to the preview page of a build, for a review page that
 * `origin` names. `OWN_ORIGIN` stands for the origin that the preview itself is
 * on, which nobody knows during the build. A build has no server, so the script
 * gets no hot updates. The `meta` tag shows `design-kit bundle` that the app's
 * Storybook config used this plugin.
 */
export function bundleFramePlugin(origin: string): Plugin {
  if (origin !== OWN_ORIGIN && !isPageOrigin(origin))
    throw new Error(
      `${BUNDLE_ORIGIN_VARIABLE} must be "${OWN_ORIGIN}" or an origin, such as https://example.com. It is "${origin}".`,
    );
  const accepted =
    origin === OWN_ORIGIN ? "location.origin" : JSON.stringify(origin);
  return {
    name: "design-kit:bundle-frame",
    apply: "build",
    resolveId: (id) => (id === MODULE ? `\0${MODULE}` : undefined),
    load: (id) =>
      id === `\0${MODULE}`
        ? `import { startReviewFrame } from ${JSON.stringify(ENTRY)};\nstartReviewFrame(${accepted});`
        : undefined,
    transformIndexHtml: {
      // Vite looks for scripts to bundle after this step.
      order: "pre",
      handler: () => [
        {
          tag: "meta",
          attrs: { name: BUNDLE_META, content: origin },
          injectTo: "head",
        },
        { tag: "script", children: STORAGE_SCRIPT, injectTo: "head-prepend" },
        { tag: "script", children: ADDRESS_SCRIPT, injectTo: "head-prepend" },
        {
          // In a frame, Storybook copies this variable from the top page, also
          // when that page has none. React Grab then finds the name without a
          // value and stops the whole preview with an error.
          tag: "script",
          children: `if (!window.${REACT_HOOK}) delete window.${REACT_HOOK};`,
          injectTo: "head",
        },
        {
          tag: "script",
          attrs: { type: "module", src: MODULE },
          injectTo: "head",
        },
      ],
    },
  };
}

/** Vite first bundles the scripts that it can. The rest are files of the app. */
export function bundleScriptsPlugin(): Plugin {
  return {
    name: "design-kit:bundle-scripts",
    apply: "build",
    transformIndexHtml: { order: "post", handler: fixScripts },
  };
}

/**
 * Makes every page show the code of its time, and tells the pages about edits.
 *
 * The studio can read an edit before Vite's watcher does. Vite would then give a
 * new page the old code. So Vite reads each file again whose time has changed,
 * before a page opens. The returned function does that, and numbers the pages.
 *
 * A new file can also take over an import, as `card.ts` does from
 * `card/index.ts`. The importer did not change, so Vite keeps its old answer.
 * After every added or deleted file, Vite resolves all imports again.
 */
function followEdits(server: ViteDevServer): () => Promise<number> {
  const { readdirSync, statSync } = process.getBuiltinModule("node:fs");
  const { basename, dirname } = process.getBuiltinModule("node:path");
  const { moduleGraph, watcher, ws } = server;
  const timeOf = (path: string) =>
    statSync(path, { throwIfNoEntry: false })?.mtimeMs;
  /** Saving a file can change the time of its folder, but not the names in it. */
  function namesIn(folder: string): string {
    try {
      return readdirSync(folder).sort().join("\n");
    } catch {
      return "";
    }
  }
  /** Without virtual files, whose names no file can have. */
  const files = () =>
    [...moduleGraph.fileToModulesMap.keys()].filter(
      (file) => !file.includes("/node_modules/") && !file.includes("\0"),
    );
  /** `card.ts`, `card.web.js` and `card/index.ts` can answer the same import. */
  function importNameOf(file: string): string {
    const [name = ""] = basename(file).split(".");
    return name === "index" || name === "package"
      ? basename(dirname(file))
      : name;
  }
  /**
   * The time of each file and the names in each folder, and the first page that
   * has its code.
   */
  const seen = new Map<string, { stamp: number | string; page: number }>();
  let page = 0;
  let openedAt = Date.now();
  let resolved: Promise<void> = Promise.resolve();
  /** Vite's resolver has a cache of its own, and only this event empties it. */
  async function resolveAgain(paths: readonly string[]) {
    const { client } = server.environments;
    try {
      for (const path of paths)
        await client.pluginContainer.watchChange(path, { event: "update" });
    } catch (error) {
      // A plugin of the app failed. The page can still open.
      server.config.logger.error(String(error));
    }
    moduleGraph.invalidateAll();
  }
  function firstPageWith(path: string, stamp: number | string | undefined) {
    const known = seen.get(path);
    return known && known.stamp === stamp ? known.page : page + 1;
  }

  /** Modules that lost an import to a new file, after Vite resolved it again. */
  async function lostImport(module: ModuleNode, before: readonly ModuleNode[]) {
    for (const importer of before) {
      // A virtual file names its imports in full, so no new file answers them.
      if (/^(\0|virtual:)/.test(importer.id ?? "\0")) continue;
      try {
        await server.transformRequest(importer.url);
        const now = [...importer.importedModules];
        if (!now.some(({ url }) => url === module.url)) return true;
      } catch {
        // The importer has an error, so nobody knows what it imports.
        return true;
      }
    }
    // A page from before the last look can still have it.
    return before.length === 0;
  }

  watcher.on("all", (event, path) => {
    const file = path.replaceAll("\\", "/");
    if (file.includes("/node_modules/")) return;
    const modulesOf = (name: string) => [
      ...(moduleGraph.getModulesByFile(name) ?? []),
    ];
    const folder = dirname(file);
    const pages: number[] = [];
    if (event !== "change") pages.push(firstPageWith(folder, namesIn(folder)));
    // Vite can also see a saved file as deleted and added.
    if (event === "change" || (event === "add" && seen.has(file)))
      pages.push(firstPageWith(file, timeOf(file)));
    // Vite's own message does not say what changed. It names the story list for
    // a story file, and with Tailwind the styles for every file.
    function tell(changed: readonly ModuleNode[]) {
      if (changed.length === 0) return;
      const urls = changed
        // The browser never loads a style sheet that another one imports.
        .flatMap((module) =>
          module.file?.endsWith(".css")
            ? [module, ...module.importers]
            : [module],
        )
        .map(({ url }) => url);
      const edit: Edit = { urls, page: Math.max(...pages) };
      ws.send(EDIT_EVENT, edit);
    }
    if (event !== "add") {
      tell(modulesOf(file));
      if (event === "unlink")
        resolved = resolved.then(() => resolveAgain([folder]));
      return;
    }
    const own = modulesOf(file);
    const rivals = files()
      .filter((name) => name !== file)
      .filter((name) => importNameOf(name) === importNameOf(file))
      .flatMap(modulesOf)
      .map((module) => ({ module, before: [...module.importers] }));
    resolved = resolved.then(async () => {
      await resolveAgain([folder]);
      const lost = [...own];
      for (const { module, before } of rivals)
        if (await lostImport(module, before)) lost.push(module);
      tell(lost);
    });
  });
  return async () => {
    page += 1;
    const number = page;
    // The clock of a file system can be a little behind.
    const since = openedAt - 100;
    openedAt = Date.now();
    /** True when the file or folder changed after the page before this one. */
    function isNew(path: string, stamp: number | string | undefined): boolean {
      const known = seen.get(path);
      if (stamp === undefined || stamp === known?.stamp) return false;
      const isChange = known !== undefined || (timeOf(path) ?? 0) > since;
      // Otherwise the page before this one loaded it, in the same state.
      seen.set(path, { stamp, page: isChange ? page : page - 1 });
      return isChange;
    }
    const folders = new Set<string>();
    for (const file of files()) {
      if (isNew(file, timeOf(file))) moduleGraph.onFileChange(file);
      const folder = dirname(file);
      // `card.ts` is one folder above `card/index.ts`.
      folders.add(folder).add(dirname(folder));
    }
    // Every folder needs its look, so this does not stop at the first one.
    const changed = [...folders].filter((path) => isNew(path, namesIn(path)));
    if (changed.length > 0)
      resolved = resolved.then(() => resolveAgain(changed));
    await resolved;
    return number;
  };
}

/**
 * The command cannot stop Storybook, or the server of the site preview, when
 * something kills the command itself.
 */
export function stopWithReview(
  stop: () => void = () => process.kill(process.pid, "SIGTERM"),
) {
  const review = Number(process.env[REVIEW_PROCESS_VARIABLE]);
  if (!Number.isInteger(review) || review <= 0) return;
  setInterval(() => {
    try {
      // Signal 0 only asks whether the process exists.
      process.kill(review, 0);
    } catch {
      stop();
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
