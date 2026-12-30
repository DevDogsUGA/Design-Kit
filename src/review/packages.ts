/** Finds the files behind imports of packages, as Vite does. */
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Loader } from "../core/imports";
import { STORYBOOK_CONDITIONS } from "../core/paths";
import {
  resolveExportsSubpath,
  resolveImportsEntry,
  splitPackageSpecifier,
} from "../core/theme-files";
import type { CommitFiles } from "./commit-files";
import {
  createPackageVersions,
  type PackageVersions,
} from "./package-versions";
import { stampOf } from "./stamp";
import { isRecord } from "./values";

/** Storybook runs Vite's dev server. The order comes from the package. */
const SCRIPT_CONDITIONS = [
  ...STORYBOOK_CONDITIONS,
  "browser",
  "module",
  "import",
  "development",
  "default",
];
/** Vite looks for a style sheet with its own list, and without Storybook's. */
const STYLE_CONDITIONS = ["style", "import", "development", "default"];
const CONDITIONS: Record<Loader, readonly string[]> = {
  script: SCRIPT_CONDITIONS,
  css: STYLE_CONDITIONS,
  sass: ["sass", ...STYLE_CONDITIONS],
  "sass-use": ["sass", ...STYLE_CONDITIONS],
  "sass-import": ["sass", ...STYLE_CONDITIONS],
  less: ["less", ...STYLE_CONDITIONS],
};

/** The dev server and a build differ in one condition. */
const conditionsOf = (loader: Loader, isProduction: boolean) =>
  CONDITIONS[loader].map((name) =>
    isProduction && name === "development" ? "production" : name,
  );

/** The fields of a package.json without `exports` that name its main file. */
function mainFieldsOf(loader: Loader): string[] {
  switch (loader) {
    case "script":
      return ["module", "main"];
    case "css":
      return ["style", "main"];
    case "less":
      return ["less", "style", "main"];
    // `main` is a script, and Vite does not look there.
    case "sass":
    case "sass-use":
    case "sass-import":
      return ["sass", "style"];
    default: {
      const _exhaustive: never = loader;
      return _exhaustive;
    }
  }
}

export interface FoundPackage {
  name: string;
  /** The real folder of the package. */
  folder: string;
  /** What the import stands for. Null when the package does not export it. */
  target: string | null;
  /** True when the package exports only types under this path. */
  isType: boolean;
}

export interface PackageFinder {
  /**
   * Null when the package is not installed. `path` has no query. The answer is
   * the one of the dev server, or of a build with `isProduction`.
   */
  find: (
    path: string,
    from: string,
    loader: Loader,
    isProduction?: boolean,
  ) => FoundPackage | null;
  /**
   * What an import such as "#lib/date" stands for: a path or a package, as seen
   * from `from`. Null when the nearest `package.json` does not have it.
   */
  findImport: (
    path: string,
    from: string,
    loader: Loader,
    isProduction?: boolean,
  ) => { target: string; from: string } | null;
  /** The folder and the name of the package that a file belongs to. */
  packageOf: (file: string) => { name: string; folder: string } | null;
  /** Only for a commit, whose package.json files can ask for other versions. */
  versions?: PackageVersions;
  /**
   * Looks again at each `package.json` that an answer depends on. After an
   * install, every answer is new and `version` is another one.
   */
  refresh: () => void;
  version: () => number;
}

type Manifest = Record<string, unknown>;

/**
 * With `commit`, packages come only from its trusted checkout, and the folder of
 * a package of the repository is the one in the commit.
 */
export function createPackageFinder(commit?: CommitFiles): PackageFinder {
  /** Every `package.json` that was looked for, also the ones that are not there. */
  const stamps = new Map<string, string | null>();
  const manifests = new Map<string, Manifest | null>();
  const folders = new Map<string, string | null>();
  const answers = new Map<string, FoundPackage | null>();
  const versions = commit && createPackageVersions(commit);
  let version = 0;

  function readManifest(folder: string): Manifest | null {
    const file = join(folder, "package.json");
    let manifest = manifests.get(file);
    if (manifest !== undefined) return manifest;
    // A build can write a package.json too, and that one is not in the commit.
    if (commit?.isSource(file) && commit.readText(file) === undefined) {
      // Nobody follows a link here, and the reader reports it.
      manifest = commit.isFile(file) ? {} : null;
      manifests.set(file, manifest);
      return manifest;
    }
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
      if (folder === dirname(folder) || folder === commit?.root) return null;
    }
  }

  /** Looks in `node_modules` of this folder, and then of each one above it. */
  function findFolder(name: string, folder: string): string | null {
    const key = `${name}\n${folder}`;
    let found = folders.get(key);
    if (found === undefined) {
      const wanted = join(folder, "node_modules", name);
      const candidate = commit ? commit.locate(wanted) : wanted;
      const above = dirname(folder);
      const isThere = commit?.isSource(candidate) || readManifest(candidate);
      found = isThere
        ? commit
          ? candidate
          : realpathSync.native(candidate)
        : above === folder || folder === commit?.root
          ? null
          : findFolder(name, above);
      folders.set(key, found);
    }
    return found;
  }

  function findTarget(
    folder: string,
    subpath: string,
    loader: Loader,
    isProduction: boolean,
  ): Pick<FoundPackage, "target" | "isType"> {
    const manifest = readManifest(folder) ?? {};
    const { exports } = manifest;
    if (exports !== undefined) {
      const target = resolveExportsSubpath(
        exports,
        subpath,
        conditionsOf(loader, isProduction),
      );
      return target?.startsWith("./")
        ? { target: join(folder, target), isType: false }
        : {
            target: null,
            isType: resolveExportsSubpath(exports, subpath, ["types"]) !== null,
          };
    }
    if (subpath !== ".")
      return { target: join(folder, subpath), isType: false };
    const main = mainFieldsOf(loader)
      .map((name) => manifest[name])
      .find((entry) => typeof entry === "string");
    // Without a field for it, Sass gets the index file of the folder.
    const other = loader.startsWith("sass") ? "." : "index.js";
    return { target: join(folder, main ?? other), isType: false };
  }

  return {
    find(path, from, loader, isProduction = false) {
      const start = dirname(from);
      const key = `${loader} ${isProduction}\n${path}\n${start}`;
      let answer = answers.get(key);
      if (answer !== undefined) return answer;
      const parts = splitPackageSpecifier(path);
      // A package can import itself by its name.
      const own = parts && packageOf(from);
      let folder =
        own?.name === parts?.name
          ? own?.folder
          : parts && findFolder(parts.name, start);
      if (
        parts &&
        folder &&
        commit?.isSource(from) &&
        !commit.isSource(folder)
      ) {
        const [first, ...others] = versions?.foldersOf(parts.name, from) ?? [];
        // With two of them, only an install can say which one it is.
        if (first !== undefined && others.length === 0) folder = first;
      }
      answer =
        parts && folder
          ? {
              name: parts.name,
              folder,
              ...findTarget(folder, parts.subpath, loader, isProduction),
            }
          : null;
      answers.set(key, answer);
      return answer;
    },
    findImport(path, from, loader, isProduction = false) {
      let folder = dirname(from);
      while (
        !readManifest(folder) &&
        folder !== dirname(folder) &&
        folder !== commit?.root
      )
        folder = dirname(folder);
      const imports = readManifest(folder)?.imports;
      const target = isRecord(imports)
        ? resolveImportsEntry(imports, path, conditionsOf(loader, isProduction))
        : null;
      return target === null
        ? null
        : { target, from: join(folder, "package.json") };
    },
    packageOf,
    ...(versions && { versions }),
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
