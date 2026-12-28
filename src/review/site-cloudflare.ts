/**
 * What the site preview changes in Cloudflare's dev tools. Their local databases
 * are files, and another program writes them. So the preview works on a copy
 * from its start. A page shows the data that the app has, and a form in the
 * preview changes only the copy.
 *
 * A remote binding reaches the real service instead, so it is off until
 * `review.remoteBindings` in design-kit.json turns it on.
 */
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "jsonc-parser";

export interface CloudflareTools {
  /**
   * Throws when a remote binding of the app may still be on. It gets the plugins
   * of the app after Vite has read the config, and before one of them starts.
   */
  check: (plugins: readonly { name: string }[]) => void;
}

/** The message is for the reviewer, so nobody needs the stack. */
export class RemoteBindingsError extends Error {
  override name = "RemoteBindingsError";
}

type Options = Readonly<Record<string, unknown>>;

/** Vite's bundle of the config imports packages by the address of their file. */
const VITE_PLUGIN = "/node_modules/@cloudflare/vite-plugin/";
const WRANGLER = "/node_modules/wrangler/";
const WRANGLER_ENTRY = `${WRANGLER}wrangler-dist/cli.js`;
const WRAPPER = "design-kit-site:";
/**
 * Wrangler sends each call of Cloudflare's API to the address in its variable,
 * also in the programs that a plugin starts. Up to at least 4.40 it calls the
 * API for `ai` with remote bindings off. Before such a call it can renew the
 * sign-in of the person at a second address, and first it asks the host of that
 * one whether it needs a login. Nothing connects to port 1.
 */
const NO_HOST = "127.0.0.1:1";
const NO_API = `http://${NO_HOST}/remote-bindings-are-off`;

