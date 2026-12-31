/**
 * Every file of the installed packages, as one text for each folder. A walk can
 * take seconds, so it works in short turns and the server answers in between.
 */
import {
  type Dirent,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  type Stats,
  statSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { toPosixPath } from "../core/stories";
import { type RunCommand, sha256 } from "../core/transaction";
import { isInside } from "./commit-files";

export interface PackageFiles {
  /** By folder with files, a hash of the names, sizes and times in it. */
  folders: ReadonlyMap<string, string>;
  /** Changes with every one of them. */
  hash: string;
  files: number;
  /** The longest time that the server could not answer. */
  longestTurnMs: number;
}

export interface PackageFilesOptions {
  /** The root of the repository, or the app without one. */
  root: string;
  appDir: string;
  /** The folders that can have a `node_modules`. */
  folders: Iterable<string>;
  run: RunCommand;
  turnMs?: number;
}

/** How long a walk works before it lets the server answer. */
const TURN_MS = 15;
/** Tools write these while a preview shows, and no preview loads them. */
const CACHES = new Set([
  ...[".cache", ".tmp", ".vite", ".vite-temp", ".vitest", ".vitest-cache"],
]);
/** The notes of a package manager about its last run. */
const NOTES =
  /^\.(modules\.yaml|package-lock\.json|yarn-state\.yml|yarn-integrity|pnpm-workspace-state.*)$/;
/** A type check writes it, and no preview loads it. */
const BUILD_INFO = /\.tsbuildinfo$/;
const PACKAGES = "node_modules";

export async function readPackageFiles({
  root,
  appDir,
  folders,
  run,
  turnMs = TURN_MS,
}: PackageFilesOptions): Promise<PackageFiles> {
  const found = new Map<string, string>();
  const visited = new Set<string>();
  const linked = new Set<string>();
  let files = 0;
  let longestTurnMs = 0;
  let turn = performance.now();
  /** Runs often, because one folder can have thousands of files. */
  async function rest() {
    const took = performance.now() - turn;
    if (took < turnMs) return;
    longestTurnMs = Math.max(longestTurnMs, took);
    await nextTurn();
    turn = performance.now();
  }

  async function walk(start: string) {
    const queue = [start];
    for (let folder = queue.pop(); folder !== undefined; folder = queue.pop()) {
      if (visited.has(folder)) continue;
      visited.add(folder);
      const lines: string[] = [];
      const isPackages = basename(folder) === PACKAGES;
      for (const entry of entriesIn(folder)) {
        const { name } = entry;
        const path = join(folder, name);
        if (isPackages && (CACHES.has(name) || NOTES.test(name))) continue;
        if (entry.isDirectory()) queue.push(path);
        else if (!BUILD_INFO.test(name)) {
          files += 1;
          const stamp = entry.isSymbolicLink() ? linkStamp(path) : null;
          if (stamp) linked.add(path);
          lines.push(`${name}\0${stamp ?? fileStamp(statOf(path))}`);
        }
        await rest();
      }
      // A type check can make a folder that has nothing for a preview.
      if (lines.length > 0) found.set(folder, sha256(lines.sort().join("\n")));
      await rest();
    }
  }

  for (const folder of folders)
    if (isFolder(join(folder, PACKAGES))) await walk(join(folder, PACKAGES));

  // A set also visits what the loop adds, such as the links of a linked package.
  const seen = new Set<string>();
  for (const link of linked) {
    const target = realPathOf(link);
    if (target === null || seen.has(target) || visited.has(target)) continue;
    seen.add(target);
    if (!isFolder(target)) continue;
    if (!isInside(root, target)) {
      await walk(packagesAround(target) ?? target);
      continue;
    }
    // Git knows the other files of the package, and the source reader has them.
    for (const path of await listIgnored(target, run)) {
      if (isInside(appDir, path) || isInside(path, appDir)) continue;
      if (isFolder(path)) await walk(path);
      else if (!BUILD_INFO.test(path)) {
        files += 1;
        found.set(path, fileStamp(statOf(path)));
      }
      await rest();
    }
  }
  const lines: string[] = [];
  for (const [folder, hash] of found) {
    lines.push(`${toPosixPath(relative(root, folder))} ${hash}`);
    await rest();
  }
  longestTurnMs = Math.max(longestTurnMs, performance.now() - turn);
  await nextTurn();
  return {
    folders: found,
    hash: sha256(lines.sort().join("\n")),
    files,
    longestTurnMs,
  };
}

/** Each folder with another state, also one that is new or gone. */
export function changedFolders(
  before: PackageFiles,
  after: PackageFiles,
): string[] {
  if (before.hash === after.hash) return [];
  return [...new Set([...before.folders.keys(), ...after.folders.keys()])]
    .filter(
      (folder) => before.folders.get(folder) !== after.folders.get(folder),
    )
    .sort();
}

/**
 * A package manager gives one file to many projects with hard links. Each new
 * link changes the time of the last change in all of them, and not the content.
 * So a file with several links gives the time of its last write.
 */
const fileStamp = (stat: Stats | undefined): string =>
  stat
    ? `${stat.size} ${stat.nlink > 1 ? `w${stat.mtimeMs}` : stat.ctimeMs} ${stat.ino}`
    : "gone";

function linkStamp(path: string): string | null {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isSymbolicLink()) return null;
  try {
    return `link ${readlinkSync(path)} ${stat.ctimeMs} ${stat.ino}`;
  } catch {
    return null;
  }
}

const statOf = (path: string) => statSync(path, { throwIfNoEntry: false });
const isFolder = (path: string): boolean =>
  statOf(path)?.isDirectory() === true;

function entriesIn(folder: string): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    // A package manager replaces the folder at this moment.
    return [];
  }
}

function realPathOf(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/**
 * The folder with the package and everything that it can import, for a package
 * manager that keeps all packages in one place outside the repository.
 */
function packagesAround(folder: string): string | null {
  for (let at = folder; at !== dirname(at); at = dirname(at))
    if (basename(at) === PACKAGES) return at;
  return null;
}

/** Files, and folders where Git ignores everything. */
async function listIgnored(folder: string, run: RunCommand): Promise<string[]> {
  const { stdout } = await run(
    "git",
    [
      ...["ls-files", "-z", "--others", "--ignored", "--exclude-standard"],
      ...["--directory", "--", "."],
    ],
    { cwd: folder },
  );
  return stdout
    .split("\0")
    .filter((name) => name !== "")
    .map((name) => join(folder, ...name.split("/").filter(Boolean)))
    .filter((path) => !path.split(sep).includes(PACKAGES))
    .filter((path) => basename(path) !== ".design-kit");
}
