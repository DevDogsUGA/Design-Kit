/** Stamps the installed files Storybook can use before its builder starts. */
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha256 } from "../core/files";
import { fromRoot, pathOf, readText, stampOf } from "./preview-files";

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
const LISTS = ["dependencies", "optionalDependencies", "peerDependencies"];
const QUIET_MS = 300;

interface Package {
  folder: string;
  version: string;
  /** Includes the link that selected this package. */
  entry: string;
}

interface Snapshot {
  packages: Map<string, Package>;
  files: Map<string, string>;
  locks: Map<string, string | undefined>;
}

export type InstalledState =
  | { kind: "same" }
  | { kind: "waiting" }
  | { kind: "changed"; reason: string; file: string };

export interface InstalledPackages {
  follow: (folder: string) => void;
  look: () => InstalledState;
  fingerprint: () => string;
}

/** Keep the stamps of before, including while an install pauses. */
export function createInstalledPackages({
  root,
  quietMs = QUIET_MS,
  now = Date.now,
}: {
  root: string;
  /** Kept for callers that also set a watcher timeout. */
  waitMs?: number;
  quietMs?: number;
  now?: () => number;
}): InstalledPackages {
  const followed = new Set(ancestors(pathOf(root)));
  const manifests = new Map<
    string,
    { stamp: string | undefined; value: Manifest }
  >();
  /** Vite can retain a package for this run after its declaration is removed. */
  const resolvedNames = new Map<string, Set<string>>();
  let pending: { at: number; key: string } | null = null;

  function manifest(folder: string): Manifest {
    const file = join(folder, "package.json");
    const stamp = stampOf(file);
    const before = manifests.get(folder);
    if (before && before.stamp === stamp) return before.value;
    const value = readManifest(file);
    manifests.set(folder, { stamp, value });
    return value;
  }

  function scan(): Snapshot {
    const packages = new Map<string, Package>();
    const files = new Map<string, string>();
    const locks = new Map<string, string | undefined>();
    const seen = new Set(followed);
    const queue = [...followed];
    const installed = new Set<string>();
    for (const from of queue) {
      const info = manifest(from);
      const local = !from.split("/").includes("node_modules");
      if (local)
        for (const lock of LOCKFILES) {
          const file = join(from, lock);
          locks.set(file, stampOf(file));
        }
      const keys = local ? [...LISTS, "devDependencies"] : LISTS;
      const known = resolvedNames.get(from) ?? new Set<string>();
      const names = new Set([
        ...known,
        ...keys.flatMap((key) => info.names.get(key) ?? []),
      ]);
      for (const name of names) {
        const resolved = find(name, from);
        if (resolved === null) continue;
        known.add(name);
        resolvedNames.set(from, known);
        const { folder, entry } = resolved;
        const version = manifest(folder).version;
        packages.set(`${from}\0${name}`, { ...resolved, version });
        if (
          entry.split("/").includes("node_modules") &&
          folder.split("/").includes("node_modules")
        )
          installed.add(folder);
        if (seen.has(folder)) continue;
        seen.add(folder);
        queue.push(folder);
        if (!folder.split("/").includes("node_modules"))
          for (const parent of ancestors(dirname(folder))) {
            if (seen.has(parent)) continue;
            seen.add(parent);
            queue.push(parent);
          }
      }
    }
    for (const folder of installed) stampTree(folder, files);
    return { packages, files, locks };
  }

  let before = scan();

  return {
    follow(folder) {
      const added = ancestors(pathOf(folder)).filter(
        (parent) => !followed.has(parent),
      );
      if (added.length === 0) return;
      for (const parent of added) followed.add(parent);
      const previousFolders = new Set(
        [...before.packages.values()].map(({ folder }) => folder),
      );
      const current = scan();
      // A new scope must never replace the stamps of an older one.
      for (const [key, pkg] of current.packages)
        if (!before.packages.has(key)) before.packages.set(key, pkg);
      for (const [file, stamp] of current.files)
        if (
          !ancestors(dirname(file)).some((parent) =>
            previousFolders.has(parent),
          )
        )
          before.files.set(file, stamp);
    },
    look() {
      const current = scan();
      const change = findChange(before, current);
      if (change === null) {
        before = current;
        pending = null;
        return { kind: "same" };
      }
      const key = JSON.stringify([
        change,
        current.files.get(change.file),
        [...current.locks],
      ]);
      const at = now();
      if (pending?.key !== key) pending = { at, key };
      return at - pending.at < quietMs
        ? { kind: "waiting" }
        : {
            kind: "changed",
            ...change,
            reason: change.reason.replace(
              change.file,
              fromRoot(root, change.file),
            ),
          };
    },
    fingerprint() {
      return sha256(
        JSON.stringify([
          [...before.packages]
            .filter(([, pkg]) => pkg.folder.split("/").includes("node_modules"))
            .sort(),
          [...before.files].sort(),
        ]),
      );
    },
  };
}

