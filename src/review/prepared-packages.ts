/**
 * Vite keeps a prepared copy of each package that the previews import, and sees
 * only a change of the lockfile or of its own settings. This says when a package
 * behind a copy has changed in another way, so Vite has to prepare them again.
 */
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { sha256 } from "../core/files";
import { toPosixPath } from "../core/stories";
import { findPackageFolder } from "../core/theme-files";
import { REVIEW_CACHE } from "../storybook/review-settings";
import type { StartFiles } from "./item-files";
import { isRecord, readList, readRecord } from "./values";

export interface PreparedPackages {
  /** Compares these files with the ones of the last start that worked. */
  mustPrepare: (files: StartFiles) => boolean;
  /** The Storybook that started with the last files works. */
  save: () => void;
}

interface Stamps {
  /** Every `node_modules`, and linked packages outside the repository. */
  installed: string;
  /** By folder of a package in the repository, from the app. */
  workspace: Record<string, string>;
}

const LIST = "_metadata.json";
const isInstalled = (path: string) => path.split(sep).includes("node_modules");

export function createPreparedPackages(appDir: string): PreparedPackages {
  const app = realPathOf(appDir) ?? resolve(appDir);
  const cache = join(app, REVIEW_CACHE);
  const file = join(cache, "package-stamps");
  let last: Stamps | null = null;

  return {
    mustPrepare(files) {
      const packageOf = findPackages(files);
      const now = stampsOf(files, app, packageOf);
      last = now;
      const before = readStamps(file);
      if (before === null || before.installed !== now.installed) return true;
      const changed = Object.keys({
        ...before.workspace,
        ...now.workspace,
      }).filter((key) => before.workspace[key] !== now.workspace[key]);
      if (changed.length === 0) return false;
      const isAppChanged = changed.includes("");
      const isOtherChanged = changed.some((key) => key !== "");
      const sources = readSources(cache);
      if (sources === null) return isOtherChanged;
      const isWorkspace = (path: string) =>
        !isInstalled(path) && packageOf(path) !== null;
      const own = sources.filter(isWorkspace);
      const isApp = (path: string) => packageOf(path) === app;
      if (isAppChanged && own.some(isApp)) return true;
      // A value that the bundler put in place leaves no trace in a map. So one
      // workspace package in a copy counts for all of them.
      return (
        isOtherChanged &&
        (own.length > 0 || canReachWorkspace(sources, isWorkspace))
      );
    },
    save() {
      if (last === null) return;
      try {
        mkdirSync(cache, { recursive: true });
        const temp = `${file}.${randomUUID()}`;
        writeFileSync(temp, JSON.stringify(last));
        renameSync(temp, file);
      } catch {
        console.warn(
          "Design-Kit could not save the stamps of the installed packages.",
        );
      }
    },
  };
}

const keyOf = (app: string, folder: string) =>
  toPosixPath(relative(app, folder));

/** Finds the nearest folder with a `package.json` in the repository. */
function findPackages({ stamps }: StartFiles) {
  const known = new Map<string, string | null>();
  for (const path of stamps.keys())
    if (basename(path) === "package.json")
      known.set(dirname(path), dirname(path));
  return function packageOf(path: string): string | null {
    const folder = dirname(path);
    let found = known.get(folder);
    if (found === undefined) {
      found = folder === dirname(folder) ? null : packageOf(folder);
      known.set(folder, found);
    }
    return found;
  };
}

function stampsOf(
  { stamps, packages, root }: StartFiles,
  app: string,
  packageOf: (path: string) => string | null,
): Stamps {
  const installed: string[] = [];
  const workspace = new Map<string, string[]>();
  const add = (path: string, stamp: string) => {
    const folder = packageOf(path);
    if (folder === null) return;
    const key = keyOf(app, folder);
    const lines = workspace.get(key) ?? [];
    lines.push(`${keyOf(app, path)} ${stamp}`);
    workspace.set(key, lines);
  };
  for (const [path, stamp] of stamps) if (!isInstalled(path)) add(path, stamp);
  for (const [folder, hash] of packages.folders)
    // The rest is what Git ignores in a linked package, such as `dist/`.
    if (isInstalled(folder) || !folder.startsWith(root + sep))
      installed.push(`${keyOf(app, folder)} ${hash}`);
    else add(folder, hash);
  const hashOf = (lines: string[]) => sha256(lines.sort().join("\n"));
  return {
    installed: hashOf(installed),
    workspace: Object.fromEntries(
      [...workspace].map(([key, lines]) => [key, hashOf(lines)]),
    ),
  };
}

