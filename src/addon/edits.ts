/**
 * Tracks file changes from the builder and from disk. A preview or a review
 * action waits for proof, or waits for Storybook to restart.
 */
import { readdirSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Edit } from "../review/frame-messages";
import { WATCHER_WAIT_MS } from "../storybook/review-settings";
import { createInstalledPackages, type InstalledPackages } from "./installed";
import {
  fromRoot,
  isScript,
  isSheet,
  pathKey,
  pathOf,
  type PreviewFiles,
  readText,
  stampOf,
} from "./preview-files";
import { type BuilderAnswer, createSettler } from "./settle";
import { canTakeOver } from "../review/takeover";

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
  ask: (address: string, signal: AbortSignal) => Promise<BuilderAnswer>;
  tell: (edit: Edit) => void;
  /**
   * Asks the review server to start Storybook again. Storybook goes on until
   * then, and nothing from its previews counts. After a package changed, the copy
   * that the builder prepared of it must not be used again.
   */
  restart: (
    reason: string,
    because: "file" | "package",
    file?: string,
    related?: readonly string[],
  ) => void;
  installed?: InstalledPackages;
  settings?: ReturnType<typeof createSettingsCheck>;
  start?: ReturnType<typeof snapshotPaths>;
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
  /**
   * Starts Storybook again when a package that a preview can have was replaced.
   * No watcher reports packages, so something has to call this now and then.
   */
  lookAtPackages: () => "same" | "waiting" | "restarting";
  /** Ends every timer and every wait. Then it asks for no restart. */
  stop: () => void;
}