function findChange(
  before: Snapshot,
  current: Snapshot,
): { file: string; reason: string } | null {
  const known = new Set<string>();
  for (const [key, previous] of before.packages) {
    const name = key.slice(key.indexOf("\0") + 1);
    const next = current.packages.get(key);
    if (
      next &&
      next.folder === previous.folder &&
      next.version === previous.version
    ) {
      if (previous.folder.split("/").includes("node_modules"))
        known.add(previous.folder);
      continue;
    }
    const file = join(next?.folder ?? previous.folder, "package.json");
    const reason = !next
      ? `The package ${name} is gone.`
      : next.version === previous.version
        ? `The package ${name} was installed again.`
        : `The package ${name} changed from ${previous.version} to ${next.version}.`;
    return { file, reason };
  }
  for (const [file, stamp] of before.files)
    if (current.files.get(file) !== stamp && stampOf(file) !== stamp)
      return edited(file);
  // Adding a file inside an existing package can change its imports too.
  const seen = new Set<string>();
  for (const file of current.files.keys()) {
    if (before.files.has(file)) continue;
    for (const folder of ancestors(dirname(file))) {
      if (known.has(folder)) return edited(file);
      if (seen.has(folder)) break;
      seen.add(folder);
    }
  }
  return null;
}

function edited(file: string) {
  return { file, reason: `An installed file changed. ${file}` };
}

function ancestors(folder: string): string[] {
  const found = [];
  for (let current = pathOf(folder); ; current = pathOf(dirname(current))) {
    found.push(current);
    if (pathOf(dirname(current)) === current) return found;
  }
}

/** Follow dependencies where Node resolves them, including pnpm's real folders. */
function find(
  name: string,
  from: string,
): Pick<Package, "entry" | "folder"> | null {
  for (const folder of ancestors(from)) {
    const entry = pathOf(folder, "node_modules", name);
    if (!statSync(join(entry, "package.json"), { throwIfNoEntry: false }))
      continue;
    try {
      return { entry, folder: pathOf(realpathSync.native(entry)) };
    } catch {
      return null;
    }
  }
  return null;
}

function stampTree(
  folder: string,
  stamps: Map<string, string>,
  seen = new Set<string>(),
) {
  let entries;
  try {
    const real = realpathSync.native(folder);
    if (seen.has(real)) return;
    seen.add(real);
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules") continue;
    const file = join(folder, entry.name);
    if (entry.isDirectory()) stampTree(file, stamps, seen);
    else {
      const link = entry.isSymbolicLink()
        ? lstatSync(file, { throwIfNoEntry: false })
        : undefined;
      const stamp = stampOf(file);
      if (
        entry.isSymbolicLink() &&
        statSync(file, { throwIfNoEntry: false })?.isDirectory()
      )
        stampTree(file, stamps, seen);
      if (stamp !== undefined || link)
        stamps.set(
          file,
          link ? `${stamp ?? ""} ${link.ctimeMs} ${link.ino}` : (stamp ?? ""),
        );
    }
  }
}

interface Manifest {
  names: Map<string, string[]>;
  version: string;
}

function readManifest(file: string): Manifest {
  const names = new Map<string, string[]>();
  try {
    const value: unknown = JSON.parse(readText(file) ?? "");
    if (isRecord(value)) {
      for (const key of [...LISTS, "devDependencies"]) {
        const list = value[key];
        if (isRecord(list)) names.set(key, Object.keys(list));
      }
      return {
        names,
        version: typeof value.version === "string" ? value.version : "unknown",
      };
    }
  } catch {
    // A package manager may be replacing the file now.
  }
  return { names, version: "unknown" };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
