/**
 * Says when a package that a preview can have loaded was replaced by another
 * version. Vite prepares a copy of each package once and keeps it until it
 * starts again. Plugins also keep the packages that they loaded.
 *
 * It follows every package that the app lists, and the packages behind those.
 * Vite's own list in `_metadata.json` is too short for this: style sheets,
 * plugins and packages inside a prepared one are not in it.
 */
import { realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathOf, readText, stampOf } from "./preview-files";

/** The files that an install writes, from Vite's list and the package managers. */
const LOCKFILES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "aube-lock.yaml",
  "nub.lock",
  "node_modules/.pnpm/lock.yaml",
  "node_modules/.modules.yaml",
  "node_modules/.package-lock.json",
  "node_modules/.yarn-state.yml",
  "node_modules/.yarn-integrity",
];
/** An install writes for seconds. It has ended when nothing changes for so long. */
const QUIET_MS = 1000;
const LISTS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

interface Installed {
  /** The real folder. */
  folder: string;
  /** Other for a file that was written again, also with the same version. */
  stamp: string;
  version: string | null;
}

/** One line of a `package.json`, and the package that it leads to. */
interface Listed {
  from: string;
  name: string;
  installed: Installed;
}

export type InstalledState =
  | { kind: "same" }
  /** An install runs, or has just ended. */
  | { kind: "waiting" }
  | { kind: "changed"; reason: string };

export interface InstalledPackages {
  /** Follows the packages that the `package.json` in this folder lists. */
  follow: (folder: string) => void;
  /** Compares with the packages of before. Cheap while no install runs. */
  look: () => InstalledState;
}

export function createInstalledPackages({
  root,
  waitMs,
  quietMs = QUIET_MS,
  now = Date.now,
}: {
  root: string;
  /** How long a package can be missing during an install. */
  waitMs: number;
  quietMs?: number;
  now?: () => number;
}): InstalledPackages {
  /** The folders that a loaded file has a `package.json` in. */
  const followed = new Set<string>();
  const listed = new Map<string, Listed>();
  /** The stamps after the last comparison. */
  let settled = new Map<string, string | undefined>();
  let install: {
    stamps: Map<string, string | undefined>;
    /** When a stamp changed last. */
    at: number;
  } | null = null;

  /** Adds what is new, and leaves the packages of before as they are. */
  function addNew() {
    const open = [...followed];
    const seen = new Set(open);
    for (let from = open.pop(); from !== undefined; from = open.pop())
      for (const name of namesIn(from, followed.has(from))) {
        const key = `${from}\0${name}`;
        const known = listed.get(key);
        const installed = known?.installed ?? find(name, from);
        if (installed === null) continue;
        if (known === undefined) listed.set(key, { from, name, installed });
        if (seen.has(installed.folder)) continue;
        seen.add(installed.folder);
        open.push(installed.folder);
      }
  }

  /** The stamp of each file that every install of a listed package changes. */
  function readStamps() {
    const stamps = new Map<string, string | undefined>();
    for (let folder = pathOf(root); ; folder = dirname(folder)) {
      for (const name of LOCKFILES) {
        const file = join(folder, name);
        stamps.set(file, stampOf(file));
      }
      if (dirname(folder) === folder) break;
    }
    for (const { from, name } of listed.values()) {
      if (!followed.has(from)) continue;
      const file = join(folderOf(name, from) ?? from, "package.json");
      stamps.set(`${from}\0${name}`, stampOf(file));
    }
    return stamps;
  }

  /** The packages of before that are other ones now, or gone. */
  function compare(): { gone: Listed | null; reason: string | null } {
    const isThere = new Map<string, boolean>();
    let gone: Listed | null = null;
    for (const one of listed.values()) {
      const { from, name, installed } = one;
      if (!isThere.has(from))
        isThere.set(
          from,
          followed.has(from) ||
            stampOf(join(from, "package.json")) !== undefined,
        );
      // Then the line that led to this folder says so.
      if (!isThere.get(from)) continue;
      const next = find(name, from);
      if (next === null) {
        gone ??= one;
        continue;
      }
      if (next.folder === installed.folder && next.stamp === installed.stamp)
        continue;
      return {
        gone: null,
        reason:
          next.version === installed.version
            ? `The package ${name} was installed again.`
            : `The package ${name} changed from ${installed.version} to ${next.version}.`,
      };
    }
    return { gone, reason: gone && `The package ${gone.name} is gone.` };
  }

  return {
    follow(folder) {
      if (followed.has(folder)) return;
      followed.add(folder);
      addNew();
      if (install === null) settled = readStamps();
    },
    look() {
      const stamps = readStamps();
      if (install === null) {
        if (isSame(stamps, settled)) return { kind: "same" };
        install = { stamps, at: now() };
        return { kind: "waiting" };
      }
      if (!isSame(stamps, install.stamps)) {
        install = { stamps, at: now() };
        return { kind: "waiting" };
      }
      const quiet = now() - install.at;
      if (quiet < quietMs) return { kind: "waiting" };
      const isLate = quiet > waitMs;
      const hasGap = [...settled].some(
        ([key, stamp]) => stamp !== undefined && !stamps.get(key),
      );
      if (hasGap && !isLate) return { kind: "waiting" };
      const { gone, reason } = compare();
      if (gone !== null && !isLate) return { kind: "waiting" };
      if (reason !== null) return { kind: "changed", reason };
      addNew();
      settled = readStamps();
      install = null;
      return { kind: "same" };
    },
  };
}

function isSame(
  left: ReadonlyMap<string, string | undefined>,
  right: ReadonlyMap<string, string | undefined>,
): boolean {
  return (
    left.size === right.size &&
    [...left].every(([key, stamp]) => right.get(key) === stamp)
  );
}

/** The folder of a package in `node_modules`, where Node looks for it. */
function folderOf(name: string, from: string): string | null {
  for (let folder = from; ; folder = dirname(folder)) {
    const found = join(folder, "node_modules", name);
    if (statSync(join(found, "package.json"), { throwIfNoEntry: false }))
      return found;
    if (dirname(folder) === folder) return null;
  }
}

function find(name: string, from: string): Installed | null {
  const link = folderOf(name, from);
  if (link === null) return null;
  try {
    const folder = realpathSync.native(link);
    const file = join(folder, "package.json");
    // Not the time of the last status change. A package manager that links its
    // files changes that one in every project.
    const { ino, mtimeMs, size } = statSync(file);
    const { version } = readManifest(file);
    return {
      folder,
      stamp: `${ino} ${mtimeMs} ${size}`,
      version: typeof version === "string" ? version : null,
    };
  } catch {
    // The install replaces it now.
    return null;
  }
}

function namesIn(folder: string, isFollowed: boolean): string[] {
  const manifest = readManifest(join(folder, "package.json"));
  const lists = LISTS.filter((one) => isFollowed || one !== "devDependencies");
  return [
    ...new Set(
      lists.flatMap((list) => {
        const names = manifest[list];
        return isRecord(names) ? Object.keys(names) : [];
      }),
    ),
  ];
}

function readManifest(file: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readText(file) ?? "");
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