export function createEdits({
  root,
  files,
  extensions,
  separateFolders = [],
  ask,
  tell,
  restart,
  installed = createInstalledPackages({ root }),
  settings = createSettingsCheck(root),
  start = snapshotPaths(root),
  waitMs = WATCHER_WAIT_MS,
}: EditsOptions): Edits {
  /** The state of a file that the builder reported through its watcher. */
  const known = new Map<string, { stamp: string | undefined; look: number }>();
  /** Counts what the builder said, so a preview knows what came after it. */
  let looks = 0;
  /** The names in each watched folder, keyed by `pathKey`. */
  const folders = new Map<string, ReadonlySet<string>>();
  /** Ancestor package manifests for loaded files, keyed by `pathKey`. */
  const packages = new Map<
    string,
    {
      path: string;
      stamp: string | undefined;
      resolution: PackageResolution;
      recheck: ReturnType<typeof setTimeout> | undefined;
    }
  >();
  const edits: Edit[] = [];
  let revision = 0;
  let isRestarting = false;

  const stat = (path: string) => statSync(path, { throwIfNoEntry: false });
  function remember(file: string) {
    known.set(pathKey(file), {
      stamp: stampOf(file),
      look: (looks += 1),
    });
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

  function restartFor(
    reason: string,
    because: "file" | "package" = "file",
    file?: string,
    related?: readonly string[],
  ) {
    if (isRestarting) return;
    isRestarting = true;
    restart(
      reason,
      because,
      file === undefined ? undefined : fromRoot(root, file),
      related?.map((one) => fromRoot(root, one)),
    );
  }

  installed.follow(pathOf(root));
  function lookAtPackages() {
    if (isRestarting) return "restarting";
    const setting = settings.changed();
    if (setting !== undefined) {
      restartFor(`${fromRoot(root, setting)} changed.`, "file", setting);
      return "restarting";
    }
    const state = installed.look();
    if (state.kind !== "changed") return state.kind;
    restartFor(state.reason, "package", state.file);
    return "restarting";
  }

  const settler = createSettler({
    root,
    files,
    ask,
    waitMs,
    ...start,
    isRestarting: () => isRestarting,
    onRestart: (reason, file, related) =>
      restartFor(reason, "file", file, related),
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
      if (!packages.has(pkgKey)) {
        const initial = start.manifest(pkg) ?? manifestState(pkg);
        packages.set(pkgKey, {
          path: pkg,
          ...initial,
          recheck: undefined,
        });
        if (initial.stamp !== undefined) installed.follow(dir);
      }
      if (pathKey(dir) === rootKey) break;
      const parent = pathOf(dirname(dir));
      if (pathKey(parent) === pathKey(dir)) break;
      dir = parent;
    }
  }

  const appManifest = pathOf(root, "package.json");
  if (start.manifest(appManifest)) snapshotPackages(appManifest);

  function snapshotNear(file: string) {
    const folder = pathOf(dirname(file));
    snapshotFolder(folder);
    snapshotFolder(pathOf(dirname(folder)));
    for (const aliasDir of files.aliasFolders()) snapshotFolder(aliasDir);
    snapshotPackages(file);
  }

  files.onNote((file, address) => {
    snapshotNear(file);
    settler.learn(address);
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

  function packageStatus(
    file: string,
    canWait = true,
  ): "same" | "pending" | "changed" {
    const entry = packages.get(pathKey(file));
    if (entry === undefined)
      return isDependedPackageJson(file) ? "changed" : "same";
    const stamp = stampOf(entry.path);
    if (stamp === entry.stamp) return "same";
    const resolution = packageResolution(entry.path);
    if (
      resolution.kind === entry.resolution.kind &&
      resolution.value === entry.resolution.value
    ) {
      entry.stamp = stamp;
      clearTimeout(entry.recheck);
      entry.recheck = undefined;
      return "same";
    }
    if (resolution.kind === "manifest" || !canWait) return "changed";
    // A package manager or a file transaction can replace the manifest while
    // it is open. Compare the replacement before deciding to restart.
    entry.recheck ??= setTimeout(() => {
      entry.recheck = undefined;
      if (packageStatus(file, false) === "changed")
        restartFor(`${fromRoot(root, file)} changed.`, "file", file);
    }, waitMs).unref();
    return "pending";
  }

  let packageState: ReturnType<typeof lookAtPackages> = "same";
  let lastPackageLook = 0;
  const look = () => {
    lastPackageLook = Date.now();
    return (packageState = lookAtPackages());
  };

  async function waitForPackages() {
    while (!isRestarting) {
      let pending = false;
      for (const { path } of packages.values()) {
        const status = packageStatus(path);
        if (status === "changed") {
          restartFor(`${fromRoot(root, path)} changed.`, "file", path);
          return;
        }
        if (status === "pending") pending = true;
      }
      if (
        Date.now() - lastPackageLook >=
        (packageState === "waiting" ? 300 : 1000)
      )
        look();
      if (!pending && packageState !== "waiting") return;
      await sleep(LOOK_MS);
    }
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
        restartFor(
          `${fromRoot(root, file)} can take over an import.`,
          "file",
          file,
        );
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
      restartFor(`${fromRoot(root, file)} is gone.`, "file", file);
      return;
    }
    // Check the rest of the project for rivals in alias folders.
    const scanned = filesIn(pathOf(root));
    if (scanned === null || takesOver(file, scanned))
      restartFor(`${fromRoot(root, file)} is gone.`, "file", file);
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
    if (file.includes("/node_modules/")) return;
    if (isRestarting) {
      // An open page still gets the hot update, until the restart comes.
      if (event !== "add" || files.match(file).length > 0) announce(file);
      return;
    }
    if (settings.has(file)) {
      restartFor(`${fromRoot(root, file)} changed.`, "file", file);
      return;
    }
    const matched = files.match(file);
    if (
      matched.length === 0 &&
      isSheet(file) &&
      files.hasUnresolvedSheetImport()
    ) {
      restartFor(`${fromRoot(root, file)} changed.`, "file", file);
      return;
    }
    remember(file);
    if (matched.length === 0) settler.notice(file, event);
    for (const one of matched) {
      if (pathKey(one) !== pathKey(file)) remember(one);
      settler.notice(one, event);
    }
    if (matched.length > 0 || event !== "add") announce(file);
    if (basename(file) === "package.json") {
      if (packageStatus(file) === "changed")
        restartFor(`${fromRoot(root, file)} changed.`, "file", file);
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

  async function waitForEdits(): Promise<void> {
    const setting = settings.changed();
    if (setting !== undefined)
      restartFor(`${fromRoot(root, setting)} changed.`, "file", setting);
    await waitForPackages();
    if (isRestarting) return;
    const start = Date.now();
    const startLook = looks;
    const waiting = new Map<string, string>();
    /** Those of them that have other bytes than the builder last gave. */
    const edited = new Set<string>();
    for (const file of files.all()) {
      const key = pathKey(file);
      const last = known.get(key);
      const baseline =
        last === undefined ? files.firstStampOf(file) : last.stamp;
      if (
        settler.hasChanged(file) &&
        (last === undefined || stampOf(file) !== baseline)
      ) {
        waiting.set(key, file);
        edited.add(key);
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
      (known.get(key)?.look ?? 0) > startLook ||
      (stampOf(file) === undefined && !files.has(file)) ||
      // The watcher can report two writes in a row once, before the last one.
      (edited.has(key) && !settler.hasChanged(file));
    while (!isRestarting) {
      for (const [key, file] of waiting)
        if (isDone(key, file)) waiting.delete(key);
      if (waiting.size === 0) break;
      if (Date.now() - start > waitMs) {
        const [file = ""] = waiting.values();
        restartFor(
          `The watcher did not see ${fromRoot(root, file)}.`,
          "file",
          file,
        );
      } else await sleep(LOOK_MS);
    }
    if (isRestarting) return;
    settler.recheck();
    await settler.waitAll();
  }

  async function open(): Promise<number | null> {
    do {
      await waitForEdits();
      if (isRestarting) return null;
      // A file can change while another address is still being proven.
    } while (files.all().some(settler.hasChanged));
    return revision;
  }

  return {
    report,
    open,
    lookAtPackages: look,
    stop() {
      isRestarting = true;
      for (const { recheck } of packages.values()) clearTimeout(recheck);
    },
    since(number) {
      const [first] = edits;
      if (number < revision && (!first || first.page > number + 1)) return null;
      return edits.filter(({ page }) => page > number);
    },
  };
}

type PackageResolution =
  | { kind: "manifest"; value: string }
  | { kind: "unavailable"; value: string | null };

/** Fields a builder can use when it resolves a package import. */
function packageResolution(file: string): PackageResolution {
  const text = readText(file);
  if (text === null) return { kind: "unavailable", value: null };
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null && !Array.isArray(value))
      return {
        kind: "manifest",
        value: JSON.stringify(
          Object.entries(value)
            .filter(([key]) =>
              [
                "name",
                "imports",
                "exports",
                "main",
                "module",
                "browser",
                "type",
                "jsnext:main",
                "jsnext",
                // Vite reads these for an import in a style sheet.
                "style",
                "sass",
                "less",
              ].includes(key),
            )
            .sort(([a], [b]) => a.localeCompare(b)),
        ),
      };
  } catch {
    // The builder can report the invalid manifest after a restart.
  }
  return { kind: "unavailable", value: text };
}

/** Settings can make the builder reload itself before its watcher reports them. */
export function createSettingsCheck(root: string) {
  const folders = [pathOf(root), pathOf(root, ".storybook")];
  const has = (file: string) => {
    const relative = fromRoot(root, file);
    return /^(?:(?:vite|postcss|tailwind|next|astro|svelte)\.config\.[cm]?[jt]s|(?:tsconfig|jsconfig)(?:\.[^/]+)?\.json|\.env(?:\.[^/]+)?|\.storybook\/(?:main|preview|middleware)\.[cm]?[jt]sx?|\.storybook\/preview-(?:head|body)\.html|\.postcssrc(?:\.[^/]+)?)$/.test(
      relative,
    );
  };
  const read = () => {
    const stamps = new Map<string, string | undefined>();
    for (const folder of folders) {
      let names: string[];
      try {
        names = readdirSync(folder);
      } catch {
        continue;
      }
      for (const name of names) {
        const file = pathOf(folder, name);
        if (has(file)) stamps.set(file, stampOf(file));
      }
    }
    return stamps;
  };
  const before = read();
  return {
    has,
    changed() {
      const current = read();
      return [...new Set([...before.keys(), ...current.keys()])].find(
        (file) => before.get(file) !== current.get(file),
      );
    },
  };
}

const manifestState = (file: string) => ({
  stamp: stampOf(file),
  resolution: packageResolution(file),
});

/** Records paths and import settings before the builder can load files. */
export function snapshotPaths(root: string, startedAt = Date.now()) {
  const folders = new Map<string, ReadonlySet<string>>();
  const manifests = new Map<string, ReturnType<typeof manifestState>>();
  const open = [pathOf(root)];
  for (const folder of open) {
    if (folders.size >= MAX_SCAN_FILES) break;
    try {
      const entries = readdirSync(folder, { withFileTypes: true });
      folders.set(
        pathKey(folder),
        new Set(entries.map(({ name }) => pathKey(name))),
      );
      for (const entry of entries) {
        if (entry.isDirectory() && !IGNORED_FOLDERS.has(entry.name))
          open.push(pathOf(folder, entry.name));
        if (entry.name === "package.json" && !entry.isDirectory()) {
          const file = pathOf(folder, entry.name);
          manifests.set(pathKey(file), manifestState(file));
        }
      }
    } catch {
      // Nothing about a directory we could not read proves that a path is new.
    }
  }

  return {
    startedAt,
    manifest: (file: string) => manifests.get(pathKey(file)),
    isNew(file: string) {
      for (let child = pathOf(file); ;) {
        const name = basename(child);
        if (IGNORED_FOLDERS.has(name)) return false;
        const parent = pathOf(dirname(child));
        if (parent === child) return false;
        const names = folders.get(pathKey(parent));
        if (names) return !names.has(pathKey(name));
        child = parent;
      }
    },
  };
}
