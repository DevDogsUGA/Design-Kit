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
import { dirname, join, posix, resolve } from "node:path";
import { MDX_FILE, SCRIPT_FILE, SHEET_FILE, STYLE_FILE } from "../core/imports";
import { toPosixPath } from "../core/stories";
import { type CommitFiles, isInside } from "./commit-files";

/** Ends an address in code, HTML, CSS or Markdown. */
const DELIMITER = /[\s"'`()<>{}[\],;=?#\\|*]/;
const TOKEN = /[^\s"'`()<>{}[\],;=?#\\|*]+/g;
const TEXT_FILES = [
  ...[SCRIPT_FILE, MDX_FILE, STYLE_FILE, SHEET_FILE],
  /\.(json|html?|svg|xml|webmanifest|txt|md)$/i,
];
/** The text before a token that code adds something to, as in `${a}/b` or `a + "/b"`. */
const AFTER_CODE = /\}$|\+\s*["'`]$/;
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
  /** By the address without the slash at its start. */
  const byAddress = new Map<string, string[]>();
  for (const folder of findPublicFolders(commit, appDir))
    for (const file of commit.list(folder)) {
      if (!commit.isSource(file) || !commit.isFile(file)) continue;
      const address = toPosixPath(file.slice(folder.length + 1));
      byAddress.set(address, [...(byAddress.get(address) ?? []), file]);
    }
  const addresses = [...byAddress.keys()].sort();
  const withDelimiter = addresses.filter((address) => DELIMITER.test(address));
  const direct = new Map<string, readonly string[]>();
  const known = new Map<string, readonly string[]>();

  /** Every address in the text, without those that it only starts. */
  function addressesIn(text: string): Set<string> {
    const found = new Set<string>();
    for (const address of withDelimiter)
      if (text.includes(address) || text.includes(encodeURI(address)))
        found.add(address);
    for (const match of text.matchAll(TOKEN)) {
      const [token] = match;
      // An import covers a path that starts at the file.
      if (token.length > LONGEST_ADDRESS || token.startsWith(".")) continue;
      const end = match.index + token.length;
      const start = startOf(token, text.slice(end, end + 20));
      const isAfterCode = AFTER_CODE.test(
        text.slice(Math.max(0, match.index - 20), match.index),
      );
      if (start !== null)
        for (const address of addresses)
          if (
            address.startsWith(start) ||
            (isAfterCode && address.includes(`/${start}`))
          )
            found.add(address);
      // A sentence can end after the address.
      const path = decode(token.replace(/[.:!]+$/, ""));
      // Code can add the folders before it. An end without a dot is a word.
      if (isAfterCode && start === null && path.includes(".")) {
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
      files = [...addressesIn(text)].flatMap((address) =>
        // The link counts, and so does the file behind it.
        (byAddress.get(address) ?? []).flatMap((one) => {
          const behind = commit.follow(one)?.file;
          return behind === undefined ? [one] : [one, behind];
        }),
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
 * `"/icons/" + name`. Null without a folder in it, because every file of the
 * public folder would have that start.
 */
function startOf(token: string, after: string): string | null {
  const isTemplate = token.endsWith("$") && after.startsWith("{");
  if (!isTemplate && !/^["'`]\s*\+/.test(after)) return null;
  const start = decode(isTemplate ? token.slice(0, -1) : token);
  const path = start.replace(/^\//, "");
  return path.includes("/") ? path : null;
}

/**
 * The folder `public` of the app, and each one that the config of Vite or
 * Storybook names as text. Only running the config would show the others.
 */
function findPublicFolders(commit: CommitFiles, appDir: string): string[] {
  const storybook = join(appDir, ".storybook");
  const names = commit.list(appDir).flatMap((file) => {
    const isVite =
      dirname(file) === appDir &&
      /^vite\.config\.[cm]?[jt]s$/.test(posix.basename(toPosixPath(file)));
    const isStorybook =
      dirname(file) === storybook &&
      /^main\.[cm]?[jt]sx?$/.test(posix.basename(toPosixPath(file)));
    if (!isVite && !isStorybook) return [];
    const text = commit.readText(file) ?? "";
    const lists = isVite
      ? text.matchAll(/\bpublicDir\s*:\s*("[^"\n]*"|'[^'\n]*'|`[^`\n]*`)/g)
      : text.matchAll(/\bstaticDirs\s*:\s*\[([^\]]*)\]/g);
    return [...lists].flatMap(([, value = ""]) =>
      [...value.matchAll(/["'`]([^"'`\n]+)["'`]/g)].map(([, path = ""]) =>
        resolve(dirname(file), path),
      ),
    );
  });
  const folders = [join(appDir, "public"), ...names].filter(
    (folder) =>
      isInside(commit.root, folder) &&
      // The code of the app is no public folder, whatever the config says.
      !isInside(folder, join(appDir, "src")) &&
      commit.isFolder(folder),
  );
  return [...new Set(folders)];
}

function decode(path: string): string {
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}
