/**
 * Keeps what the app's dev tools write out of the app. The site preview runs
 * them, and the user may run them too. Route generators change source files, and
 * vinext writes types and caches.
 *
 * Such a write goes to a private folder. Every later read in this process gets
 * the written file, as if it were in its place. Programs that these tools start
 * write past this.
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

/** How a function uses each of its first arguments. */
type Use = "read" | "write" | "make" | "delete" | "open";

const FUNCTIONS: Readonly<Record<string, readonly Use[]>> = {
  readFile: ["read"],
  stat: ["read"],
  lstat: ["read"],
  access: ["read"],
  exists: ["read"],
  realpath: ["read"],
  readdir: ["read"],
  writeFile: ["write"],
  appendFile: ["write"],
  truncate: ["write"],
  utimes: ["write"],
  chmod: ["write"],
  chown: ["write"],
  copyFile: ["read", "write"],
  rename: ["delete", "write"],
  mkdir: ["make"],
  rm: ["delete"],
  rmdir: ["delete"],
  unlink: ["delete"],
  open: ["open"],
};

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
  const { existsSync, mkdirSync, statSync, copyFileSync } = fs;
  fs.rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  /** The app's paths that have a private file, with the time of the app's own. */
  const written = new Map<string, number | null>();
  const timeOf = (path: string) =>
    statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? null;
  const privateOf = (path: string) => join(folder, relative(root, path));

  function isKept(path: string): boolean {
    const inside = relative(root, path);
    if (!inside || inside.startsWith("..") || isAbsolute(inside)) return false;
    const name = `${inside.replaceAll(sep, "/")}/`;
    return !OPEN_FOLDERS.some((open) => name.startsWith(`${open}/`));
  }
  function hasPrivate(path: string): boolean {
    const time = written.get(path);
    if (time === undefined) return false;
    if (time === timeOf(path)) return true;
    // The user's own tools changed the file after this process did.
    written.delete(path);
    return false;
  }
  /** Copies the file first, for a write that keeps a part of it. */
  function claim(path: string): string {
    const target = privateOf(path);
    if (hasPrivate(path)) return target;
    mkdirSync(dirname(target), { recursive: true });
    const stats = statSync(path, { throwIfNoEntry: false });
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

  function redirect(value: unknown, use: Use, flags: unknown): unknown {
    const path =
      typeof value === "string"
        ? resolve(value)
        : value instanceof URL && value.protocol === "file:"
          ? fileURLToPath(value)
          : null;
    if (path === null || !isKept(path)) return value;
    const isRead = use === "read" || (use === "open" && !opensForWrite(flags));
    if (isRead) return hasPrivate(path) ? privateOf(path) : value;
    // A folder of the app stays as it is, so only a new one is private.
    if (use === "make" && existsSync(path)) return value;
    return claim(path);
  }

  const undo: (() => void)[] = [];
  function patch(
    target: object,
    name: string,
    uses: readonly Use[],
    kind: "sync" | "callback" | "promise",
  ) {
    const found: unknown = Reflect.get(target, name);
    if (typeof found !== "function") return;
    const original = found;
    function patched(this: unknown, ...args: unknown[]): unknown {
      const next = args.map((value, index) => {
        const use = uses[index];
        return use ? redirect(value, use, args[1]) : value;
      });
      const changed = uses.flatMap((use, index) =>
        (use === "write" || use === "delete") && next[index] !== args[index]
          ? [String(args[index])]
          : [],
      );
      const tell = () => changed.forEach((path) => onWrite(resolve(path)));
      const last = next.at(-1);
      if (
        kind === "callback" &&
        changed.length > 0 &&
        typeof last === "function"
      )
        next[next.length - 1] = function (this: unknown, ...answer: unknown[]) {
          if (!answer[0]) tell();
          return Reflect.apply(last, this, answer);
        };
      const result: unknown = Reflect.apply(original, this, next);
      if (changed.length === 0 || kind === "callback") return result;
      if (result instanceof Promise)
        return result.then((value: unknown) => {
          tell();
          return value;
        });
      tell();
      return result;
    }
    // Such as `realpath.native`, and what `util.promisify` looks for.
    Object.defineProperties(
      patched,
      Object.getOwnPropertyDescriptors(original),
    );
    Reflect.set(target, name, patched);
    undo.push(() => Reflect.set(target, name, original));
  }
  for (const [name, uses] of Object.entries(FUNCTIONS)) {
    patch(fs, name, uses, "callback");
    patch(fs, `${name}Sync`, uses, "sync");
    patch(fs.promises, name, uses, "promise");
  }
  syncBuiltinESMExports();

  return {
    find(specifier, importer) {
      if (!/^(\.{1,2}\/|\/)/.test(specifier)) return null;
      const path = resolve(dirname(importer), specifier);
      const found = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".css", ".json"]
        .map((extension) => path + extension)
        .find((file) => hasPrivate(file) && timeOf(file) === null);
      return found ?? null;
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
