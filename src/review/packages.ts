/** Finds the files behind imports of packages, as Vite does. */
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  resolveExportsSubpath,
  splitPackageSpecifier,
} from "../core/theme-files";
import { stampOf } from "./stamp";
import { isRecord } from "./values";

/** Storybook runs Vite's dev server. The order comes from the package. */
const SCRIPT_CONDITIONS = [
  "storybook",
  "browser",
  "module",
  "import",
  "development",
  "default",
];
const STYLE_CONDITIONS = [
  "style",
  "browser",
  "import",
  "development",
  "default",
];

export interface FoundPackage {
  name: string;
  /** The real folder of the package. */
  folder: string;
  /** What the import stands for. Null when the package does not export it. */
  target: string | null;
}

export interface PackageFinder {
  /** Null when the package is not installed. `path` has no query. */
  find: (path: string, from: string, isStyle: boolean) => FoundPackage | null;
  /** The folder and the name of the package that a file belongs to. */
  packageOf: (file: string) => { name: string; folder: string } | null;
  /**
   * Looks again at each `package.json` that an answer depends on. After an
   * install, every answer is new and `version` is another one.
   */
  refresh: () => void;
  version: () => number;
}

type Manifest = Record<string, unknown>;

export function createPackageFinder(): PackageFinder {
  /** Every `package.json` that was looked for, also the ones that are not there. */
  const stamps = new Map<string, string | null>();
  const manifests = new Map<string, Manifest | null>();
  const folders = new Map<string, string | null>();
  const answers = new Map<string, FoundPackage | null>();
  let version = 0;

  function readManifest(folder: string): Manifest | null {
    const file = join(folder, "package.json");
    let manifest = manifests.get(file);
    if (manifest !== undefined) return manifest;
    const stamp = stampOf(file);
    stamps.set(file, stamp);
    manifest = null;
    if (stamp !== null) {
      try {
        const value: unknown = JSON.parse(readFileSync(file, "utf8"));
        manifest = isRecord(value) ? value : {};
      } catch {
        // Vite reports a damaged file. The folder is still a package.
        manifest = {};
      }
    }
    manifests.set(file, manifest);
    return manifest;
  }

  function packageOf(file: string) {
    for (let folder = dirname(file); ; folder = dirname(folder)) {
      const name = readManifest(folder)?.name;
      if (typeof name === "string") return { name, folder };
      if (folder === dirname(folder)) return null;
    }
  }

  function findFolder(name: string, start: string): string | null {
    const key = `${name}\n${start}`;
    let found = folders.get(key);
    if (found !== undefined) return found;
    found = null;
    // A package can import itself by its name.
    const own = packageOf(join(start, "file"));
    if (own?.name === name) found = own.folder;
    for (let folder = start; found === null; folder = dirname(folder)) {
      const candidate = join(folder, "node_modules", name);
      if (readManifest(candidate)) found = realpathSync(candidate);
      if (folder === dirname(folder)) break;
    }
    folders.set(key, found);
    return found;
  }

  function findTarget(folder: string, subpath: string, isStyle: boolean) {
    const manifest = readManifest(folder) ?? {};
    if (manifest.exports !== undefined) {
      const target = resolveExportsSubpath(
        manifest.exports,
        subpath,
        isStyle ? STYLE_CONDITIONS : SCRIPT_CONDITIONS,
      );
      return target?.startsWith("./") ? join(folder, target) : null;
    }
    if (subpath !== ".") return join(folder, subpath);
    const main = [
      ...(isStyle ? [manifest.style] : [manifest.module]),
      manifest.main,
    ].find((entry) => typeof entry === "string");
    return join(folder, main ?? "index.js");
  }

  return {
    find(path, from, isStyle) {
      const start = dirname(from);
      const key = `${isStyle ? "css" : "js"}\n${path}\n${start}`;
      let answer = answers.get(key);
      if (answer !== undefined) return answer;
      const parts = splitPackageSpecifier(path);
      const folder = parts && findFolder(parts.name, start);
      answer =
        parts && folder
          ? {
              name: parts.name,
              folder,
              target: findTarget(folder, parts.subpath, isStyle),
            }
          : null;
      answers.set(key, answer);
      return answer;
    },
    packageOf,
    refresh() {
      const isSame = [...stamps].every(
        ([file, stamp]) => stampOf(file) === stamp,
      );
      if (isSame) return;
      version += 1;
      for (const map of [stamps, manifests, folders, answers]) map.clear();
    },
    version: () => version,
  };
}
