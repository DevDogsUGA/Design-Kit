/**
 * Gives each preview the code of its time, and says which previews an edit makes
 * old. It knows an edit from two places: the watcher of the builder, and the
 * stamps of the files when a preview opens. The watcher can be seconds late, and
 * the builder would then give the new preview the old code.
 */
import { readdirSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Edit } from "../review/frame-messages";
import { WATCHER_WAIT_MS } from "../storybook/review-settings";
import {
  fromRoot,
  isScript,
  pathKey,
  pathOf,
  type PreviewFiles,
  stampOf,
} from "./preview-files";
import { createSettler, sourceIn } from "./settle";
import { canTakeOver } from "./takeover";

export { sourceIn };

export type FileEvent = "add" | "change" | "unlink";

const LOOK_MS = 25;
/** The clock of a file system can be a little behind. */
const CLOCK_MS = 100;
const KEPT_EDITS = 500;
const MAX_SCAN_FILES = 5000;
const IGNORED_FOLDERS = new Set([
  "node_modules",
  ".git",
  ".design-kit",
  "design-approvals",
  "storybook-static",
  "dist",
  "build",
  ".next",
  ".cache",
]);

export interface EditsOptions {
  root: string;
  files: PreviewFiles;
  /** From `listExtensions`. */
  extensions: () => readonly string[];
  /** Pairs of draft and approved folders that are never takeover rivals. */
  separateFolders?: readonly (readonly [string, string])[];
  /** What the builder serves at an address now. Null for an error. */
  ask: (address: string) => Promise<string | null>;
  tell: (edit: Edit) => void;
  /** Starts Storybook again. It may still return. */
  restart: (reason: string) => void;
  waitMs?: number;
}

export interface Edits {
  /** The watcher of the builder reported a file. */
  report: (event: FileEvent, path: string) => void;
  /**
   * Waits until a new preview gets the code of now, and returns its number. Null
   * when Storybook has to start again first.
   */
  open: () => Promise<number | null>;
  /** The edits after a number. Null when they are no longer known. */
  since: (number: number) => Edit[] | null;
}

