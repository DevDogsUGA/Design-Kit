/**
 * `/storybook/preset`: a Storybook addon that adds the review script to every
 * preview of `design-kit review` and `design-kit bundle`. It uses only the hooks
 * of Storybook, and Storybook loads it only in Node. In any other Storybook, and
 * in story tests, it does nothing.
 */
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { InlineConfig } from "vite";
import { readDesignKitConfig } from "../core/config";
import { sha256 } from "../core/files";
import { packageRoot } from "../core/package-root";
import {
  EDIT_EVENT,
  EDITS_PATH,
  PAGE_ATTRIBUTE,
  PREVIEW_FILES_PATH,
} from "../review/frame-messages";
import { parsePageLoads } from "../review/preview-report";
import { stopWithReview } from "../review/stop-with-review";
import {
  BUNDLE_META,
  BUNDLE_ORIGIN_VARIABLE,
  isPageOrigin,
  OWN_ORIGIN,
  REVIEW_CACHE,
  REVIEW_FORCE_PACKAGES,
  REVIEW_ORIGIN_VARIABLE,
  REVIEW_PROPS_PATH,
  REVIEW_TOKEN_HEADER,
  REVIEW_TOKEN_VARIABLE,
} from "../storybook/review-settings";
import {
  createEdits,
  createSettingsCheck,
  snapshotPaths,
  type Edits,
} from "./edits";
import { createInstalledPackages } from "./installed";
import { createLoadedFiles, type LoadedFiles } from "./loaded";
import {
  type Alias,
  createPreviewFiles,
  isOwnFile,
  readBytes,
  readText,
  type PreviewFiles,
} from "./preview-files";
import { listExtensions } from "../review/takeover";

const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;
const FOLDER = "design-kit-preview";
/** In a request of the addon itself, which is no request of a preview. */
const OWN_HEADER = "x-design-kit";
const REACT_HOOK = "__REACT_DEVTOOLS_GLOBAL_HOOK__";
/** Maximum time to wait for the builder to expose its change detection adapter. */
const ADAPTER_TIMEOUT_MS = 30_000;
/** An open preview must not keep a package for long after an install. */
const PACKAGES_MS = 1000;
/** Characters in the list of one page. A page with 10,000 files stays below. */
const MAX_LOADS = 2_000_000;

type Use =
  | { kind: "none" }
  /** The studio's origin comes from the environment of the server, because a page
      that embeds the preview could put any origin in its URL. */
  | { kind: "review"; origin: string }
  /** `OWN_ORIGIN` stands for the origin that the preview itself is on, which
      nobody knows during the build. */
  | { kind: "bundle"; origin: string };

function readUse(): Use {
  const review = process.env[REVIEW_ORIGIN_VARIABLE];
  const bundle = process.env[BUNDLE_ORIGIN_VARIABLE];
  // Story tests can start from the studio's Storybook, and they need its stories
  // without the script.
  if (process.env.VITEST) return { kind: "none" };
  if (review) {
    if (!LOOPBACK.test(review))
      throw new Error(
        `${REVIEW_ORIGIN_VARIABLE} must be a loopback origin, such as http://127.0.0.1:4173. It is "${review}".`,
      );
    return { kind: "review", origin: review };
  }
  if (!bundle) return { kind: "none" };
  if (bundle !== OWN_ORIGIN && !isPageOrigin(bundle))
    throw new Error(
      `${BUNDLE_ORIGIN_VARIABLE} must be "${OWN_ORIGIN}" or an origin, such as https://example.com. It is "${bundle}".`,
    );
  return { kind: "bundle", origin: bundle };
}

/** The parts of Storybook's options, server and channel that this file uses. */
interface PresetOptions {
  port?: number;
  presets: { apply: (name: string, value?: unknown) => Promise<unknown> };
}
interface Request extends AsyncIterable<unknown> {
  method?: string | undefined;
  url?: string | undefined;
  headers: Record<string, string | string[] | undefined>;
}
interface Response {
  statusCode: number;
  setHeader: (name: string, value: string) => unknown;
  end: (body: string) => unknown;
}
type Handler = (request: Request, response: Response, next: () => void) => void;
interface Server {
  use: (handler: Handler) => unknown;
  /** The HTTP server. Nothing of the addon may outlive it. */
  server?: { once: (event: "close", listener: () => void) => unknown };
}
interface Channel {
  emit: (event: string, data: unknown) => void;
}
interface Adapter {
  getResolveConfig: () => Promise<{ projectRoot?: string; alias?: unknown }>;
  onFileChange: (
    listen: (event: {
      kind: "add" | "change" | "unlink";
      path: string;
    }) => void,
  ) => unknown;
}

