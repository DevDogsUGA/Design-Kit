/**
 * The files of one commit that nobody trusts yet, and the packages of a checkout
 * that somebody trusts. The source reader looks through this at the head of a
 * pull request.
 *
 * Git's index says which files the commit has. So a file that a build wrote does
 * not exist here, a `.gitignore` in the commit changes nothing, and a folder
 * `node_modules` in the commit counts for no import.
 */
import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import {
  basename,
  dirname,
  join,
  normalize,
  relative,
  resolve,
  sep,
} from "node:path";
import type { FileHost } from "../core/paths";
import { toPosixPath } from "../core/stories";
import { runCommand } from "../core/transaction";
import { FOREIGN } from "./repository";

export interface CommitFiles extends FileHost {
  /** The real path of the folder with the commit. */
  root: string;
  /** The real path of the trusted checkout. It can be the same folder. */
  installed: string;
  /** True for a path in `root` and outside node_modules, also without a file. */
  isSource: (path: string) => boolean;
  /**
   * Where a path really leads: into the trusted checkout for a path in
   * node_modules, and back into the commit for a package of the repository.
   */
  locate: (path: string) => string;
  /**
   * Says why nobody can see the content behind a path: the path itself or a
   * folder above it is a link or a submodule. Null for every other path.
   */
  hiddenBy: (path: string) => string | null;
  /** Git's id of a link or a submodule. Null for a file. */
  idOf: (path: string) => string | null;
  /**
   * The links from `path` on, and the file of the commit at their end. Null when
   * `path` is no link of the commit, or leads to something else.
   */
  follow: (path: string) => { links: string[]; file: string } | null;
  /**
   * The file or folder of the commit behind a path, also when a folder above it
   * is a link. The path itself without a link, and null when nothing is there.
   */
  behindLinks: (path: string) => string | null;
  /** Everything that the commit has in a folder, sorted. */
  list: (folder: string) => string[];
  /** File names directly in one folder, sorted. */
  namesIn: (folder: string) => readonly string[];
  /**
   * The same, and what the links in it lead to. `outside` has the links that
   * lead out of the commit or to nothing.
   */
  listAll: (folder: string) => { files: string[]; outside: string[] };
  /** True when the commit has its own copy of a package that `from` can import. */
  hasOwnCopy: (name: string, from: string) => boolean;
  /** A path from the root of the repository, with forward slashes. */
  nameOf: (path: string) => string;
}

type Entry =
  | { kind: "file" }
  | { kind: "link"; id: string }
  | { kind: "submodule"; id: string };

/** Linux stops after 40 links too. */
const MOST_LINKS = 40;
const LINK_MODE = "120000";
const SUBMODULE_MODE = "160000";

/**
 * Throws when Git cannot say which files the commit has. `withNew` adds the files
 * that nobody has added to Git yet and that Git does not ignore. The studio needs
 * them, because the same files are in the commit later.
 */
