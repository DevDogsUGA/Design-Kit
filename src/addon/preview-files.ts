/** Which files of the app the open previews have, and through which address. */
import { readFileSync, realpathSync, statSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  win32,
} from "node:path";
import {
  fileSpecifiers,
  SCRIPT_FILE,
  SHEET_FILE,
  STYLE_FILE,
  withoutQuery,
  withoutTilde,
} from "../core/imports";
import { createAliasFinder } from "../core/paths";
import { toPosixPath } from "../core/stories";
import {
  findPackageFolder,
  resolveExportsSubpath,
  splitPackageSpecifier,
} from "../core/theme-files";
import { APPROVALS_FOLDER, DESIGN_FILE_NAME } from "../review/contract";

/** As in Vite's `resolve.alias`. */
export interface Alias {
  find: string | RegExp;
  replacement: string;
}

export const isSheet = (file: string): boolean =>
  STYLE_FILE.test(file) ||
  SHEET_FILE.test(file) ||
  /\.(?:pcss|postcss|styl|stylus)$/.test(file);
export const isScript = (file: string): boolean => SCRIPT_FILE.test(file);

/** A path in the form that this folder compares, also on Windows. */
export const pathOf = (...parts: string[]): string =>
  toPosixPath(resolve(...parts));

/** Canonical map key for a normalized path. Ignores case on Windows only. */
export function pathKey(
  file: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = toPosixPath(file);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** The studio writes these at every action, and no preview shows them. */
export function isOwnFile(path: string): boolean {
  const parts = toPosixPath(path).split("/");
  return (
    parts.at(-1) === DESIGN_FILE_NAME ||
    parts.includes(".design-kit") ||
    parts.includes(APPROVALS_FOLDER)
  );
}

export function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

export function readBytes(file: string): Buffer | null {
  try {
    return readFileSync(file);
  } catch {
    return null;
  }
}

/** Identifies a file state on disk, including inode and status change time. */
export function stampOf(file: string): string | undefined {
  const found = statSync(file, { throwIfNoEntry: false });
  return found?.isFile()
    ? `${found.mtimeMs} ${found.ctimeMs} ${found.size} ${found.ino}`
    : undefined;
}

const isFile = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isFile() === true;

const isDirectory = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

function realPathOf(file: string): string | null {
  try {
    return pathOf(realpathSync(file));
  } catch {
    return null;
  }
}

/** Pure path resolution for a dev server URL, testable with Windows paths on Linux. */
export function parseDevAddress(
  root: string,
  address: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  let pathname: string;
  try {
    pathname = decodeURIComponent(
      new URL(address, "http://localhost").pathname,
    );
  } catch {
    return null;
  }
  if (/^\/@(?!fs\/)|\/node_modules\/|\0/.test(pathname)) return null;
  const outside = pathname.startsWith("/@fs/")
    ? pathname.slice("/@fs".length)
    : null;
  // `/@fs/C:/app/a.ts` on Windows, and `/@fs/home/app/a.ts` elsewhere.
  if (platform === "win32") {
    const resolved =
      outside === null
        ? win32.resolve(root, pathname.replace(/^\/+/, ""))
        : win32.resolve(outside.replace(/^\/(?=[a-z]:)/i, ""));
    return toPosixPath(resolved);
  }
  return outside === null
    ? toPosixPath(
        posix.resolve(toPosixPath(root), pathname.replace(/^\/+/, "")),
      )
    : toPosixPath(posix.resolve(outside.replace(/^\/(?=[a-z]:)/i, "")));
}

/** The file behind an address of the dev server, or null for anything else. */
export function fileAtAddress(root: string, address: string): string | null {
  const file = parseDevAddress(root, address);
  return file !== null && isFile(file) ? file : null;
}

/** The address without the time that a hot update adds. */
function cleanAddress(address: string): string {
  const url = new URL(address, "http://localhost");
  url.searchParams.delete("t");
  // `searchParams` would write `?import` as `?import=`.
  return url.pathname + url.search.replace(/=(?=&|$)/g, "");
}

export interface PreviewFiles {
  /** A preview asked for this address. */
  note: (address: string) => void;
  /**
   * The addresses that hold the code of a file. A style sheet that another one
   * imports has the address of that one. Empty when no preview has the file.
   */
  addressesOf: (file: string) => string[];
  /** The file at an address, and the files that it imports when it is a sheet. */
  sourcesOf: (address: string) => string[];
  has: (file: string) => boolean;
  /** Tracked file paths matching `file` (including via a symlink realpath). */
  match: (file: string) => string[];
  /** When a preview first asked for it, as in `Date.now()`. */
  firstAskedAt: (file: string) => number;
  /** When the first preview file was asked for, or 0 if none yet. */
  earliestAskedAt: () => number;
  /** The stamp of the file when a preview first asked for it. */
  firstStampOf: (file: string) => string | undefined;
  /** The bytes of the file when a preview first asked for it. */
  firstBytesOf: (file: string) => Buffer | null;
  /** The text of a script at that time. */
  firstTextOf: (file: string) => string | null;
  all: () => string[];
  /** Existing folders targeted by configured aliases. */
  aliasFolders: () => string[];
  /** A file of the previews contains the name of this file. */
  isNamed: (file: string) => boolean;
  hasUnresolvedSheetImport: () => boolean;
  /** Runs when a new address is noted for a file. */
  onNote: (listen: (file: string, address: string) => void) => void;
}

export function createPreviewFiles(
  root: string,
  aliases: () => readonly Alias[],
): PreviewFiles {
  /** Map from pathKey(file) to display path. */
  const display = new Map<string, string>();
  const addresses = new Map<string, Set<string>>();
  /** Maps pathKey(realpath) -> Set<pathKey(logicalFile)> for symlinked files. */
  const realLinks = new Map<string, Set<string>>();
  const firstAsked = new Map<
    string,
    {
      at: number;
      stamp: string | undefined;
      bytes: Buffer | null;
      text: string | null;
    }
  >();
  /** The files that a sheet imports, for the time of the sheet. */
  const imports = new Map<
    string,
    { stamp: string | undefined; files: string[]; unresolved: boolean }
  >();
  const noteListeners: ((file: string, address: string) => void)[] = [];
  const tsconfigTargets = createAliasFinder(root);
  let earliest = 0;

  function linkRealPath(file: string, key: string) {
    const real = realPathOf(file);
    if (real === null) return;
    const realKey = pathKey(real);
    if (realKey === key) return;
    const set = realLinks.get(realKey) ?? new Set();
    set.add(key);
    realLinks.set(realKey, set);
  }

  function recordFirst(file: string): string {
    const key = pathKey(file);
    if (!display.has(key)) display.set(key, file);
    linkRealPath(file, key);
    if (firstAsked.has(key)) return key;
    const at = Date.now();
    if (earliest === 0) earliest = at;
    const stamp = stampOf(file);
    const bytes = readBytes(file);
    const text =
      isScript(file) && bytes !== null ? bytes.toString("utf8") : null;
    firstAsked.set(key, { at, stamp, bytes, text });
    return key;
  }

  function keysFor(file: string): string[] {
    const key = pathKey(file);
    const found = new Set<string>([key]);
    for (const linked of realLinks.get(key) ?? []) found.add(linked);
    const real = realPathOf(file);
    if (real !== null) {
      const realKey = pathKey(real);
      for (const linked of realLinks.get(realKey) ?? []) found.add(linked);
    }
    return [...found];
  }

  function probeSheet(base: string): string | null {
    const folder = dirname(base);
    const name = basename(base);
    for (const one of [name, `_${name}`, `${name}/index`, `${name}/_index`])
      for (const extension of [
        "",
        ".css",
        ".scss",
        ".sass",
        ".less",
        ".styl",
        ".stylus",
        ".pcss",
        ".postcss",
      ]) {
        const file = join(folder, one + extension);
        if (isFile(file)) return pathOf(file);
      }
    return null;
  }

  function find(specifier: string, from: string): string | null {
    const loader = from.endsWith(".css") ? "css" : "sass";
    const text = withoutTilde(withoutQuery(specifier), loader);
    const alias = aliases().find(({ find: one }) =>
      typeof one === "string"
        ? one.endsWith("/")
          ? text.startsWith(one)
          : text === one || text.startsWith(`${one}/`)
        : text.search(one) !== -1,
    );
    if (alias) {
      const replaced = text.replace(alias.find, alias.replacement);
      const base = isAbsolute(replaced) ? replaced : resolve(root, replaced);
      return probeSheet(base);
    }
    // Root-relative Vite imports like `@import "/src/parts/tokens.css"` resolve from root.
    if (text.startsWith("/")) {
      return probeSheet(join(root, text)) ?? probeSheet(text);
    }
    if (!text.startsWith(".")) {
      for (const target of tsconfigTargets(text)) {
        const hit = probeSheet(target);
        if (hit !== null) return hit;
      }
    }
    const base = isAbsolute(text) ? text : join(dirname(from), text);
    return probeSheet(base) ?? packageSheet(text, from);
  }

  function packageSheet(specifier: string, from: string): string | null {
    if (specifier.startsWith(".") || isAbsolute(specifier)) return null;
    const parts = splitPackageSpecifier(specifier);
    const folder = parts && findPackageFolder(from, parts.name);
    if (!parts || !folder) return null;
    const manifest = readManifest(join(folder, "package.json"));
    const condition = from.endsWith(".less")
      ? "less"
      : SHEET_FILE.test(from)
        ? "sass"
        : "style";
    const target = resolveExportsSubpath(manifest.exports, parts.subpath, [
      condition,
      "style",
      "import",
      "browser",
      "development",
      "default",
    ]);
    const entry = (value: unknown) =>
      typeof value === "string" ? probeSheet(join(folder, value)) : null;
    const selected = entry(target);
    if (selected !== null && isSheet(selected)) return selected;
    if (parts.subpath !== ".") return entry(parts.subpath);
    for (const field of new Set([condition, "style", "sass", "less", "main"])) {
      const hit = entry(manifest[field]);
      if (hit !== null && isSheet(hit)) return hit;
    }
    return probeSheet(join(folder, "index"));
  }

  function importsOf(sheet: string): string[] {
    const key = pathKey(sheet);
    const stamp = stampOf(sheet);
    const known = imports.get(key);
    if (known !== undefined && known.stamp === stamp) return known.files;
    const text = readText(sheet) ?? "";
    const sources = fileSpecifiers(text, sheet);
    if (/\.styl(?:us)?$/.test(sheet))
      for (const match of text.matchAll(
        /^\s*@(?:import|require)\s+["']([^"']+)["']/gm,
      )) {
        const name = match[1];
        if (name)
          sources.push({
            text: name,
            start: match.index,
            end: match.index + match[0].length,
          });
      }
    const own = new Set<string>();
    let unresolved = [
      ...text.matchAll(
        /@(?:use|forward|import|require)\s+["']([a-z][a-z\d+.-]*):/gi,
      ),
    ].some(([, scheme]) => !/^(?:https?|data|sass|pkg)$/i.test(scheme ?? ""));
    for (const source of sources) {
      if (source.isUnclear) {
        unresolved = true;
        continue;
      }
      if (/^(?:https?:|data:|sass:|#|\/\/)/i.test(source.text)) continue;
      const found = find(source.text, sheet);
      if (found === null) {
        if (source.rule !== "asset") unresolved = true;
        continue;
      }
      const real = realPathOf(found);
      if (real !== null && !real.includes("/node_modules/")) own.add(real);
    }
    const names = [...own];
    imports.set(key, { stamp, files: names, unresolved });
    for (const file of names) recordFirst(file);
    return names;
  }

  /** Every file that a sheet leads to, without the sheet. */
  function closureOf(sheet: string): string[] {
    const found: string[] = [];
    const seen = new Set([pathKey(sheet)]);
    const open = [sheet];
    for (let one = open.pop(); one !== undefined; one = open.pop())
      for (const file of importsOf(one)) {
        const key = pathKey(file);
        if (seen.has(key)) continue;
        seen.add(key);
        found.push(file);
        if (isSheet(file)) open.push(file);
      }
    return found;
  }

  /** Each imported file key, with the sheet keys that the previews load. */
  function imported(): Map<string, Set<string>> {
    const found = new Map<string, Set<string>>();
    for (const sheetKey of addresses.keys()) {
      const sheet = display.get(sheetKey);
      if (sheet === undefined || !isSheet(sheet)) continue;
      for (const file of closureOf(sheet)) {
        const depKey = pathKey(file);
        found.set(depKey, (found.get(depKey) ?? new Set()).add(sheetKey));
      }
    }
    return found;
  }

  function lookupFirst(file: string) {
    for (const key of keysFor(file)) {
      const entry = firstAsked.get(key);
      if (entry !== undefined) return entry;
    }
    return undefined;
  }

  return {
    note(address) {
      const file = fileAtAddress(root, address);
      if (file === null) return;
      const key = recordFirst(file);
      const clean = cleanAddress(address);
      const known = addresses.get(key) ?? new Set();
      const isNewAddress = !known.has(clean);
      addresses.set(key, known.add(clean));
      // Record initial stamps of imported stylesheets when the parent loads.
      if (isSheet(file)) closureOf(file);
      if (isNewAddress) for (const listen of noteListeners) listen(file, clean);
    },
    addressesOf(file) {
      const deps = imported();
      const urls = new Set<string>();
      for (const key of keysFor(file)) {
        for (const url of addresses.get(key) ?? []) urls.add(url);
        for (const sheetKey of deps.get(key) ?? [])
          for (const url of addresses.get(sheetKey) ?? []) urls.add(url);
      }
      return [...urls];
    },
    sourcesOf(address) {
      const file = parseDevAddress(root, address);
      if (file === null) return [];
      return isSheet(file) ? [file, ...closureOf(file)] : [file];
    },
    has(file) {
      const deps = imported();
      return keysFor(file).some((key) => addresses.has(key) || deps.has(key));
    },
    match(file) {
      const deps = imported();
      const matched: string[] = [];
      for (const key of keysFor(file)) {
        if (!addresses.has(key) && !deps.has(key)) continue;
        const shown = display.get(key);
        if (shown !== undefined) matched.push(shown);
      }
      return matched;
    },
    firstAskedAt: (file) => lookupFirst(file)?.at ?? 0,
    earliestAskedAt: () => earliest,
    firstStampOf: (file) => lookupFirst(file)?.stamp,
    firstBytesOf: (file) => lookupFirst(file)?.bytes ?? null,
    firstTextOf: (file) => lookupFirst(file)?.text ?? null,
    all() {
      const keys = new Set([...addresses.keys(), ...imported().keys()]);
      return [...keys].flatMap((key) => {
        const shown = display.get(key);
        return shown !== undefined ? [shown] : [];
      });
    },
    aliasFolders() {
      const folders = new Map<string, string>();
      for (const { replacement } of aliases()) {
        const target = isAbsolute(replacement)
          ? pathOf(replacement)
          : pathOf(root, replacement);
        if (isDirectory(target)) folders.set(pathKey(target), target);
      }
      return [...folders.values()];
    },
    isNamed(file) {
      const name = basename(file);
      return [...addresses.keys()].some((key) => {
        const shown = display.get(key);
        return shown !== undefined && readText(shown)?.includes(name) === true;
      });
    },
    hasUnresolvedSheetImport() {
      imported();
      return [...imports.values()].some(({ unresolved }) => unresolved);
    },
    onNote(listen) {
      noteListeners.push(listen);
    },
  };
}

/** A path from the folder of the app, for the rule in `takeover.ts`. */
export const fromRoot = (root: string, file: string): string =>
  toPosixPath(relative(root, file));

function readManifest(file: string): Record<string, unknown> {
  try {
    const manifest: unknown = JSON.parse(readText(file) ?? "");
    if (
      typeof manifest === "object" &&
      manifest !== null &&
      !Array.isArray(manifest)
    )
      return Object.fromEntries(Object.entries(manifest));
  } catch {
    // A package manager may be replacing the file.
  }
  return {};
}
