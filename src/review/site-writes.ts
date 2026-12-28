/**
 * Keeps what the app's dev tools write out of the app. The site preview runs
 * them, and the user may run them too. Route generators change source files, and
 * vinext writes types and caches.
 *
 * Such a write goes to a private folder. Every later read in this process gets
 * the written file, as if it were in its place. Programs that these tools start
 * write past this, and `fs.opendir`, `fs.glob` and `fs.watch` see only the app's
 * own files.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export interface KeptWrites {
  /** The written file that an import means, when the app itself has none. */
  find: (specifier: string, importer: string) => string | null;
  /** Gives Node its own functions back. */
  stop: () => void;
}

/** Vite puts its bundled config there for a moment, and Node imports it. */
const OPEN_FOLDERS = [
  ".design-kit",
  "node_modules/.cache",
  "node_modules/.vite-temp",
];
/**
 * In the folder of any Worker. Wrangler writes the start of a Worker there, and
 * esbuild and workerd read it. They are programs of their own, so they would not
 * find a private file, and the Worker would never answer.
 */
const OPEN_ANYWHERE = [".wrangler/tmp", ".cloudflare/tmp"];

/**
 * How a function uses a path. "tree" is a write that can also reach every file
 * below the path, and "remove" deletes them. "prefix" is the start of a name.
 * "look" reads a link itself, and "create" makes one. "share" gives the file a
 * second name, so a later write to that name changes this file too.
 */
type Use =
  | "read"
  | "look"
  | "write"
  | "create"
  | "share"
  | "tree"
  | "make"
  | "delete"
  | "remove"
  | "open"
  | "prefix";
/** Null for an argument that is no path of its own. */
type Uses = readonly (Use | null)[];

/** `readdir` is not here, because it joins two folders. */
const FUNCTIONS: Readonly<Record<string, Uses>> = {
  readFile: ["read"],
  stat: ["read"],
  lstat: ["look"],
  access: ["read"],
  exists: ["read"],
  realpath: ["read"],
  readlink: ["look"],
  writeFile: ["write"],
  appendFile: ["write"],
  truncate: ["write"],
  utimes: ["write"],
  lutimes: ["write"],
  chmod: ["write"],
  chown: ["write"],
  copyFile: ["read", "write"],
  cp: ["look", "tree"],
  link: ["share", "create"],
  symlink: [null, "create"],
  rename: ["tree", "tree"],
  mkdir: ["make"],
  mkdtemp: ["prefix"],
  rm: ["remove"],
  rmdir: ["tree"],
  unlink: ["delete"],
  open: ["open"],
};
/** These return a path, which has to be the one in the app. */
const RETURN_PATH = ["realpath", "readlink", "mkdir", "mkdtemp"];

/** These reach the file behind a link, and the others the link itself. */
const FOLLOWS: readonly Use[] = ["read", "write", "make", "open"];

type Kind = "sync" | "callback" | "promise";

/** In the order of Vite. */
const EXTENSIONS = [
  ...["", ".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"],
];

