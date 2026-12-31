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
import { REVIEW_CACHE } from "../storybook/review-settings";
import type { StartFiles } from "./item-files";
import { isRecord, readRecord } from "./values";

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
      const sources = readSources(cache);
      const counted =
        sources === null
          ? Object.keys({ ...before.workspace, ...now.workspace }).filter(
              (key) => key !== "",
            )
          : sources
              .filter((source) => !isInstalled(source))
              .flatMap((source) => packageOf(source) ?? [])
              .map((folder) => keyOf(app, folder));
      return counted.some(
        (key) => before.workspace[key] !== now.workspace[key],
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

/** The files that Vite has a copy of. Null when nobody finds its list. */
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
    return [
      Object.values(list.optimized).flatMap((entry) => {
        if (!isRecord(entry) || typeof entry.src !== "string") return [];
        const source = resolve(folder, entry.src);
        return [realPathOf(source) ?? source];
      }),
    ];
  });
  return lists.length === 0 ? null : lists.flat();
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