export function createEdits({
  root,
  files,
  extensions,
  separateFolders = [],
  ask,
  tell,
  restart,
  waitMs = WATCHER_WAIT_MS,
}: EditsOptions): Edits {
  /** The state of a file that the builder reported through its watcher. */
  const known = new Map<string, { stamp: string; look: number }>();
  /** Loaded files verified to match what the builder serves before any watcher report. */
  const verified = new Set<string>();
  /** Counts what the builder said, so a preview knows what came after it. */
  let looks = 0;
  /** The names in each watched folder, keyed by `pathKey`. */
  const folders = new Map<string, ReadonlySet<string>>();
  /** Ancestor `package.json` stamps for loaded files, keyed by `pathKey`. */
  const packageStamps = new Map<
    string,
    { path: string; stamp: string | undefined }
  >();
  const edits: Edit[] = [];
  let revision = 0;
  let isRestarting = false;

  const stat = (path: string) => statSync(path, { throwIfNoEntry: false });
  function remember(file: string) {
    const key = pathKey(file);
    const stamp = stampOf(file);
    if (stamp === undefined) known.delete(key);
    else known.set(key, { stamp, look: (looks += 1) });
  }
  function namesIn(folder: string): Set<string> {
    try {
      return new Set(readdirSync(folder));
    } catch {
      return new Set();
    }
  }
  const pathsIn = (folder: string): string[] =>
    [...namesIn(folder)].map((name) => pathOf(folder, name));

  /** Recursively lists files under `dir`. Returns null when the limit is hit. */
  function filesIn(dir: string): string[] | null {
    const found: string[] = [];
    const stack = [dir];
    for (
      let current = stack.pop();
      current !== undefined;
      current = stack.pop()
    ) {
      let entries;
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (IGNORED_FOLDERS.has(entry.name)) continue;
        const full = pathOf(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile()) {
          found.push(full);
          if (found.length > MAX_SCAN_FILES) return null;
        }
      }
    }
    return found;
  }

  function restartFor(reason: string) {
    if (isRestarting) return;
    isRestarting = true;
    settler.abortAll();
    restart(reason);
  }

  const settler = createSettler({
    root,
    files,
    ask,
    waitMs,
    isRestarting: () => isRestarting,
    onRestart: restartFor,
  });

  function snapshotFolder(folder: string) {
    const key = pathKey(folder);
    if (!folders.has(key)) folders.set(key, namesIn(folder));
  }

  function snapshotPackages(file: string) {
    const rootKey = pathKey(pathOf(root));
    let dir = pathOf(dirname(file));
    for (;;) {
      const pkg = pathOf(dir, "package.json");
      const pkgKey = pathKey(pkg);
      if (!packageStamps.has(pkgKey)) {
        const stamp = stampOf(pkg);
        if (stamp !== undefined)
          packageStamps.set(pkgKey, { path: pkg, stamp });
      }
      if (pathKey(dir) === rootKey) break;
      const parent = pathOf(dirname(dir));
      if (pathKey(parent) === pathKey(dir)) break;
      dir = parent;
    }
  }

  function snapshotNear(file: string) {
    const folder = pathOf(dirname(file));
    snapshotFolder(folder);
    snapshotFolder(pathOf(dirname(folder)));
    for (const aliasDir of files.aliasFolders()) snapshotFolder(aliasDir);
    snapshotPackages(file);
  }

  files.onNote((file, address) => {
    snapshotNear(file);
    if (!isScript(file)) settler.prime(file, address);
  });

  const takesOver = (file: string, others: readonly string[]) =>
    others.some((other) =>
      canTakeOver(fromRoot(root, file), fromRoot(root, other), extensions(), {
        separateFolders,
      }),
    );

  function isDependedPackageJson(file: string): boolean {
    if (basename(file) !== "package.json") return false;
    const loaded = files.all();
    if (loaded.length === 0) return false;
    const folderKey = pathKey(pathOf(dirname(file)));
    const prefix = folderKey.endsWith("/") ? folderKey : `${folderKey}/`;
    return (
      loaded.some((one) => pathKey(one).startsWith(prefix)) ||
      takesOver(file, loaded)
    );
  }

  /** A new file or folder, which no preview has. */
  function lookAtNew(path: string) {
    const found = stat(path);
    if (!found) return;
    // The builder already chose between the files that were there before.
    const candidates = found.isDirectory() ? filesIn(path) : [path];
    if (candidates === null) {
      restartFor(`${fromRoot(root, path)} can take over an import.`);
      return;
    }
    for (const file of candidates) {
      const fileStat = file === path ? found : stat(file);
      if (!fileStat) continue;
      const others = files
        .all()
        .filter((one) => files.firstAskedAt(one) < fileStat.ctimeMs + CLOCK_MS);
      if (takesOver(file, others))
        restartFor(`${fromRoot(root, file)} can take over an import.`);
    }
  }

  function lookAtDeleted(file: string) {
    // Then no import led to it.
    if (!files.has(file)) return;
    const stem = file.replace(/\.[^/]*$/, "");
    const near = [dirname(file), dirname(dirname(file)), stem];
    if (
      takesOver(file, [...files.all(), ...near.flatMap(pathsIn)].filter(stat))
    ) {
      restartFor(`${fromRoot(root, file)} is gone.`);
      return;
    }
    // Check the rest of the project for rivals in alias folders.
    const scanned = filesIn(pathOf(root));
    if (scanned === null || takesOver(file, scanned))
      restartFor(`${fromRoot(root, file)} is gone.`);
  }

  /** Returns the names that are new since the last look. */
  function compareFolder(folder: string): string[] {
    const key = pathKey(folder);
    const before = folders.get(key);
    const now = namesIn(folder);
    folders.set(key, now);
    if (!before) {
      const gone = files
        .all()
        .filter(
          (file) => pathKey(pathOf(dirname(file))) === key && !stat(file),
        );
      for (const file of gone) lookAtDeleted(file);
      const earliest = files.earliestAskedAt();
      const fresh = pathsIn(folder).filter(
        (path) =>
          !files.has(path) &&
          earliest > 0 &&
          (stat(path)?.ctimeMs ?? 0) > earliest - CLOCK_MS,
      );
      for (const path of fresh) lookAtNew(path);
      return [];
    }
    const added = [...now].filter((name) => !before.has(name));
    for (const name of added)
      if (!files.has(pathOf(folder, name))) lookAtNew(pathOf(folder, name));
    for (const name of before)
      if (!now.has(name)) lookAtDeleted(pathOf(folder, name));
    return added.map((name) => pathOf(folder, name));
  }

  function announce(file: string) {
    const addresses = files.addressesOf(file);
    // Every script has an address of its own, so no preview has this one.
    if (addresses.length === 0 && (isScript(file) || !files.isNamed(file)))
      return;
    revision += 1;
    const edit: Edit = {
      page: revision,
      urls: addresses.length === 0 ? null : addresses,
    };
    edits.push(edit);
    if (edits.length > KEPT_EDITS) edits.shift();
    tell(edit);
  }

  function report(event: FileEvent, path: string) {
    const file = pathOf(path);
    if (isRestarting || file.includes("/node_modules/")) return;
    const matched = files.match(file);
    remember(file);
    for (const one of matched)
      if (pathKey(one) !== pathKey(file)) remember(one);
    if (matched.length > 0) {
      announce(file);
      if (event !== "unlink") {
        for (const one of matched) settler.start(one);
      }
    } else if (event !== "add") announce(file);
    if (isDependedPackageJson(file)) {
      restartFor(`${fromRoot(root, file)} changed.`);
      return;
    }
    if (event === "change") return;
    const folder = pathOf(dirname(file));
    // The folder itself can be new too.
    for (const one of [folder, pathOf(dirname(folder))])
      if (folders.has(pathKey(one))) compareFolder(one);
    if (folders.has(pathKey(folder))) return;
    if (event === "unlink") lookAtDeleted(file);
    else if (!files.has(file)) lookAtNew(file);
  }

  async function open(): Promise<number | null> {
    const start = Date.now();
    const startLook = looks;
    const waiting = new Map<string, string>();
    const earliest = files.earliestAskedAt();
    for (const { path: pkg, stamp } of packageStamps.values()) {
      if (stampOf(pkg) !== stamp) {
        restartFor(`${fromRoot(root, pkg)} changed.`);
        return null;
      }
    }
    for (const file of files.all()) {
      const key = pathKey(file);
      const stamp = stampOf(file);
      if (stamp === undefined) continue;
      const last = known.get(key);
      const baseline = last?.stamp ?? files.firstStampOf(file);
      if (stamp !== baseline) {
        if (settler.hasChangedBytes(file)) waiting.set(key, file);
        continue;
      }
      if (!last && !verified.has(key)) {
        const found = stat(file);
        if (
          earliest > 0 &&
          found !== undefined &&
          found.ctimeMs >= earliest - CLOCK_MS
        ) {
          if (await settler.verify(file)) verified.add(key);
          else waiting.set(key, file);
        } else {
          verified.add(key);
        }
      }
    }
    const watched = new Map<string, string>();
    for (const file of files.all()) {
      const folder = pathOf(dirname(file));
      const parent = pathOf(dirname(folder));
      watched.set(pathKey(folder), folder);
      watched.set(pathKey(parent), parent);
    }
    for (const aliasDir of files.aliasFolders()) {
      watched.set(pathKey(aliasDir), aliasDir);
    }
    for (const folder of watched.values())
      for (const path of compareFolder(folder))
        // The builder has to look again for an import that led nowhere.
        if (
          extensions().some((one) => path.endsWith(one)) &&
          !known.has(pathKey(path))
        )
          waiting.set(pathKey(path), path);
    const isDone = (key: string, file: string) =>
      (known.get(key)?.look ?? 0) > startLook || stampOf(file) === undefined;
    while (!isRestarting) {
      for (const [key, file] of waiting)
        if (isDone(key, file)) waiting.delete(key);
      if (waiting.size === 0) break;
      if (Date.now() - start > waitMs) {
        const [file = ""] = waiting.values();
        restartFor(`The watcher did not see ${fromRoot(root, file)}.`);
      } else await sleep(LOOK_MS);
    }
    await settler.waitAll();
    if (isRestarting) return null;
    for (const file of files.all()) {
      const [address] = isScript(file) ? [] : files.addressesOf(file);
      if (address !== undefined) settler.prime(file, address);
    }
    return revision;
  }

  return {
    report,
    open,
    since(number) {
      const [first] = edits;
      if (number < revision && (!first || first.page > number + 1)) return null;
      return edits.filter(({ page }) => page > number);
    },
  };
}