function readStamps(file: string): Stamps | null {
  const value = readJson(file);
  if (!isRecord(value) || typeof value.installed !== "string") return null;
  const workspace = readRecord(value.workspace, (entry) =>
    typeof entry === "string" ? entry : null,
  );
  return workspace && { installed: value.installed, workspace };
}

/**
 * True when an installed package behind a copy depends on a workspace package, at
 * any depth. A map does not name a file of which the copy has only a value.
 */
function canReachWorkspace(
  sources: readonly string[],
  isWorkspace: (path: string) => boolean,
): boolean {
  const manifests = new Set(sources.flatMap((one) => manifestOf(one) ?? []));
  // A set also visits what the loop adds.
  for (const manifest of manifests) {
    const content = readJson(manifest);
    if (!isRecord(content)) continue;
    const names = [
      content.dependencies,
      content.peerDependencies,
      content.optionalDependencies,
    ].flatMap((list) => (isRecord(list) ? Object.keys(list) : []));
    for (const name of names) {
      const folder = findPackageFolder(manifest, name);
      const found = folder && realPathOf(join(folder, "package.json"));
      if (!found) continue;
      if (isWorkspace(found)) return true;
      manifests.add(found);
    }
  }
  return false;
}

/** The `package.json` of the installed package that has the file. */
function manifestOf(file: string): string | null {
  const parts = file.split(sep);
  const at = parts.lastIndexOf("node_modules") + 1;
  const name = parts[at];
  if (at === 0 || name === undefined) return null;
  const end = at + (name.startsWith("@") ? 2 : 1);
  return [...parts.slice(0, end), "package.json"].join(sep);
}

/**
 * The files that Vite has a copy of, from its list and from the map next to each
 * copy. Null when nobody finds the list, or when a map does not say it.
 */
function readSources(cache: string): string[] | null {
  const lists = [
    // The folder that `createStorybookMain` gives to Vite.
    join(cache, "deps"),
    // The one of Storybook, by its version and a key.
    ...foldersIn(join(cache, "storybook"))
      .flatMap(foldersIn)
      .map((folder) => join(folder, "sb-vite/deps")),
  ].flatMap((folder) => {
    const list = readJson(join(folder, LIST));
    if (!isRecord(list) || !isRecord(list.optimized)) return [];
    const entries = Object.values(list.optimized).flatMap((entry) =>
      isRecord(entry) && typeof entry.src === "string" ? [entry.src] : [],
    );
    const mapped = readMaps(folder);
    return [
      mapped &&
        [...new Set([...entries, ...mapped])].map((path) => {
          const source = resolve(folder, path);
          return realPathOf(source) ?? source;
        }),
    ];
  });
  if (lists.length === 0) return null;
  const known = lists.flatMap((list) => (list === null ? [] : [list]));
  return known.length < lists.length ? null : known.flat();
}

/** Every line of a copy that only passes on what another copy has. */
const PASSES_ON =
  /^(import .+ from "\.\/[^"]+";|import "\.\/[^"]+";|export (default \w+\(\)|\{[^{}]*\}( from "\.\/[^"]+")?|\* from "\.\/[^"]+");|)$/;

/** Paths from the folder. Null when a copy with code of its own has no map. */
function readMaps(folder: string): string[] | null {
  const found: string[] = [];
  for (const name of namesIn(folder)) {
    if (!/\.[cm]?js$/.test(name)) continue;
    const map = readJson(join(folder, `${name}.map`));
    const sources = isRecord(map)
      ? readList(map.sources, (one) => (typeof one === "string" ? one : null))
      : null;
    if (sources) found.push(...sources);
    else if (!passesOn(join(folder, name))) return null;
  }
  return found;
}

/** Vite writes no map for such a copy. */
function passesOn(copy: string): boolean {
  try {
    return readFileSync(copy, "utf8")
      .split("\n")
      .every((line) => PASSES_ON.test(line));
  } catch {
    return false;
  }
}

function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

function foldersIn(folder: string): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => join(folder, name));
  } catch {
    return [];
  }
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function realPathOf(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}
