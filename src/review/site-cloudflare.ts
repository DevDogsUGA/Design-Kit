/**
 * What the site preview changes in Cloudflare's dev tools. Their local databases
 * are files, and another program writes them. So the preview works on a copy
 * from its start. A page shows the data that the app has, and a form in the
 * preview changes only the copy. Two tools that use one folder of the app also
 * use one copy.
 *
 * A remote binding reaches the real service instead, so it is off until
 * `review.remoteBindings` in design-kit.json turns it on. Nothing opens the
 * preview to other computers, whatever that key says.
 */
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { basename, dirname, join, resolve, sep } from "node:path";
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
/** The package can have another name in an app, so this is a folder inside it. */
const WRANGLER = "/wrangler-dist/";
const WRANGLER_ENTRY = `${WRANGLER}cli.js`;
const WRAPPER = "design-kit-site:";
/** Where wrangler and the Vite plugin before version 2 keep the local data. */
const WRANGLER_STATE = ".wrangler/state";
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
  /** Holds the copies of the local data. A file for wrangler is beside it. */
  folder: string;
  /** True leaves the remote bindings as the app has them. */
  remoteBindings: boolean;
}): CloudflareTools {
  // Both tools open a tunnel with this program, also the wrangler that a plugin
  // starts as a program of its own. No file has this name.
  process.env.CLOUDFLARED_PATH = join(
    dirname(folder),
    "the-site-preview-opens-no-tunnel",
  );
  const copyOf = createCopies(folder);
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
    cloudflare(address: string, options: Options = {}): Options {
      const { persistState } = options;
      const own = isRecord(persistState) ? persistState.path : undefined;
      return {
        ...limit(options),
        tunnel: false,
        // Nobody debugs the preview. Two servers that start at the same time
        // choose the same free port for it, and then one of them stops.
        inspectorPort: false,
        ...(persistState !== false && {
          persistState: {
            path: copyOf(
              resolve(appDir, String(own ?? pluginState(address)), "v3"),
            ),
          },
        }),
      };
    },
    /** The same names as in the real module, in the same form. */
    wrangler(real: Options): Options {
      const { getPlatformProxy } = real;
      return Object.defineProperties(
        {},
        {
          ...Object.getOwnPropertyDescriptors(real),
          ...Object.getOwnPropertyDescriptors({
            ...changeWorkers(real, { remoteBindings, copyOf }),
            ...(isCall(getPlatformProxy) && {
              getPlatformProxy(options: Options = {}) {
                const { persist } = options;
                const path = isRecord(persist) ? persist.path : undefined;
                return getPlatformProxy({
                  ...limit(options),
                  // Here the path is the folder with the data itself.
                  ...(persist !== false && {
                    persist: {
                      path: join(
                        copyOf(resolve(String(path ?? `${WRANGLER_STATE}/v3`))),
                        "v3",
                      ),
                    },
                  }),
                });
              },
            }),
          }),
        },
      );
    },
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
    // Node looks for this mark in the text, and the bundle of wrangler can set it
    // in a form that Node does not find. Then `import *` has no such name.
    const isMarked = /exports(\.|, ?["'])__esModule/.test(
      readFileSync(fileURLToPath(found), "utf8"),
    );
    const lines = Object.getOwnPropertyNames(all)
      .filter((name) => name !== "__esModule" || isMarked)
      // Node finds the names for `import` in the text, and runs none of these.
      .map((name) => `0 && (exports[${JSON.stringify(name)}] = 0);`);
    const place = `${shared}.wranglers.get(${JSON.stringify(found)})`;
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
  real.cloudflare(${shared}.cloudflare(${real}, options));`,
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

interface WorkerLimits {
  remoteBindings: boolean;
  copyOf: CopyOf;
}

/**
 * The functions of wrangler that start a Worker or reach a remote binding, with
 * the limits of the preview. The config of a Worker can have any name, so
 * nothing here looks for bindings in it.
 */
function changeWorkers(wrangler: Options, limits: WorkerLimits): Options {
  const { unstable_DevEnv, runCfWranglerDev } = wrangler;
  const isChanged = changeDevEnv(unstable_DevEnv, {
    ...limits,
    // Before the versions with this function, `false` was the default folder.
    canForget: isCall(wrangler.createTestHarness),
  });
  const refused = [
    ...(limits.remoteBindings ? [] : SESSIONS),
    ...(isChanged ? [] : STARTERS),
  ];
  return {
    // It opens the tunnel itself, whatever the `DevEnv` has.
    ...(isCall(runCfWranglerDev) && {
      runCfWranglerDev: (options: Options) =>
        runCfWranglerDev({ ...options, tunnel: false }),
    }),
    ...Object.fromEntries(
      refused
        .filter((name) => isCall(wrangler[name]))
        .map((name) => [
          name,
          // Wrangler answers the same when no binding is remote.
          /maybeStart/i.test(name)
            ? () => Promise.resolve(null)
            : function refuse() {
                throw new RemoteBindingsError(
                  messageForStart(name, limits.remoteBindings),
                );
              },
        ]),
    ),
  };
}

type DevLimits = WorkerLimits & { canForget: boolean };

/**
 * Every way to start a Worker gives its options to one object of a `DevEnv`,
 * also inside wrangler. This changes the class of that object. False means that
 * this version of wrangler works in another way.
 */
function changeDevEnv(DevEnv: unknown, limits: DevLimits): boolean {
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
  /** What the app asked for, because a later change can lack the rest. */
  const inputs = new WeakMap<object, Options>();
  prototype.set = function (this: object, input: Options, ...rest: unknown[]) {
    inputs.set(this, input);
    const dev = previewDev(input, limits);
    return Reflect.apply(set, this, [{ ...input, dev }, ...rest]);
  };
  prototype.patch = function (this: object, input: Options) {
    const all = { ...inputs.get(this), ...input };
    inputs.set(this, all);
    const dev = previewDev(all, limits);
    return Reflect.apply(patch, this, [{ ...input, dev }]);
  };
  return true;
}

const OWN_HOSTS = ["127.0.0.1", "localhost", "::1", "[::1]"];

/** The `dev` options of a Worker. Old versions have other names for some. */
function previewDev(input: Options, limits: DevLimits): Options {
  const dev = isRecord(input.dev) ? input.dev : {};
  const server = isRecord(dev.server) ? dev.server : {};
  return {
    ...dev,
    ...(!limits.remoteBindings && {
      ...{ remote: false, experimentalRemoteBindings: false },
      ...{ experimentalMixedMode: false, bindVectorizeToProd: false },
      imagesLocalMode: true,
    }),
    tunnel: undefined,
    // Without a port, each Worker wants 9229, which the app's own server has.
    // Wrangler 3 does the same with `false`.
    inspector:
      dev.inspector === false ? false : { hostname: "127.0.0.1", port: 0 },
    // Without a host, wrangler takes the one in the config of the Worker.
    server: {
      ...server,
      hostname: OWN_HOSTS.includes(String(server.hostname))
        ? server.hostname
        : "127.0.0.1",
    },
    persist:
      dev.persist === false && limits.canForget
        ? false
        : limits.copyOf(join(workerState(input, dev.persist), "v3")),
  };
}

/** The folder with the local data of a Worker, as wrangler finds it. */
function workerState(
  { config, entrypoint }: Options,
  persist: unknown,
): string {
  if (typeof persist === "string" && persist) return resolve(persist);
  const file = isRecord(config)
    ? config.userConfigPath
    : (config ??
      findConfig(
        typeof entrypoint === "string" ? dirname(entrypoint) : process.cwd(),
      ));
  return resolve(
    typeof file === "string" ? dirname(file) : process.cwd(),
    WRANGLER_STATE,
  );
}

/** Wrangler looks for one name in every folder above before the next name. */
function findConfig(start: string): string | undefined {
  for (const name of CONFIG_FILES)
    for (let folder = resolve(start); ; folder = dirname(folder)) {
      const file = join(folder, name);
      if (existsSync(file)) return file;
      if (dirname(folder) === folder) break;
    }
  return undefined;
}

/** The Vite plugin moved the data in version 2. The address is of its module. */
function pluginState(address: string): string {
  const end = address.lastIndexOf(VITE_PLUGIN) + VITE_PLUGIN.length;
  const file = fileURLToPath(`${address.slice(0, end)}package.json`);
  const { version }: Options = JSON.parse(readFileSync(file, "utf8"));
  return Number.parseInt(String(version), 10) >= 2
    ? ".cloudflare/state"
    : WRANGLER_STATE;
}

/**
 * Takes the path of a folder named `v3`, or of one that an app has in its place.
 * Returns a folder whose `v3` is the copy.
 */
type CopyOf = (path: string) => string;

/**
 * Copies each folder once. A running Worker keeps its files open, so a second
 * tool or a restart of Vite gets the copy that is there.
 */
function createCopies(folder: string): CopyOf {
  rmSync(folder, { recursive: true, force: true });
  const root = realPath(folder);
  const copies = new Map<string, string>();
  return (path) => {
    const from = realPath(path);
    // Wrangler gives a Worker its own options back, with the path of the copy.
    if (from.startsWith(root + sep)) return dirname(from);
    const known = copies.get(from);
    if (known !== undefined) return known;
    const copy = join(folder, String(copies.size + 1));
    copies.set(from, copy);
    mkdirSync(join(copy, "v3"), { recursive: true });
    const isWanted = (file: string) =>
      // Traces of old requests, which no page reads.
      basename(file) !== "observability" && hasEnd(file);
    for (const name of existsSync(from) ? readdirSync(from) : []) {
      const entry = join(from, name);
      // Node looks at the entry itself before it calls the filter.
      if (isWanted(entry))
        cpSync(entry, join(copy, "v3", name), {
          recursive: true,
          // A page would change the app's own data through a link. Node 22 and
          // 24 follow the links inside a folder only when there is a filter.
          dereference: true,
          filter: isWanted,
        });
    }
    return copy;

    /** False for a link to nowhere, and for a folder that has itself in it. */
    function hasEnd(file: string): boolean {
      const place = existsSync(file) ? realPath(file) : null;
      // The copies are in it too, and Node refuses to copy a folder into itself.
      if (place === null || isIn(root, place)) return false;
      if (!lstatSync(file).isSymbolicLink()) return true;
      for (let at = dirname(file); at !== from; at = dirname(at))
        if (isIn(realPath(at), place)) return false;
      return !isIn(from, place);
    }
  };
}

/** Both are real paths. True also when they are the same. */
const isIn = (path: string, folder: string): boolean =>
  `${path}${sep}`.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/** One path for each folder, also for one that does not exist yet. */
function realPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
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

function messageForStart(name: string, remoteBindings: boolean): string {
  const start = `The site preview did not start, because the app calls ${name} of wrangler, and the preview cannot`;
  return remoteBindings
    ? `${start} give it a copy of the local data in this version of wrangler. A form in the preview could change the app's own data.`
    : `${start} turn off remote bindings there.\n${REASON}`;
}

function isCall(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === "function";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
