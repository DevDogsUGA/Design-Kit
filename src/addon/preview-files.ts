/** Which files of the app the open previews have, and through which address. */
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  fileSpecifiers,
  SCRIPT_FILE,
  SHEET_FILE,
  STYLE_FILE,
  withoutQuery,
  withoutTilde,
} from "../core/imports";
import { toPosixPath } from "../core/stories";
import { APPROVALS_FOLDER, DESIGN_FILE_NAME } from "../review/contract";

/** As in Vite's `resolve.alias`. */
export interface Alias {
  find: string | RegExp;
  replacement: string;
}

export const isSheet = (file: string): boolean =>
  STYLE_FILE.test(file) || SHEET_FILE.test(file);
export const isScript = (file: string): boolean => SCRIPT_FILE.test(file);

/** A path in the form that this folder compares, also on Windows. */
export const pathOf = (...parts: string[]): string =>
  toPosixPath(resolve(...parts));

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

/** The file behind an address of the dev server, or null for anything else. */
export function fileAtAddress(root: string, address: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(new URL(address, "http://localhost").pathname);
  } catch {
    return null;
  }
  if (/^\/@(?!fs\/)|\/node_modules\/|\0/.test(path)) return null;
  const outside = path.startsWith("/@fs/") ? path.slice("/@fs".length) : null;
  // `/@fs/C:/app/a.ts` on Windows, and `/@fs/home/app/a.ts` elsewhere.
  const file =
    outside === null
      ? pathOf(join(root, path))
      : pathOf(outside.replace(/^\/(?=[a-z]:)/i, ""));
  return isFile(file) ? file : null;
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
  has: (file: string) => boolean;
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
  /** A file of the previews contains the name of this file. */
  isNamed: (file: string) => boolean;
  /** Runs when a new address is noted for a file. */
  onNote: (listen: (file: string, address: string) => void) => void;
}

export function createPreviewFiles(
  root: string,
  aliases: () => readonly Alias[],
): PreviewFiles {
  const addresses = new Map<string, Set<string>>();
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
  const imports = new Map<string, { stamp: string | undefined; files: string[] }>();
  const noteListeners: ((file: string, address: string) => void)[] = [];
  let earliest = 0;

  function recordFirst(file: string) {
    if (firstAsked.has(file)) return;
    const at = Date.now();
    if (earliest === 0) earliest = at;
    const stamp = stampOf(file);
    const bytes = readBytes(file);
    const text = isScript(file) && bytes !== null ? bytes.toString("utf8") : null;
    firstAsked.set(file, { at, stamp, bytes, text });
  }

  function find(specifier: string, from: string): string | null {
    const loader = from.endsWith(".css") ? "css" : "sass";
    const text = withoutTilde(withoutQuery(specifier), loader);
    const alias = aliases().find(({ find: one }) =>
      typeof one === "string"
        ? text === one || text.startsWith(`${one}/`)
        : text.search(one) !== -1,
    );
    const path = alias ? text.replace(alias.find, alias.replacement) : text;
    const base = isAbsolute(path) ? path : join(dirname(from), path);
    const folder = dirname(base);
    const name = base.slice(folder.length + 1);
    for (const one of [name, `_${name}`, `${name}/index`, `${name}/_index`])
      for (const extension of ["", ".css", ".scss", ".sass", ".less"]) {
        const file = join(folder, one + extension);
        if (isFile(file)) return pathOf(file);
      }
    return null;
  }

  function importsOf(sheet: string): string[] {
    const stamp = stampOf(sheet);
    const known = imports.get(sheet);
    if (known !== undefined && known.stamp === stamp) return known.files;
    const files = fileSpecifiers(readText(sheet) ?? "", sheet).flatMap(
      ({ text }) => find(text, sheet) ?? [],
    );
    const own = files.filter((file) => !file.includes("/node_modules/"));
    imports.set(sheet, { stamp, files: own });
    for (const file of own) recordFirst(file);
    return own;
  }

  /** Each imported file, with the sheets that the previews load. */
  function imported(): Map<string, Set<string>> {
    const found = new Map<string, Set<string>>();
    for (const sheet of [...addresses.keys()].filter(isSheet)) {
      const open = [sheet];
      const seen = new Set(open);
      for (let one = open.pop(); one !== undefined; one = open.pop())
        for (const file of importsOf(one)) {
          if (seen.has(file)) continue;
          seen.add(file);
          found.set(file, (found.get(file) ?? new Set()).add(sheet));
          if (isSheet(file)) open.push(file);
        }
    }
    return found;
  }

  return {
    note(address) {
      const file = fileAtAddress(root, address);
      if (file === null) return;
      recordFirst(file);
      const clean = cleanAddress(address);
      const known = addresses.get(file) ?? new Set();
      const isNewAddress = !known.has(clean);
      addresses.set(file, known.add(clean));
      if (isSheet(file)) {
        // Record initial stamps of imported stylesheets when the parent loads.
        const open = [file];
        const seen = new Set(open);
        for (let one = open.pop(); one !== undefined; one = open.pop())
          for (const dep of importsOf(one)) {
            if (seen.has(dep)) continue;
            seen.add(dep);
            if (isSheet(dep)) open.push(dep);
          }
      }
      if (isNewAddress) for (const listen of noteListeners) listen(file, clean);
    },
    addressesOf(file) {
      const sheets = imported().get(file) ?? [];
      return [file, ...sheets].flatMap((one) => [
        ...(addresses.get(one) ?? []),
      ]);
    },
    has: (file) => addresses.has(file) || imported().has(file),
    firstAskedAt: (file) => firstAsked.get(file)?.at ?? 0,
    earliestAskedAt: () => earliest,
    firstStampOf: (file) => firstAsked.get(file)?.stamp,
    firstBytesOf: (file) => firstAsked.get(file)?.bytes ?? null,
    firstTextOf: (file) => firstAsked.get(file)?.text ?? null,
    all: () => [...new Set([...addresses.keys(), ...imported().keys()])],
    isNamed(file) {
      const name = file.slice(file.lastIndexOf("/") + 1);
      return [...addresses.keys()].some((one) => readText(one)?.includes(name));
    },
    onNote(listen) {
      noteListeners.push(listen);
    },
  };
}

/** A path from the folder of the app, for the rule in `takeover.ts`. */
export const fromRoot = (root: string, file: string): string =>
  toPosixPath(relative(root, file));
