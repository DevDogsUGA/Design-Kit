/**
 * Finds the files of a public folder that the text of another file names by their
 * address, such as `src="/images/logo.png"`. No import leads to such a file. It
 * reads only the files of a commit, and it runs none of them.
 *
 * It looks for addresses in the whole text, also in comments. So it can count a
 * file too many. When code adds a part of the address, every file that fits the
 * rest counts: one with the start of `/icons/${name}.svg`, and one with the end
 * of `${BASE}/helmet.png`. It misses an address that only code puts together.
 */
import { dirname, posix, resolve } from "node:path";
import { MDX_FILE, SCRIPT_FILE, SHEET_FILE, STYLE_FILE } from "../core/imports";
import type { CommitFiles } from "./commit-files";
import { listPublicFiles } from "./public-folders";

/** Ends an address in code, HTML, CSS or Markdown. */
const DELIMITER = /[\s"'`()<>{}[\],;=?#\\|*]/;
const TOKEN = /[^\s"'`()<>{}[\],;=?#\\|*]+/g;
const TEXT_FILES = [
  ...[SCRIPT_FILE, MDX_FILE, STYLE_FILE, SHEET_FILE],
  /\.(json|html?|svg|xml|webmanifest|txt|md)$/i,
];
/** The text before a token that code adds something to, as in `${a}/b` or `a + "/b"`. */
const AFTER_CODE = /\}$|\+\s*["'`]$/;
const RELATIVE = /^(\.\.?\/)+/;
/** A longer text is no address, but for example a picture in the code. */
const LONGEST_ADDRESS = 1000;

export interface PublicFiles {
  /** The public files that `file` names, also through one another. */
  namedBy: (file: string) => readonly string[];
}

export function createPublicFiles(
  commit: CommitFiles,
  appDir: string,
): PublicFiles {
  const byAddress = listPublicFiles(commit, appDir);
  const addresses = [...byAddress.keys()].sort();
  const withDelimiter = addresses.filter((address) => DELIMITER.test(address));
  /** For a public file, the start of every address in the same folder. */
  const foldersOf = new Map<string, Set<string>>();
  for (const [address, files] of byAddress)
    for (const file of files.flatMap(withTarget)) {
      const folders = foldersOf.get(file) ?? new Set();
      foldersOf.set(file, folders);
      folders.add(address.slice(0, address.lastIndexOf("/") + 1));
    }
  const direct = new Map<string, readonly string[]>();
  const known = new Map<string, readonly string[]>();

  /** The link counts, and so does the file behind it. */
  function withTarget(file: string): string[] {
    const behind = commit.follow(file)?.file;
    return behind === undefined ? [file] : [file, behind];
  }

  /** True when an import can lead there, so it is no address. */
  const isBesideFile = (file: string, path: string, isStart: boolean) =>
    isStart
      ? commit.isFolder(resolve(dirname(file), path.replace(/[^/]*$/, "")))
      : commit.isFile(resolve(dirname(file), path));

  /** Every address in the text, without those that it only starts. */
  function addressesIn(text: string, file: string): Set<string> {
    const found = new Set<string>();
    const folders = [...(foldersOf.get(file) ?? [])];
    const addStart = (start: string) => {
      for (const address of addresses)
        if (address.startsWith(start)) found.add(address);
    };
    for (const address of withDelimiter) {
      const names = [
        address,
        ...folders
          .filter((folder) => address.startsWith(folder))
          .map((folder) => address.slice(folder.length)),
      ];
      if (
        names.some(
          (name) => text.includes(name) || text.includes(encodeURI(name)),
        )
      )
        found.add(address);
    }
    const seen = new Set<string>();
    for (const match of text.matchAll(TOKEN)) {
      const [token] = match;
      const isRelative = RELATIVE.test(token);
      if (
        token.length > LONGEST_ADDRESS ||
        (token.startsWith(".") && !isRelative)
      )
        continue;
      const end = match.index + token.length;
      const start = startOf(token, text.slice(end, end + 20));
      const isAfterCode = AFTER_CODE.test(
        text.slice(Math.max(0, match.index - 20), match.index),
      );
      // A text can repeat a token many times, with the same result.
      const key = `${isAfterCode} ${start} ${token}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // A sentence can end after the address.
      const path = decode(token.replace(/[.:!]+$/, ""));

      // The browser reads the address in a public file from the folder of it.
      for (const folder of path.startsWith("/") ? [] : folders) {
        const whole = join(folder, path);
        if (byAddress.has(whole)) found.add(whole);
        const wholeStart = start === null ? "" : join(folder, start);
        if (wholeStart.includes("/")) addStart(wholeStart);
      }
      if (isRelative) {
        // Elsewhere it reads one from the address of the page.
        if (
          folders.length === 0 &&
          !isBesideFile(file, start ?? path, start !== null)
        ) {
          const [address, first] = [path, start].map((one) =>
            one?.replace(RELATIVE, ""),
          );
          if (first?.includes("/")) addStart(first);
          if (address && start === null && byAddress.has(address))
            found.add(address);
        }
        continue;
      }

      // Every file of the public folder has a start without a folder.
      const first = start?.replace(/^\//, "");
      const hasStart = first?.includes("/") === true;
      if (hasStart)
        for (const address of addresses)
          if (
            address.startsWith(first!) ||
            (isAfterCode && address.includes(`/${first}`))
          )
            found.add(address);
      // Code can add the folders before it. An end without a dot is a word.
      if (isAfterCode && !hasStart && path.includes(".")) {
        const end = `/${path.replace(/^\//, "")}`;
        for (const address of addresses)
          if (address.endsWith(end)) found.add(address);
      }
      const parts = path.split("/");
      // The app can be below a base path. The longest address is the right one.
      const at = parts.findIndex((_, index) => {
        const address = parts.slice(index).join("/");
        // A name without a dot, such as "robots", is also a normal word, and the
        // end of an import. So it counts only after a slash at the start.
        const isAddress =
          address.includes(".") || (index === 1 && path.startsWith("/"));
        return isAddress && byAddress.has(address);
      });
      if (at >= 0) found.add(parts.slice(at).join("/"));
    }
    return found;
  }

  function directlyIn(file: string): readonly string[] {
    let files = direct.get(file);
    if (!files) {
      const isText = TEXT_FILES.some((pattern) => pattern.test(file));
      const text = isText ? (commit.readText(file) ?? "") : "";
      files = [...addressesIn(text, file)].flatMap((address) =>
        (byAddress.get(address) ?? []).flatMap(withTarget),
      );
      direct.set(file, files);
    }
    return files;
  }

  return {
    namedBy(file) {
      if (byAddress.size === 0) return [];
      let files = known.get(file);
      if (!files) {
        const found = new Set(directlyIn(file));
        // A picture can name another one. A set also visits what the loop adds.
        for (const one of found)
          for (const next of directlyIn(one)) found.add(next);
        files = [...found];
        known.set(file, files);
      }
      return files;
    },
  };
}

/**
 * The start of an address that code completes, as in `/icons/${name}.svg` or
 * `"/icons/" + name`. Null for every other token.
 */
function startOf(token: string, after: string): string | null {
  const isTemplate = token.endsWith("$") && after.startsWith("{");
  if (!isTemplate && !/^["'`]\s*\+/.test(after)) return null;
  return decode(isTemplate ? token.slice(0, -1) : token);
}

/** Also for a path that leads above the public folder. */
const join = (folder: string, path: string): string =>
  posix.join("/", folder, path).slice(1);

function decode(path: string): string {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}