export function wrapCloudflare({
  appDir,
  folder,
  remoteBindings,
}: {
  appDir: string;
  /** Holds the copy of the local data. A file for wrangler is beside it. */
  folder: string;
  /** True leaves the remote bindings as the app has them. */
  remoteBindings: boolean;
}): CloudflareTools {
  if (!remoteBindings) {
    process.env.CLOUDFLARE_API_BASE_URL = NO_API;
    process.env.WRANGLER_TOKEN_URL = NO_API;
    process.env.WRANGLER_AUTH_DOMAIN = NO_HOST;
  }
  let isReached = false;
  function limit(options: Options): Options {
    isReached = true;
    return remoteBindings ? options : withoutRemoteBindings(options);
  }
  /** By the address of the file. Every way to import it gets one object. */
  const wranglers = new Map<string, Options>();
  const wrappers = new Map<string, string>();
  const change = {
    wranglers,
    cloudflare: (options: Options = {}) =>
      copyState(appDir, folder, limit(options)),
    wrangler: ({ getPlatformProxy, ...real }: Options): Options => ({
      ...real,
      ...(remoteBindings ? {} : withoutRemoteWorkers(real)),
      ...(isCall(getPlatformProxy) && {
        getPlatformProxy: (options: Options = {}) =>
          getPlatformProxy(limit(options)),
      }),
    }),
  };
  Reflect.set(globalThis, Symbol.for(WRAPPER), change);
  const shared = `globalThis[Symbol.for("${WRAPPER}")]`;

  /**
   * Writes the module that stands in for wrangler, and returns its address. It
   * is CommonJS like wrangler, because in Node 22.20 a CommonJS file that a
   * module imports can `require` nothing else. It is a file, because Node 26
   * looks for a CommonJS module on the disk.
   */
  function wrapWrangler(found: string): string {
    const known = wrappers.get(found);
    if (known !== undefined) return known;
    const all = change.wrangler(createRequire(found)(fileURLToPath(found)));
    wranglers.set(found, all);
    const names = ["getPlatformProxy", ...SESSIONS, ...STARTERS];
    const lines = [...new Set([...names, ...Object.keys(all)])].map(
      // Node finds the names for `import` in the text, and runs none of these.
      (name) => `0 && (exports[${JSON.stringify(name)}] = 0);`,
    );
    const place = `${shared}.wranglers.get(${JSON.stringify(found)})`;
    // `copyState` empties the folder itself.
    mkdirSync(dirname(folder), { recursive: true });
    const id = createHash("sha256").update(found).digest("hex").slice(0, 16);
    const file = join(
      realpathSync.native(dirname(folder)),
      `${basename(folder)}-${id}.cjs`,
    );
    writeFileSync(file, [...lines, `module.exports = ${place};\n`].join("\n"));
    const url = pathToFileURL(file).href;
    wrappers.set(found, url);
    return url;
  }

  registerHooks({
    resolve(specifier, context, next) {
      const found = next(specifier, context);
      const parent = context.parentURL ?? "";
      const isOutside = ![WRAPPER, VITE_PLUGIN, WRANGLER].some((part) =>
        parent.includes(part),
      );
      if (!isOutside) return found;
      if (found.url.endsWith(WRANGLER_ENTRY))
        return {
          url: wrapWrangler(found.url),
          format: "commonjs",
          shortCircuit: true,
        };
      return found.url.includes(VITE_PLUGIN)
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
  real.cloudflare(${shared}.cloudflare(options));`,
      };
    },
  });
  return {
    check(plugins) {
      if (remoteBindings || isReached) return;
      // A program or a thread that a plugin starts loads Cloudflare's tools
      // without the wrapper, and nothing here shows whether one does.
      const found = findRemoteBindings(appDir);
      const isHidden = plugins.some(
        ({ name }) => name === "vite-plugin-cloudflare",
      );
      if (found.length > 0 || isHidden)
        throw new RemoteBindingsError(messageFor(found));
    },
  };
}

/** Old versions of both tools read the option in `experimental`. */
function withoutRemoteBindings(options: Options): Options {
  const { experimental } = options;
  return {
    ...options,
    remoteBindings: false,
    experimental: {
      ...(isRecord(experimental) ? experimental : {}),
      remoteBindings: false,
    },
  };
}

/** They connect to the real services, under their names in each version. */
const SESSIONS = [
  ...["startRemoteProxySession", "maybeStartOrUpdateRemoteProxySession"],
  "experimental_startRemoteProxySession",
  "experimental_maybeStartOrUpdateRemoteProxySession",
  "experimental_startMixedModeSession",
];
/** They can start a Worker, some of them through a command of wrangler. */
const STARTERS = [
  ...["unstable_DevEnv", "unstable_startWorker", "unstable_dev"],
  ...["createTestHarness", "runCfWranglerDev"],
  "experimental_getWranglerCommands",
];

/**
 * The functions of wrangler that reach a remote binding, without it. The config
 * of a Worker can have any name, so nothing here reads it.
 */
function withoutRemoteWorkers(wrangler: Options): Options {
  const refused = keepWorkersLocal(wrangler.unstable_DevEnv)
    ? SESSIONS
    : [...SESSIONS, ...STARTERS];
  return Object.fromEntries(
    refused
      .filter((name) => isCall(wrangler[name]))
      .map((name) => [
        name,
        // Wrangler answers the same when no binding is remote.
        /maybeStart/i.test(name)
          ? () => Promise.resolve(null)
          : function refuse() {
              throw new RemoteBindingsError(messageForStart(name));
            },
      ]),
  );
}

/**
 * Every way to start a Worker gives its options to one object of a `DevEnv`,
 * also inside wrangler. This changes the class of that object. False means that
 * this version of wrangler works in another way.
 */
function keepWorkersLocal(DevEnv: unknown): boolean {
  if (!isCall(DevEnv)) return false;
  let prototype: unknown;
  try {
    const { config }: Options = Reflect.construct(DevEnv, []);
    prototype = isRecord(config) ? Object.getPrototypeOf(config) : null;
  } catch {
    return false;
  }
  if (!isRecord(prototype)) return false;
  const { set, patch } = prototype;
  if (!isCall(set) || !isCall(patch)) return false;
  prototype.set = function (this: unknown, input: Options, ...rest: unknown[]) {
    return Reflect.apply(set, this, [withLocalDev(input), ...rest]);
  };
  // It keeps the old `dev` unless the change has one.
  prototype.patch = function (this: unknown, input: Options) {
    return Reflect.apply(patch, this, [
      "dev" in input ? withLocalDev(input) : input,
    ]);
  };
  return true;
}

/** Old versions of wrangler have other names for the setting. */
function withLocalDev(input: Options): Options {
  return {
    ...input,
    dev: {
      ...(isRecord(input.dev) ? input.dev : {}),
      ...{ remote: false, experimentalRemoteBindings: false },
      ...{ experimentalMixedMode: false, bindVectorizeToProd: false },
      imagesLocalMode: true,
    },
  };
}

function copyState(appDir: string, folder: string, options: Options): Options {
  const { persistState } = options;
  if (persistState === false) return options;
  const own =
    isRecord(persistState) && "path" in persistState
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

export interface RemoteBinding {
  name: string;
  /** The keys that lead to it, such as `queues.producers`. */
  section: string;
  /** Path of the config file. */
  file: string;
}

/** In the order of wrangler. */
const CONFIG_FILES = ["wrangler.json", "wrangler.jsonc", "wrangler.toml"];
/** Cloudflare has no local form of these, so they are remote without a word. */
const ALWAYS_REMOTE = [
  ...["ai", "ai_search", "ai_search_namespaces", "agent_memory", "artifacts"],
  ...["media", "vpc_networks", "vpc_services"],
];
/** `vars` holds any data, and no dev server reads `previews`. */
const OTHER_SECTIONS = ["vars", "define", "previews"];

/**
 * The remote bindings in the wrangler config of the app, in every environment.
 * Wrangler also finds a config in a folder above the app.
 */
export function findRemoteBindings(appDir: string): RemoteBinding[] {
  let folder = resolve(appDir);
  for (;;) {
    const file = CONFIG_FILES.map((name) => join(folder, name)).find((path) =>
      existsSync(path),
    );
    if (file) {
      const text = readFileSync(file, "utf8");
      const found = file.endsWith(".toml")
        ? readToml(text)
        : readJson(parse(text, [], { allowTrailingComma: true }), []);
      return found.map((binding) => ({ ...binding, file }));
    }
    if (dirname(folder) === folder) return [];
    folder = dirname(folder);
  }
}

type FoundBinding = Omit<RemoteBinding, "file">;

function readJson(value: unknown, path: readonly string[]): FoundBinding[] {
  if (Array.isArray(value))
    return value.flatMap((entry: unknown) => readJson(entry, path));
  if (!isRecord(value)) return [];
  const { binding, name, remote } = value;
  const section = path.join(".");
  const label = [binding, name, section].find(
    (text) => typeof text === "string",
  );
  return [
    ...(isRemote(section, remote) ? [{ name: String(label), section }] : []),
    ...Object.entries(value).flatMap(([key, child]) =>
      OTHER_SECTIONS.includes(key) ? [] : readJson(child, [...path, key]),
    ),
  ];
}

/**
 * Reads only what names a remote binding, because the kit has no parser for
 * TOML. A binding is a table of its own, or one between braces.
 */
function readToml(text: string): FoundBinding[] {
  return text
    .replace(/^[ \t]*#.*$/gm, "")
    .split(/^(?=[ \t]*\[)/m)
    .flatMap((block) => {
      const header = /^\s*\[+\s*([^\]]+?)\s*\]/.exec(block)?.[1] ?? "";
      if (header.split(".").some((key) => OTHER_SECTIONS.includes(key)))
        return [];
      const inline = /([\w.-]+)\s*=\s*(\[\s*\{[^\]]*\]|\{[^}]*\})/g;
      const tables = [...block.matchAll(inline)]
        .filter(([, key = ""]) => !OTHER_SECTIONS.includes(key))
        .flatMap(([, key = "", value = ""]) =>
          [...value.matchAll(/\{[^}]*\}/g)].map(([table]) => ({
            section: header ? `${header}.${key}` : key,
            table,
          })),
        );
      return [
        ...tables,
        { section: header, table: block.replace(inline, "") },
      ].flatMap(({ section, table }) => {
        const valueOf = (key: string) =>
          new RegExp(`\\b${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|(\\w+))`)
            .exec(table)
            ?.slice(1)
            .find((part) => part !== undefined);
        const text = valueOf("remote");
        const remote = text === undefined ? undefined : text === "true";
        const name = valueOf("binding") ?? valueOf("name") ?? section;
        return isRemote(section, remote) ? [{ name, section }] : [];
      });
    });
}

function isRemote(section: string, remote: unknown): boolean {
  const key = section.split(".").at(-1) ?? "";
  return (
    remote === true || (ALWAYS_REMOTE.includes(key) && remote === undefined)
  );
}

function messageFor(found: readonly RemoteBinding[]): string {
  const lines = found.map(
    ({ name, section, file }) => `- ${name}, in ${section} of ${file}`,
  );
  const start =
    lines.length > 0
      ? `The site preview did not start, because it cannot turn off these remote bindings:\n${[...new Set(lines)].join("\n")}`
      : "The site preview did not start, because it cannot reach the options of Cloudflare's Vite plugin and so cannot turn off remote bindings.";
  return `${start}\n${REASON} That is also right when the app's Vite server uses no binding.`;
}

const REASON =
  "A remote binding reaches the real service, so a form in the preview could change real data. To allow that, set review.remoteBindings to true in design-kit.json.";

function messageForStart(name: string): string {
  return `The site preview did not start, because the app calls ${name} of wrangler, and the preview cannot turn off remote bindings there.\n${REASON}`;
}

function isCall(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === "function";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