let channel: Channel | null = null;
let extensions = listExtensions();
let prepare: ReturnType<typeof preparePackages> | null = null;
let following: Promise<{
  edits: Edits;
  files: PreviewFiles;
  loaded: LoadedFiles;
}> | null = null;

export function experimental_serverChannel(own: Channel): Channel {
  channel = own;
  return own;
}

/** Asks Vite to prepare packages again when this review needs a new copy. */
export function viteFinal(config: InlineConfig): InlineConfig {
  if (readUse().kind !== "review") return config;
  extensions = listExtensions(config.resolve?.extensions);
  return prepare?.force ? { ...config, forceOptimizeDeps: true } : config;
}

function preparePackages(root: string) {
  const installed = createInstalledPackages({ root });
  const file = join(root, REVIEW_CACHE, "package-stamps");
  const fingerprint = installed.fingerprint();
  const force =
    process.env[REVIEW_FORCE_PACKAGES] === "1" ||
    readText(file) !== fingerprint;
  let saved = !force;
  return {
    force,
    installed,
    ready() {
      if (
        saved ||
        installed.look().kind !== "same" ||
        installed.fingerprint() !== fingerprint
      )
        return;
      saved = true;
      try {
        mkdirSync(dirname(file), { recursive: true });
        const temp = `${file}.${randomUUID()}`;
        writeFileSync(temp, fingerprint);
        renameSync(temp, file);
      } catch {
        console.warn(
          "Design-Kit could not save the stamps of the installed packages.",
        );
      }
    },
  };
}

/** Storybook serves this folder, and copies it into a build. */
export const staticDirs = (dirs: unknown[] = []): unknown[] =>
  readUse().kind === "none"
    ? dirs
    : [
        ...dirs,
        { from: join(packageRoot(), "dist/preview"), to: `/${FOLDER}` },
      ];

/**
 * Storybook calls this for every preview page. `head` has Storybook's own start
 * and the app's `preview-head.html`. Builders put the result into the page with
 * `String.replace`, so it must not contain `$&` or a similar text. That is why
 * the scripts are files.
 */
export async function previewHead(
  head: string | undefined,
): Promise<string | undefined> {
  const use = readUse();
  if (use.kind === "none") return head;
  // It runs after the page is read, and before every module of the page.
  const frame = `<script defer vite-ignore src="./${FOLDER}/frame.iife.js" data-origin="${escapeText(use.origin)}"></script>`;
  if (use.kind === "review") {
    const page = await (await following)?.edits.open();
    if (page !== null) prepare?.ready();
    return `<script>performance.setResourceTimingBufferSize(100000)</script>\n${head ?? ""}\n${frame.replace(" src=", ` ${PAGE_ATTRIBUTE}="${page ?? 0}" src=`)}`;
  }
  return [
    `<meta name="${BUNDLE_META}" content="${escapeText(use.origin)}">`,
    `<script vite-ignore src="./${FOLDER}/early.iife.js"></script>`,
    head ?? "",
    // In a frame, Storybook copies this variable from the top page, also when that
    // page has none. React Grab then finds the name without a value and stops the
    // whole preview with an error.
    `<script>if (!window.${REACT_HOOK}) delete window.${REACT_HOOK};</script>`,
    frame,
  ].join("\n");
}