export async function readCommitFiles(options: {
  root: string;
  installed: string;
  withNew?: boolean;
}): Promise<CommitFiles> {
  const root = realpathSync.native(options.root);
  const installed = realpathSync.native(options.installed);
  const entries = await readIndex(root);
  if (options.withNew)
    for (const path of await listNewFiles(root))
      entries.set(path, { kind: "file" });
  const paths = [...entries.keys()].sort();
  const folders = new Set<string>([root]);
  const ownCopies = new Set<string>();
  const namesByFolder = new Map<string, string[]>();
  for (const path of paths) {
    const parent = dirname(path);
    const siblings = namesByFolder.get(parent) ?? [];
    siblings.push(basename(path));
    namesByFolder.set(parent, siblings);
    for (let folder = parent; !folders.has(folder); folder = dirname(folder))
      folders.add(folder);
    const copy = /^.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+/i.exec(
      path,
    );
    if (copy) ownCopies.add(copy[0]);
    // A link or a submodule can hold every package, or every one of a scope.
    if (/[\\/]node_modules([\\/]@[^\\/]+)?$/i.test(path)) ownCopies.add(path);
  }
  const isNested = isInside(root, installed) && installed !== root;
  const kinds = new Map<string, Entry["kind"] | null>();
  /** Folders node_modules outside the trusted checkout that its links lead to. */
  const stores = new Set<string>();

  const isSource = (path: string) =>
    isInside(root, path) &&
    !(isNested && isInside(installed, path)) &&
    !FOREIGN.test(toPosixPath(path.slice(root.length)));

  /** What the commit has at a path, if that is on the disk too. */
  function kindOf(path: string): Entry["kind"] | null {
    let kind = kinds.get(path);
    if (kind !== undefined) return kind;
    const entry = entries.get(path);
    kind = entry?.kind ?? null;
    if (kind === "file") {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      // Someone can replace a file, or a folder above it, with a link.
      if (!stat) kind = null;
      else if (!stat.isFile() || realpathSync.native(path) !== path)
        kind = "link";
    }
    kinds.set(path, kind);
    return kind;
  }

  function locate(anyPath: string): string {
    // On Windows, TypeScript and import suffixes such as "/index.ts" bring
    // forward slashes, and Git's list has the other ones.
    const path = normalize(anyPath);
    if (isSource(path)) return path;
    const inCommit =
      isInside(root, path) && !(isNested && isInside(installed, path));
    const trusted = inCommit ? join(installed, relative(root, path)) : path;
    // The settings of a trusted package can name a folder of the repository.
    if (isInstalledSource(trusted))
      return join(root, relative(installed, trusted));
    if (!existsSync(trusted)) return trusted;
    const real = realpathSync.native(trusted);
    if (isInstalledSource(real)) return join(root, relative(installed, real));
    const [store] = /^.*[\\/]node_modules(?=[\\/])/i.exec(real) ?? [];
    if (store && isTrusted(trusted)) stores.add(store);
    return real;
  }

  const isInstalledSource = (path: string) =>
    isInside(installed, path) &&
    !FOREIGN.test(toPosixPath(path.slice(installed.length)));

  /**
   * A path outside the commit has to be in node_modules of the trusted checkout,
   * or in a store that a link there leads to.
   */
  const isTrusted = (path: string) =>
    (isInside(installed, path) && !isInstalledSource(path)) ||
    [...stores].some((store) => isInside(store, path));

  function isFile(path: string): boolean {
    const at = locate(path);
    if (isSource(at)) return kindOf(at) !== null;
    return (
      isTrusted(at) &&
      (statSync(at, { throwIfNoEntry: false })?.isFile() ?? false)
    );
  }

  function list(folder: string): string[] {
    return paths.filter((path) => isInside(folder, path));
  }

  return {
    ...{ root, installed, isSource, locate, isFile, list },
    namesIn: (folder) => namesByFolder.get(folder) ?? [],
    isFolder(path) {
      const at = locate(path);
      if (isSource(at)) return folders.has(at);
      return (
        isTrusted(at) &&
        (statSync(at, { throwIfNoEntry: false })?.isDirectory() ?? false)
      );
    },
    readText(path) {
      const at = locate(path);
      const isReadable = isSource(at) ? kindOf(at) === "file" : isFile(at);
      return isReadable ? readFileSync(at, "utf8") : undefined;
    },
    realPath: locate,
    checkReference(path, from) {
      // Someone trusts the settings in a package of the trusted checkout.
      if (!isSource(locate(from))) return;
      const reason = isInside(root, path)
        ? (hiddenBy(path) ?? hiddenBy(`${path}.json`))
        : `${path} is outside the repository`;
      if (reason)
        throw new Error(
          `Nobody can read the settings that ${nameOf(locate(from))} refers to. ${reason}.`,
        );
    },
    hiddenBy,
    idOf(path) {
      const entry = entries.get(path);
      return entry && entry.kind !== "file" ? entry.id : null;
    },
    follow(path) {
      const links: string[] = [];
      let at = path;
      while (entries.get(at)?.kind === "link" && !links.includes(at)) {
        links.push(at);
        at = resolve(dirname(at), readLink(at));
      }
      return links.length > 0 && isSource(at) && kindOf(at) === "file"
        ? { links, file: at }
        : null;
    },
    behindLinks(path) {
      let at = path;
      // A loop of links has no end.
      for (let count = 0; count < MOST_LINKS; count += 1) {
        const link = isInside(root, at) ? firstLink(at) : null;
        if (link === null)
          return isSource(at) && (folders.has(at) || kindOf(at) === "file")
            ? at
            : null;
        at = resolve(dirname(link), readLink(link), relative(link, at));
      }
      return null;
    },
    listAll(folder) {
      const files = new Set(list(folder));
      const outside: string[] = [];
      // A set also visits what the loop adds.
      for (const path of files) {
        if (kindOf(path) !== "link") continue;
        const target = resolve(dirname(path), readLink(path));
        const behind = isSource(target) ? list(target) : [];
        if (behind.length === 0) outside.push(path);
        for (const entry of behind) files.add(entry);
      }
      return { files: [...files].sort(), outside };
    },
    hasOwnCopy(name, from) {
      if (ownCopies.size === 0) return false;
      for (let at = dirname(from); isInside(root, at); at = dirname(at)) {
        const folder = join(at, "node_modules");
        const own = [folder, join(folder, dirname(name)), join(folder, name)];
        if (own.some((path) => ownCopies.has(path))) return true;
      }
      return false;
    },
    nameOf,
  };

  /** The link at the path or at the highest folder above it. */
  function firstLink(path: string): string | null {
    let link: string | null = null;
    for (let at = path; at !== root && isInside(root, at); at = dirname(at))
      if (entries.get(at)?.kind === "link") link = at;
    return link;
  }

  function hiddenBy(path: string): string | null {
    for (let at = path; isInside(root, at); at = dirname(at)) {
      const kind = kindOf(at);
      if (kind === "link" || kind === "submodule")
        return `${nameOf(at)} is a ${kind}`;
    }
    return null;
  }

  function nameOf(path: string): string {
    return toPosixPath(relative(root, path));
  }
}

