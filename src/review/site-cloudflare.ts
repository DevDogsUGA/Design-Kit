/**
 * What the site preview changes in Cloudflare's dev tools. Their local databases
 * are files, and another program writes them. So the preview works on a copy
 * from its start. A page shows the data that the app has, and a form in the
 * preview changes only the copy.
 *
 * A remote binding reaches the real service instead, so it is off until
 * `review.remoteBindings` in design-kit.json turns it on.
 */
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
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

export function wrapCloudflare({
  appDir,
  folder,
  remoteBindings,
}: {
  appDir: string;
  /** Holds the copy of the local data. */
  folder: string;
  /** True leaves the remote bindings as the app has them. */
  remoteBindings: boolean;
}): CloudflareTools {
  let isReached = false;
  function limit(options: Options): Options {
    isReached = true;
    return remoteBindings ? options : withoutRemoteBindings(options);
  }
  const change = {
    cloudflare: (options: Options = {}) =>
      copyState(appDir, folder, limit(options)),
    getPlatformProxy: (options: Options = {}) => limit(options),
  };
  Reflect.set(globalThis, Symbol.for(WRAPPER), change);
  registerHooks({
    resolve(specifier, context, next) {
      const found = next(specifier, context);
      const parent = context.parentURL ?? "";
      // `require` puts a folder in front of the wrapper's address.
      const isOutside = ![WRAPPER, VITE_PLUGIN, WRANGLER].some((part) =>
        parent.includes(part),
      );
      const isTool =
        found.url.includes(VITE_PLUGIN) || found.url.endsWith(WRANGLER_ENTRY);
      return isTool && isOutside
        ? {
            url: WRAPPER + encodeURIComponent(found.url),
            format: "module",
            shortCircuit: true,
          }
        : found;
    },
    load(url, context, next) {
      if (!url.startsWith(WRAPPER)) return next(url, context);
      const found = decodeURIComponent(url.slice(WRAPPER.length));
      const real = JSON.stringify(found);
      const isWrangler = found.endsWith(WRANGLER_ENTRY);
      const name = isWrangler ? "getPlatformProxy" : "cloudflare";
      return {
        format: "module",
        shortCircuit: true,
        // Wrangler is CommonJS. A default import and `require` get one object.
        source: `import * as real from ${real};
export * from ${real};
export const ${name} = (options) =>
  real.${name}(globalThis[Symbol.for("${WRAPPER}")].${name}(options));
${isWrangler ? `const all = { ...real.default, ${name} };\nexport { all as default, all as "module.exports" };` : ""}`,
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
  return `${start}\nA remote binding reaches the real service, so a form in the preview could change real data. To allow that, set review.remoteBindings to true in design-kit.json. That is also right when the app's Vite server uses no binding.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