export function keepWritesOut({
  appDir,
  folder,
  onWrite,
}: {
  appDir: string;
  /** Holds the written files. It starts empty. */
  folder: string;
  /** Called after a write, with the path that the writer used. */
  onWrite: (path: string) => void;
}): KeptWrites {
  const root = resolve(appDir);
  const { existsSync, mkdirSync, rmSync, statSync, copyFileSync } = fs;
  const { lstatSync, readdirSync, readlinkSync, symlinkSync } = fs;
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  const [realRoot, realFolder] = [root, folder].map((path) =>
    fs.realpathSync(path),
  );
  /** The app's paths that have a private file, with the time of the app's own. */
  const written = new Map<string, number | null>();
  const timeOf = (path: string) =>
    statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? null;
  const privateOf = (path: string) => join(folder, relative(root, path));
  const isFolder = (path: string) =>
    statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

  function isKept(path: string): boolean {
    const inside = relative(root, path);
    if (!inside || inside.startsWith("..") || isAbsolute(inside)) return false;
    const name = `${inside.replaceAll(sep, "/")}/`;
    return !(
      OPEN_FOLDERS.some((open) => name.startsWith(`${open}/`)) ||
      OPEN_ANYWHERE.some((open) => `/${name}`.includes(`/${open}/`))
    );
  }
  function hasPrivate(path: string): boolean {
    const time = written.get(path);
    if (time === undefined) return false;
    if (time === timeOf(path)) return true;
    // The user's own tools changed the file after this process did.
    written.delete(path);
    return false;
  }
  /**
   * The path behind the private links in this one. A write through a link would
   * reach the app's own file.
   */
  function follow(path: string, isWhole: boolean): string {
    let current = path;
    // As many links as Linux follows.
    for (let count = 0; count < 40; count += 1) {
      const names = relative(root, current).split(sep);
      const depth = names.findIndex((_, index) => {
        if (index === names.length - 1 && !isWhole) return false;
        const at = join(root, ...names.slice(0, index + 1));
        return hasPrivate(at) && isLink(privateOf(at));
      });
      if (depth === -1) return current;
      const link = join(root, ...names.slice(0, depth + 1));
      current = resolve(
        dirname(link),
        // `cp` makes a link to the private place of a file.
        String(pathInApp(readlinkSync(privateOf(link)))),
        ...names.slice(depth + 1),
      );
      if (!isKept(current)) return current;
    }
    return current;
  }
  const isLink = (path: string) =>
    lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  /** Where the file is that a read of this path gets. */
  const placeOf = (path: string) => (hasPrivate(path) ? privateOf(path) : path);

  const entriesOf = (path: string) =>
    isFolder(path) ? readdirSync(path, { withFileTypes: true }) : [];
  /** What a folder has after the writes. */
  function list(path: string): fs.Dirent[] {
    const isPrivate = ({ name }: fs.Dirent) => hasPrivate(join(path, name));
    const found = [
      ...entriesOf(path).filter((entry) => !isPrivate(entry)),
      ...entriesOf(privateOf(path)).filter(isPrivate),
    ];
    for (const entry of found) {
      Reflect.set(entry, "parentPath", path);
      // Node 22 has the old name too.
      if (Object.hasOwn(entry, "path")) Reflect.set(entry, "path", path);
    }
    return found.sort((a, b) => (a.name < b.name ? -1 : 1));
  }
  const listAll = (path: string): fs.Dirent[] =>
    list(path).flatMap((entry) => [
      entry,
      ...(entry.isDirectory() ? listAll(join(path, entry.name)) : []),
    ]);

  /** Copies the file first, for a write that keeps a part of it. */
  function claim(path: string): string {
    const target = privateOf(path);
    if (hasPrivate(path)) return target;
    mkdirSync(dirname(target), { recursive: true });
    const stats = statSync(path, { throwIfNoEntry: false });
    // From before another program changed the app. A copy would go through it.
    if (isLink(target)) rmSync(target);
    if (stats?.isFile()) copyFileSync(path, target);
    else if (stats) mkdirSync(target, { recursive: true });
    written.set(path, stats?.mtimeMs ?? null);
    for (
      let parent = dirname(path);
      parent !== root && !written.has(parent) && !existsSync(parent);
      parent = dirname(parent)
    )
      written.set(parent, null);
    return target;
  }
  /** Claims everything in a folder too. Files to delete need no copy. */
  function claimTree(path: string, copies: boolean): string {
    const target = claim(path);
    if (!isFolder(target)) return target;
    for (const entry of list(path)) {
      const child = join(path, entry.name);
      if (!isKept(child)) continue;
      if (entry.isDirectory()) {
        claimTree(child, copies);
        continue;
      }
      if (hasPrivate(child)) continue;
      if (copies && !entry.isSymbolicLink()) claim(child);
      else {
        written.set(child, timeOf(child));
        rmSync(privateOf(child), { recursive: true, force: true });
        if (copies)
          symlinkSync(resolve(path, readlinkSync(child)), privateOf(child));
      }
    }
    return target;
  }
  /**
   * Gives the links in a private folder a private file or folder to point to.
   * `cp` copies through a link that is already in its way.
   */
  function claimLinks(path: string) {
    const place = privateOf(path);
    if (hasPrivate(path) && isLink(place)) {
      const target = follow(path, true);
      if (!isKept(target)) return;
      claimTree(target, true);
      rmSync(place);
      symlinkSync(privateOf(target), place);
      return;
    }
    for (const { name } of entriesOf(place)) claimLinks(join(path, name));
  }
  /** Remembers what a function put into a private folder. */
  function noteTree(path: string) {
    for (const entry of entriesOf(privateOf(path))) {
      const child = join(path, entry.name);
      if (!hasPrivate(child)) written.set(child, timeOf(child));
      if (entry.isDirectory()) noteTree(child);
    }
  }

  function pathOf(value: unknown): string | null {
    if (typeof value === "string") return resolve(value);
    return value instanceof URL && value.protocol === "file:"
      ? fileURLToPath(value)
      : null;
  }
  /** The path to use in place of this one. */
  function redirect(path: string, use: Use, flags: unknown): string {
    switch (use) {
      case "read":
      case "look":
        return placeOf(path);
      case "open":
        return opensForWrite(flags) ? claim(path) : placeOf(path);
      case "make":
        // A folder of the app stays as it is, so only a new one is private.
        return existsSync(path) && !hasPrivate(path) ? path : claim(path);
      case "prefix":
        mkdirSync(dirname(privateOf(path)), { recursive: true });
        return privateOf(path);
      case "tree":
        return claimTree(path, true);
      case "remove":
        return claimTree(path, false);
      case "write":
      case "create":
      case "share":
      case "delete":
        return claim(path);
    }
  }
  /** The app's path for one in the private folder. */
  function pathInApp(value: unknown): unknown {
    if (typeof value !== "string") return value;
    for (const [from, to] of [
      [folder, root],
      [realFolder, realRoot],
    ])
      if (from && to && value.startsWith(from + sep))
        return to + value.slice(from.length);
    return value;
  }

  const undo: (() => void)[] = [];
  function replace(
    target: object,
    name: string,
    wrap: (
      original: CallableFunction,
    ) => (this: unknown, ...args: unknown[]) => unknown,
  ) {
    const original: unknown = Reflect.get(target, name);
    if (typeof original !== "function") return;
    const patched = wrap(original);
    // Such as `realpath.native`, and what `util.promisify` looks for.
    Object.defineProperties(
      patched,
      Object.getOwnPropertyDescriptors(original),
    );
    Reflect.set(target, name, patched);
    undo.push(() => Reflect.set(target, name, original));
  }

  function patch(
    target: object,
    name: string,
    uses: Uses,
    kind: Kind,
    returnsPath: boolean,
  ) {
    replace(
      target,
      name,
      (original) =>
        function (...args) {
          const next = [...args];
          const changed: { path: string; isTree: boolean }[] = [];
          for (const [index, use] of uses.entries()) {
            const given = use && pathOf(args[index]);
            if (!use || given === null || !isKept(given)) continue;
            const path = follow(given, FOLLOWS.includes(use));
            if (!isKept(path)) {
              next[index] = path;
              continue;
            }
            // `cp` reads a folder without `readdir`, so it needs all of it.
            const isSource = name.startsWith("cp") && index === 0;
            const place =
              isSource && isFolder(path) && existsSync(privateOf(path))
                ? claimTree(path, true)
                : redirect(path, use, args[1]);
            if (name.startsWith("cp") && use === "tree") claimLinks(path);
            if (place === given) continue;
            next[index] = place;
            const isTree = use === "tree" || use === "remove";
            if (isTree || ["write", "create", "delete"].includes(use))
              changed.push({ path, isTree });
          }
          function finish(result: unknown): unknown {
            for (const { path, isTree } of changed) {
              onWrite(path);
              if (!isTree) continue;
              noteTree(path);
              for (const other of written.keys())
                if (other.startsWith(path + sep)) onWrite(other);
            }
            if (!returnsPath) return result;
            const path = pathInApp(result);
            if (name.startsWith("mkdtemp") && path !== result)
              written.set(String(path), null);
            return path;
          }
          const last = next.at(-1);
          if (kind === "callback" && typeof last === "function") {
            if (changed.length > 0 || returnsPath)
              next[next.length - 1] = function (
                this: unknown,
                ...[error, ...answer]: unknown[]
              ) {
                if (error) return Reflect.apply(last, this, [error, ...answer]);
                const [first, ...rest] = answer;
                const result = finish(first);
                return Reflect.apply(
                  last,
                  this,
                  answer.length > 0 ? [error, result, ...rest] : [error],
                );
              };
            return Reflect.apply(original, this, next);
          }
          const result: unknown = Reflect.apply(original, this, next);
          if (changed.length === 0 && !returnsPath) return result;
          return result instanceof Promise
            ? result.then(finish)
            : finish(result);
        },
    );
  }

  /** The names in a folder of the app, with the private files among them. */
  function patchReaddir(target: object, name: string, kind: Kind) {
    replace(
      target,
      name,
      (original) =>
        function (value, ...rest) {
          const given = pathOf(value);
          if (given === null || (given !== root && !isKept(given)))
            return Reflect.apply(original, this, [value, ...rest]);
          const path = follow(given, true);
          const place = placeOf(path);
          // Node reads the other ones, and knows the right error.
          if (!isFolder(place) || !existsSync(privateOf(path)))
            return Reflect.apply(original, this, [place, ...rest]);
          const names = readNames(path, rest[0]);
          const last = rest.at(-1);
          if (kind === "callback" && typeof last === "function") {
            process.nextTick(() =>
              Reflect.apply(last, undefined, [null, names]),
            );
            return undefined;
          }
          return kind === "promise" ? Promise.resolve(names) : names;
        },
    );
  }
  function readNames(path: string, options: unknown): unknown[] {
    const option = (name: string): unknown =>
      typeof options === "object" && options !== null
        ? Reflect.get(options, name)
        : undefined;
    const entries = option("recursive") ? listAll(path) : list(path);
    if (option("withFileTypes")) return entries;
    const names = entries.map(({ parentPath, name }) =>
      relative(path, join(parentPath, name)),
    );
    return options === "buffer" || option("encoding") === "buffer"
      ? names.map((name) => Buffer.from(name))
      : names;
  }

  for (const [name, uses] of Object.entries(FUNCTIONS)) {
    const returnsPath = RETURN_PATH.includes(name);
    patch(fs, name, uses, "callback", returnsPath);
    patch(fs, `${name}Sync`, uses, "sync", returnsPath);
    patch(fs.promises, name, uses, "promise", returnsPath);
  }
  patch(fs.realpath, "native", ["read"], "callback", true);
  patch(fs.realpathSync, "native", ["read"], "sync", true);
  patchReaddir(fs, "readdir", "callback");
  patchReaddir(fs, "readdirSync", "sync");
  patchReaddir(fs.promises, "readdir", "promise");
  syncBuiltinESMExports();

  return {
    find(specifier, importer) {
      if (!/^(\.{1,2}\/|\/)/.test(specifier)) return null;
      // Vite also asks for the addresses of the site, and their query can be
      // longer than a file name. A query such as "?raw" stays in the result.
      const [name = ""] = specifier.split("?", 1);
      const query = specifier.slice(name.length);
      const path = resolve(dirname(importer), name);
      function isFile(file: string): boolean {
        try {
          const stats = statSync(placeOf(file), { throwIfNoEntry: false });
          return stats?.isFile() === true;
        } catch {
          // Such as a name that is too long for the file system.
          return false;
        }
      }
      const found = [path, join(path, "index")]
        .flatMap((start) => EXTENSIONS.map((extension) => start + extension))
        .find(isFile);
      return found && hasPrivate(found) && timeOf(found) === null
        ? found + query
        : null;
    },
    stop() {
      for (const restore of undo) restore();
      syncBuiltinESMExports();
    },
  };
}

function opensForWrite(flags: unknown): boolean {
  if (typeof flags === "string") return /[wa+]/.test(flags);
  const { O_WRONLY, O_RDWR } = fs.constants;
  return typeof flags === "number" && (flags & (O_WRONLY | O_RDWR)) !== 0;
}