/** True for the folder itself too. */
export const isInside = (folder: string, path: string): boolean =>
  path === folder ||
  path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/** With `core.symlinks=false`, Git writes the path of a link into a file. */
function readLink(path: string): string {
  return lstatSync(path).isSymbolicLink()
    ? readlinkSync(path)
    : readFileSync(path, "utf8");
}

async function readIndex(root: string): Promise<Map<string, Entry>> {
  if (!existsSync(join(root, ".git")))
    throw new Error(
      `${root} is not the top folder of a Git checkout, so nothing says which files the commit has.`,
    );
  const entries = new Map<string, Entry>();
  for (const line of await listWithGit(root, ["--stage"])) {
    const match = /^(\d+) ([0-9a-f]+) \d\t([^]+)$/.exec(line);
    if (!match) continue;
    const [, mode, id = "", path = ""] = match;
    // The hashes use forward slashes, so "a\b" would pass for "a/b".
    if (path.includes("\\"))
      throw new Error(`A name with a backslash is not supported: "${path}"`);
    entries.set(
      join(root, path),
      mode === LINK_MODE
        ? { kind: "link", id }
        : mode === SUBMODULE_MODE
          ? { kind: "submodule", id }
          : { kind: "file" },
    );
  }
  return entries;
}

/** A path that ends with a slash is another repository in this one. */
const listNewFiles = async (root: string): Promise<string[]> =>
  (await listWithGit(root, ["--others", "--exclude-standard"]))
    .filter((path) => path !== "" && !/\/$|\\/.test(path))
    .map((path) => join(root, path));

async function listWithGit(
  root: string,
  flags: readonly string[],
): Promise<string[]> {
  const { status, stdout, stderr, error } = await runCommand(
    "git",
    ["ls-files", ...flags, "-z"],
    {
      cwd: root,
      // A Git hook sets these, and they would name another repository.
      env: {
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined,
      },
    },
  );
  if (status !== 0)
    throw new Error(
      `Git cannot list the files in ${root}: ${error?.message ?? stderr.trim()}`,
    );
  return stdout.split("\0");
}