/** A host name can contain `$` and `&`. */
const escapeText = (text: string): string =>
  text.replace(/[$&"'<>]/g, (one) => `&#${one.charCodeAt(0)};`);

export function experimental_devServer(
  app: Server,
  options: PresetOptions,
): Server {
  if (readUse().kind !== "review") return app;
  const closing = new AbortController();
  app.server?.once("close", () => closing.abort());
  closing.signal.addEventListener("abort", stopWithReview());
  const root = process.cwd();
  const start = snapshotPaths(root, performance.timeOrigin);
  const packages = preparePackages(root);
  prepare = packages;
  following = followEdits(
    options,
    packages.installed,
    createSettingsCheck(root),
    start,
    closing.signal,
  );
  let found: Awaited<typeof following> | null = null;
  following.then(
    (now) => (found = now),
    // `EDITS_PATH` gives this error to `design-kit review`, which then stops.
    (error: unknown) => {
      if (closing.signal.aborted) return;
      console.error("The previews of design-kit review do not work.", error);
    },
  );
  const token = process.env[REVIEW_TOKEN_VARIABLE];
  app.use((request, response, next) => {
    if (token) response.setHeader(REVIEW_TOKEN_HEADER, token);
    const { pathname, searchParams } = new URL(
      request.url ?? "",
      "http://localhost",
    );
    if (pathname === REVIEW_PROPS_PATH) {
      void readProps(searchParams.get("id") ?? "").then(
        (argTypes) => sendJson(response, 200, { argTypes }),
        (error: unknown) =>
          sendJson(response, 500, {
            error: error instanceof Error ? error.message : String(error),
          }),
      );
      return;
    }
    if (pathname === PREVIEW_FILES_PATH) {
      void answerFiles(request, following).then(
        ({ status, body }) => sendJson(response, status, body),
        (error: unknown) =>
          sendJson(response, 500, {
            error: error instanceof Error ? error.message : String(error),
          }),
      );
      return;
    }
    if (pathname === EDITS_PATH) {
      const since = Number(searchParams.get("since"));
      void following?.then(
        ({ edits }) => {
          packages.ready();
          sendJson(response, 200, { edits: edits.since(since) });
        },
        (error: unknown) =>
          sendJson(response, 500, {
            error: error instanceof Error ? error.message : String(error),
          }),
      );
      return;
    }
    if (request.headers[OWN_HEADER] === undefined) {
      found?.files.note(request.url ?? "");
      found?.loaded.ask(request.url ?? "");
    }
    next();
  });
  return app;
}

/** `GET` is a question of the review server. A preview page sends `POST`. */
async function answerFiles(
  request: Request,
  following: Promise<{ loaded: LoadedFiles }> | null,
): Promise<{ status: number; body: unknown }> {
  if (!following) return { status: 503, body: { error: "No previews." } };
  const { loaded } = await following;
  if (request.method !== "POST")
    return { status: 200, body: loaded.report(extensions) };
  // A page of another site cannot send this type without a question before it.
  if (request.headers["content-type"] !== "application/json")
    return { status: 415, body: { error: "Send application/json." } };
  let text = "";
  for await (const chunk of request) {
    text += String(chunk);
    if (text.length > MAX_LOADS)
      return { status: 413, body: { error: "The list is too long." } };
  }
  const loads = parsePageLoads(parseJson(text));
  if (!loads) return { status: 400, body: { error: "This is no list." } };
  loaded.name(loads);
  return { status: 200, body: {} };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function followEdits(
  options: PresetOptions,
  installed: ReturnType<typeof createInstalledPackages>,
  settings: ReturnType<typeof createSettingsCheck>,
  start: ReturnType<typeof snapshotPaths>,
  signal: AbortSignal,
) {
  const adapter = await findAdapter(options, { signal });
  const { projectRoot, alias } = await adapter.getResolveConfig();
  const root = projectRoot ?? process.cwd();
  const aliases = Array.isArray(alias) ? alias.filter(isAlias) : [];
  const files = createPreviewFiles(root, () => aliases);
  const loaded = createLoadedFiles(root, files);
  const separateFolders = readSeparateFolders(root);
  const edits = createEdits({
    ...{ root, files, separateFolders, installed, settings, start },
    extensions: () => extensions,
    tell: (edit) => channel?.emit(EDIT_EVENT, edit),
    async ask(address, signal) {
      try {
        const response = await fetch(
          `http://127.0.0.1:${options.port}${address}`,
          {
            headers: { [OWN_HEADER]: "1" },
            signal,
          },
        );
        if (response.ok) return await response.text();
        const { status } = response;
        await response.body?.cancel();
        return { status };
      } catch {
        return null;
      }
    },
    restart(reason, because, file, related) {
      const paths = related ?? (file === undefined ? [] : [file]);
      const state =
        paths.length === 0
          ? ""
          : sha256(
              JSON.stringify(
                paths.toSorted().map((path) => {
                  const bytes = readBytes(resolve(root, path));
                  return [path, bytes === null ? null : sha256(bytes)];
                }),
              ),
            );
      // The addon never ends Storybook. Without `design-kit review`, nobody
      // would start it again.
      console.log(`Storybook has to start again. ${reason}`);
      console.log(
        `Design-Kit restart: ${JSON.stringify({ kind: because, file: file ?? null, state })}`,
      );
    },
  });
  adapter.onFileChange(({ kind, path }) => {
    if (isOwnFile(path)) return;
    loaded.watch({ kind, file: path, at: Date.now() });
    edits.report(kind, path);
  });
  if (signal.aborted) edits.stop();
  else {
    const timer = setInterval(edits.lookAtPackages, PACKAGES_MS).unref();
    signal.addEventListener("abort", () => {
      clearInterval(timer);
      edits.stop();
    });
  }
  return { edits, files, loaded };
}

const isAlias = (value: unknown): value is Alias =>
  isRecord(value) &&
  (typeof value.find === "string" || value.find instanceof RegExp) &&
  typeof value.replacement === "string";

/** The builder has its adapter only after it has started. */
export async function findAdapter(
  { presets }: PresetOptions,
  {
    timeoutMs = ADAPTER_TIMEOUT_MS,
    appDir = process.cwd(),
    signal,
  }: { timeoutMs?: number; appDir?: string; signal?: AbortSignal } = {},
): Promise<Adapter> {
  const core = await presets.apply("core", {});
  const builder = isRecord(core) ? core.builder : null;
  const name = isRecord(builder) ? builder.name : builder;
  if (typeof name !== "string") throw new Error("Storybook has no builder.");
  const module: unknown = await import(addressOfBuilder(name, appDir));
  if (!isRecord(module) || typeof module.changeDetectionAdapter !== "function")
    throw new Error(`${name} does not report edits.`);
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  for (;;) {
    try {
      const adapter: unknown = module.changeDetectionAdapter();
      if (isAdapter(adapter)) return adapter;
      if (adapter !== null && adapter !== undefined)
        throw new Error(
          `${name} returned an unsupported changeDetectionAdapter.`,
        );
    } catch (error: unknown) {
      if (
        error instanceof Error &&
        error.message.includes("unsupported changeDetectionAdapter")
      )
        throw error;
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() >= deadline)
      throw new Error(
        `${name} did not start its changeDetectionAdapter in ${timeoutMs / 1000} seconds${lastError ? `: ${lastError}` : "."}`,
      );
    await sleep(20, undefined, { signal });
  }
}

const isAdapter = (value: unknown): value is Adapter =>
  isRecord(value) &&
  typeof value.getResolveConfig === "function" &&
  typeof value.onFileChange === "function";

/** Storybook takes an address, a name, or the path of a file or a folder. */
export function addressOfBuilder(
  name: string,
  appDir: string = process.cwd(),
): string {
  if (name.startsWith("file://")) return name;
  if (!isAbsolute(name)) {
    try {
      const file = createRequire(join(appDir, "package.json")).resolve(name);
      return pathToFileURL(file).href;
    } catch {
      return name;
    }
  }
  const manifest = join(name, "package.json");
  if (!existsSync(manifest)) return pathToFileURL(name).href;
  const content: unknown = JSON.parse(readFileSync(manifest, "utf8"));
  if (!isRecord(content) || typeof content.name !== "string")
    throw new Error(`${manifest} has no name.`);
  const file = createRequire(manifest).resolve(content.name);
  return pathToFileURL(file).href;
}

async function readProps(id: string): Promise<unknown> {
  const { getService } = await import("storybook/internal/core-server");
  // Storybook may change an internal service in any release. The studio then
  // shows the error and edits only the props that the story sets.
  const service = getService("core/docgen", { internal: true });
  const docgen = await service.commands.extractDocgen({ id });
  return docgen?.argTypes ?? {};
}

function readSeparateFolders(
  root: string,
): readonly (readonly [string, string])[] {
  try {
    const { paths } = readDesignKitConfig(root);
    return [[paths.draft, paths.ui]];
  } catch {
    return [];
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendJson(response: Response, status: number, body: unknown) {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}
