/**
 * The list of files behind each item. A check, a mark or an approval of an item
 * counts only while no file on its list has changed since the Storybook of now
 * started. The review server takes a snapshot of the files before each start.
 */
import { readdirSync, readFileSync, type Stats, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { DesignKitConfig } from "../core/config";
import { toPosixPath } from "../core/stories";
import { type RunCommand, runCommand, sha256 } from "../core/transaction";
import { hashSource } from "./approval-file";
import type { ReviewItem } from "./items";
import {
  changedFolders,
  type PackageFiles,
  readPackageFiles,
} from "./package-files";
import { listPublicFilesOnDisk } from "./public-folders";
import { findRepository } from "./repository";
import type { ItemSources, ShownSourceReader, ShownSources } from "./sources";
import { canTakeOver, listExtensions } from "./takeover";

/** What the addon knows about the previews of one Storybook process. */
export interface PreviewReport {
  files: {
    /** An absolute path. */
    file: string;
    /**
     * The stories of the pages that have loaded it. Null when a file was asked
     * for and no page has named it.
     */
    stories: string[] | null;
  }[];
  /** What the watcher of the builder saw since Storybook started. */
  events: { kind: "add" | "change" | "unlink"; file: string }[];
  /** `resolve.extensions` of the builder. */
  extensions: string[];
}

export const EMPTY_REPORT: PreviewReport = {
  files: [],
  events: [],
  extensions: [],
};

/** The file of a list that changed last. */
export interface ChangedFile {
  /** From the folder of the app. */
  file: string;
  at: number;
}

/** Paths and hashes. Many marks have the same one. */
export type FileList = Record<string, string>;

export interface ItemLists {
  /** Null while every file on the list is as it was when Storybook started. */
  changed: (item: string) => ChangedFile | null;
  /** True when a page with the item has said what it loaded. */
  hasReport: (item: string) => boolean;
  /** What a mark of the item is about. */
  describe: (item: string) => Promise<FileList[]>;
  /** True while each of these files has this content. */
  isCurrent: (list: FileList) => Promise<boolean>;
}

export interface ItemFiles {
  /** Remembers every file. It has to end before Storybook starts. */
  takeSnapshot: () => Promise<void>;
  /** The process starts now. */
  start: () => void;
  /** Replaces the report of before. */
  report: (report: PreviewReport) => void;
  /** Looks at the files outside `node_modules`. */
  read: (
    items: readonly ListedItem[],
    sources: Readonly<Record<string, Pick<ItemSources, "files">>>,
    reader: ShownSourceReader,
    config: DesignKitConfig,
  ) => Promise<ItemLists>;
  /** Looks at `node_modules` and for new files. Calls that wait share one look. */
  look: () => Promise<PackageFiles>;
}

type ListedItem = Pick<ReviewItem, "id" | "kind" | "file" | "stories">;

/** The clock of a file system can be a little behind. */
const CLOCK_MS = 100;
/** How long a first read may keep the server from other requests. */
const TURN_MS = 15;
/** The path of the installed packages in a list. */
export const PACKAGES_PATH = "node_modules";

const LOCKFILE =
  /^(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?)$/;
const CONFIG_SCRIPT =
  /^(vite|postcss|tailwind|next|astro|svelte)\.config\.([cm]?[jt]s|json)$/;
const SETTINGS =
  /^(package\.json|(tsconfig|jsconfig)(\..+)?\.json|\.env(\..+)?|\.browserslistrc|\.postcssrc(\..+)?)$/;
/** Files that no build of the app can lead an import to. */
const IGNORED_FOLDERS = new Set(["node_modules", ".git", ".design-kit"]);

interface Snapshot {
  /** When the process of Storybook started. Null before that. */
  startedAt: number | null;
  /** By absolute path. Every file that Git does not ignore, and more. */
  stamps: Map<string, string>;
  /** The files that Git does not ignore. */
  known: Set<string>;
  settings: string[];
  publicFiles: string[];
  packages: PackageFiles;
  /** By item, its own files when this first saw them without a change. */
  first: Map<string, FileList>;
  firstShared: FileList | null;
  /**
   * The changes that this saw, by a name. They count until the next start, also
   * when a later look does not find them.
   */
  noted: Map<string, ChangedFile>;
}

export function createItemFiles({
  appDir: given,
  run = runCommand,
}: {
  appDir: string;
  run?: RunCommand;
}): ItemFiles {
  const repository = findRepository(given);
  const appDir = repository?.app ?? resolve(given);
  const root = repository?.root ?? appDir;
  const keyOf = (file: string) => toPosixPath(relative(appDir, file));
  const pathOf = (key: string) =>
    isAbsolute(key) ? resolve(key) : resolve(appDir, key);

  let snapshot: Snapshot | null = null;
  let report = EMPTY_REPORT;
  /** What the last look found. */
  let packages: PackageFiles | null = null;
  let known: Set<string> | null = null;
  let packagesChangedAt = 0;
  let looking: Promise<PackageFiles> | null = null;
  const hashes = new Map<string, { stamp: string; hash: string }>();

  // ---- Looking at the disk

  async function listKnown(): Promise<Set<string>> {
    const { status, stdout } = await run(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: root },
    );
    if (status === 0)
      return new Set(
        stdout
          .split("\0")
          .filter(Boolean)
          .map((name) => join(root, name)),
      );
    const found = new Set<string>();
    const queue = [root];
    for (let folder = queue.pop(); folder !== undefined; folder = queue.pop())
      for (const entry of entriesIn(folder)) {
        if (IGNORED_FOLDERS.has(entry.name)) continue;
        const path = join(folder, entry.name);
        if (entry.isDirectory()) queue.push(path);
        else found.add(path);
      }
    return found;
  }

  /** The folders of these files, with every folder above them. */
  function foldersOf(files: Iterable<string>): Set<string> {
    const found = new Set([root, ...foldersAbove()]);
    for (const file of files)
      for (let at = dirname(file); !found.has(at); at = dirname(at))
        found.add(at);
    return found;
  }

  /** The app and every folder above it, up to the root of the repository. */
  function foldersAbove(): string[] {
    const found: string[] = [];
    for (let at = appDir; ; at = dirname(at)) {
      found.push(at);
      if (at === root || at === dirname(at)) return found;
    }
  }

  function listSettings(): string[] {
    const found = new Set(
      foldersAbove().flatMap((folder) =>
        entriesIn(folder)
          .filter(
            ({ name }) =>
              LOCKFILE.test(name) ||
              SETTINGS.test(name) ||
              CONFIG_SCRIPT.test(name),
          )
          .map(({ name }) => join(folder, name)),
      ),
    );
    // A set also visits what the loop adds.
    for (const file of found)
      if (/config(\..+)?\.json$/.test(basename(file)))
        for (const base of basesOf(file)) found.add(base);
    return [...found].sort();
  }

  async function lookAtPackages(): Promise<PackageFiles> {
    known = await listKnown();
    const next = await readPackageFiles({
      ...{ root, appDir, run },
      folders: foldersOf(known),
    });
    if (packages?.hash !== next.hash) packagesChangedAt = Date.now();
    packages = next;
    return next;
  }

  async function hashOf(file: string): Promise<string | null> {
    const stamp = stampOf(file);
    if (stamp === null) return null;
    const before = hashes.get(file);
    if (before?.stamp === stamp) return before.hash;
    try {
      const hash = hashSource(await readFile(file));
      hashes.set(file, { stamp, hash });
      return hash;
    } catch {
      return null;
    }
  }

  // ---- What changed since the start

  /** Null for a file as it was before the process started. */
  function changeOf(from: Snapshot, file: string): ChangedFile | null {
    const stat = statSync(file, { throwIfNoEntry: false });
    const before = from.stamps.get(file);
    const change = (at: number) => ({ file: keyOf(file), at });
    if (!stat?.isFile()) return change(noteTime(from, file));
    if (before !== undefined)
      return before === stampFrom(stat) ? null : change(stat.ctimeMs);
    // It joined the list later, so only its time can say when it changed.
    return from.startedAt === null || stat.ctimeMs < from.startedAt - CLOCK_MS
      ? null
      : change(stat.ctimeMs);
  }

  /** A file that is gone has no time, so this gives the first look at that. */
  function noteTime(from: Snapshot, file: string): number {
    const name = `gone ${file}`;
    const before = from.noted.get(name);
    if (before) return before.at;
    const at = Date.now();
    from.noted.set(name, { file: keyOf(file), at });
    return at;
  }

  function keep(
    from: Snapshot,
    name: string,
    change: ChangedFile | null,
  ): ChangedFile | null {
    const last = newest([from.noted.get(name) ?? null, change]);
    if (last) from.noted.set(name, last);
    return last;
  }

  /** The last file that only one of the lists has, or that has another hash. */
  const compareValues = (before: FileList, now: FileList) =>
    newest(
      [...new Set([...Object.keys(before), ...Object.keys(now)])]
        .filter((key) => before[key] !== now[key])
        .map((key) => ({
          file: key,
          at: statOf(pathOf(key))?.ctimeMs ?? Date.now(),
        })),
    );

  /**
   * The entries of a list whose hash is not the one of their bytes, such as an
   * index file. They count by that value.
   */
  async function splitByValue(
    files: FileList,
  ): Promise<{ bytes: string[]; values: FileList }> {
    const bytes: string[] = [];
    const values: FileList = {};
    let turn = performance.now();
    for (const [key, hash] of Object.entries(files)) {
      const file = pathOf(key);
      if ((await hashOf(file)) === hash) bytes.push(file);
      else values[key] = hash;
      if (performance.now() - turn > TURN_MS) {
        await nextTurn();
        turn = performance.now();
      }
    }
    return { bytes, values };
  }

  function newest(changes: Iterable<ChangedFile | null>): ChangedFile | null {
    let last: ChangedFile | null = null;
    for (const change of changes)
      if (change && (last === null || change.at > last.at)) last = change;
    return last;
  }

  // ---- The lists

  async function read(
    items: readonly ListedItem[],
    sources: Readonly<Record<string, Pick<ItemSources, "files">>>,
    reader: ShownSourceReader,
    config: DesignKitConfig,
  ): Promise<ItemLists> {
    const settings = listSettings();
    const publicFiles = listPublicFilesOnDisk(appDir);
    const shown = await reader.readShown(
      items,
      settings.filter((file) => CONFIG_SCRIPT.test(basename(file))),
    );
    const from = snapshot;
    const loaded = readLoaded(items, sources, shown);
    const shared = await splitByValue(shown.shared);

    const changes = new Map<string, ChangedFile | null>();
    const changeAt = (from: Snapshot, file: string): ChangedFile | null => {
      let change = changes.get(file);
      if (change === undefined) {
        const event = report.events.findLast((entry) => entry.file === file);
        change =
          changeOf(from, file) ??
          (event ? { file: keyOf(file), at: noteTime(from, file) } : null);
        changes.set(file, change);
      }
      return change;
    };
    /** Files that are new or gone, and could lead an import to another file. */
    const moved = from === null ? [] : listMoved(from);
    const extensions = listExtensions(report.extensions);
    const separateFolders = [[config.paths.draft, config.paths.ui]] as const;
    const takenOver = (from: Snapshot, others: readonly string[]) =>
      newest(
        moved
          .filter((file) =>
            others.some((other) =>
              canTakeOver(keyOf(file), keyOf(other), extensions, {
                separateFolders,
              }),
            ),
          )
          .map((file) => ({
            file: keyOf(file),
            at: statOf(file)?.ctimeMs ?? noteTime(from, file),
          })),
      );

    async function changedForAll(from: Snapshot): Promise<ChangedFile | null> {
      if (from.firstShared === null) {
        from.firstShared = shared.values;
        keep(from, "shared", changeOfValues(from, shared.values));
      }
      const folders =
        packages === null ? [] : changedFolders(from.packages, packages);
      const change = newest([
        ...[...new Set([...from.settings, ...settings])].map(
          (file) => isNew(from.settings, file) ?? changeAt(from, file),
        ),
        ...[...new Set([...from.publicFiles, ...publicFiles])].map(
          (file) => isNew(from.publicFiles, file) ?? changeAt(from, file),
        ),
        ...shared.bytes.map((file) => changeAt(from, file)),
        compareValues(from.firstShared, shared.values),
        takenOver(from, Object.keys(shown.shared).map(pathOf)),
        ...folders
          .slice(0, 1)
          .map((folder) => ({ file: keyOf(folder), at: packagesChangedAt })),
      ]);
      return keep(from, "shared", change);
    }

    /** The walk or the list says more than the time of a file that moved here. */
    function isNew(before: readonly string[], file: string) {
      return before.includes(file)
        ? null
        : { file: keyOf(file), at: statOf(file)?.ctimeMs ?? Date.now() };
    }

    /** Nobody knows the value of an index file from before an early edit. */
    function changeOfValues(from: Snapshot, values: FileList) {
      return newest(
        Object.keys(values).map((key) => changeOf(from, pathOf(key))),
      );
    }

    async function changedFor(
      from: Snapshot,
      item: ListedItem,
    ): Promise<ChangedFile | null> {
      const files = sources[item.id]?.files ?? {};
      const own = await splitByValue(files);
      const styles = Object.keys(shown.items[item.id]?.styles ?? {}).map(
        pathOf,
      );
      const others = [...styles, ...(loaded.files.get(item.id) ?? [])];
      const before = from.first.get(item.id);
      const name = `item ${item.id}`;
      const change = newest([
        ...[...own.bytes, ...others].map((file) => changeAt(from, file)),
        before
          ? compareValues(before, files)
          : changeOfValues(from, own.values),
        takenOver(from, [...Object.keys(files).map(pathOf), ...others]),
      ]);
      if (!before) from.first.set(item.id, files);
      return keep(from, name, change);
    }

    const forAll = from && (await changedForAll(from));
    const changed = new Map<string, ChangedFile | null>();
    for (const item of items)
      changed.set(
        item.id,
        from && newest([forAll, await changedFor(from, item)]),
      );

    const describeFiles = async (
      files: Iterable<string>,
      values: FileList = {},
    ): Promise<FileList> => {
      const found: [string, string][] = [];
      let turn = performance.now();
      for (const file of files) {
        const hash = await hashOf(file);
        if (hash !== null) found.push([keyOf(file), hash]);
        if (performance.now() - turn > TURN_MS) {
          await nextTurn();
          turn = performance.now();
        }
      }
      return sortByPath([...found, ...Object.entries(values)]);
    };

    return {
      changed: (item) => changed.get(item) ?? null,
      hasReport: (item) => loaded.reported.has(item),
      async describe(item) {
        const mine = new Set([
          ...Object.keys(shown.items[item]?.styles ?? {}).map(pathOf),
          ...(loaded.files.get(item) ?? []),
        ]);
        const lists = await Promise.all([
          describeFiles(mine),
          describeFiles(shared.bytes, shared.values),
          describeFiles(settings),
          describeFiles(publicFiles),
        ]);
        return [
          ...lists,
          ...(packages === null ? [] : [{ [PACKAGES_PATH]: packages.hash }]),
        ].filter((list) => Object.keys(list).length > 0);
      },
      async isCurrent(list) {
        for (const [key, hash] of Object.entries(list)) {
          if (key === PACKAGES_PATH) {
            if (packages?.hash !== hash) return false;
            continue;
          }
          if (shown.shared[key] === hash) continue;
          if ((await hashOf(pathOf(key))) !== hash) return false;
        }
        return true;
      },
    };
  }

  /** The files that only a preview says that it loads. */
  function readLoaded(
    items: readonly ListedItem[],
    sources: Readonly<Record<string, Pick<ItemSources, "files">>>,
    shown: ShownSources,
  ): { files: Map<string, string[]>; reported: Set<string> } {
    const componentOf = (story: string) => story.replace(/--.*$/, "");
    const byComponent = new Map<string, Set<string>>();
    const nobody = new Set<string>();
    for (const { file, stories } of report.files) {
      if (stories === null) nobody.add(file);
      for (const story of stories ?? []) {
        const name = componentOf(story);
        const files = byComponent.get(name) ?? new Set();
        byComponent.set(name, files.add(file));
      }
    }
    /** Files that the reader gives to some item, so it knows who uses them. */
    const known = new Set(
      items.flatMap(({ id }) => [
        ...Object.keys(sources[id]?.files ?? {}).map(pathOf),
      ]),
    );
    const files = new Map<string, string[]>();
    const reported = new Set<string>();
    for (const { id, stories } of items) {
      const own = sources[id]?.files ?? {};
      const leftOut = new Set(shown.items[id]?.leftOut);
      const pages = new Set(stories.map((story) => componentOf(story.id)));
      const mine = [...pages].flatMap((page) => [
        ...(byComponent.get(page) ?? []),
      ]);
      if (mine.length > 0) reported.add(id);
      files.set(
        id,
        [...mine, ...[...nobody].filter((file) => !known.has(file))].filter(
          (file) => {
            const key = keyOf(file);
            return (
              !leftOut.has(file) &&
              !Object.hasOwn(own, key) &&
              !Object.hasOwn(shown.shared, key)
            );
          },
        ),
      );
    }
    return { files, reported };
  }

  function listMoved(from: Snapshot): string[] {
    const found = new Set<string>();
    for (const file of known ?? []) if (!from.known.has(file)) found.add(file);
    for (const file of from.known) if (!statOf(file)) found.add(file);
    for (const { kind, file } of report.events) {
      const isThere = statOf(file) !== undefined;
      // A save through another name also reports a file that was there before.
      if (from.stamps.has(file) !== isThere) found.add(file);
      else if (!isThere && kind === "add") found.add(file);
    }
    return [...found];
  }

  return {
    async takeSnapshot() {
      // The files come before the walk, which can take seconds.
      const settings = listSettings();
      const publicFiles = listPublicFilesOnDisk(appDir);
      const files = await listKnown();
      const stamps = new Map<string, string>();
      let turn = performance.now();
      for (const file of new Set([
        ...files,
        ...settings,
        ...publicFiles,
        ...listStorybook(appDir),
      ])) {
        const stamp = stampOf(file);
        if (stamp !== null) stamps.set(file, stamp);
        if (performance.now() - turn > TURN_MS) {
          await nextTurn();
          turn = performance.now();
        }
      }
      const next = await lookAtPackages();
      report = EMPTY_REPORT;
      snapshot = {
        startedAt: null,
        ...{ stamps, settings, publicFiles, packages: next },
        known: new Set([...files].filter((file) => stamps.has(file))),
        first: new Map(),
        firstShared: null,
        noted: new Map(),
      };
    },
    start() {
      if (snapshot) snapshot.startedAt = Date.now();
    },
    report(next) {
      report = next;
    },
    read,
    look() {
      looking ??= lookAtPackages().finally(() => {
        looking = null;
      });
      return looking;
    },
  };
}

/** The name of a list in the saved review. */
export const nameOfList = (list: FileList): string =>
  sha256(JSON.stringify(sortByPath(Object.entries(list)))).slice(0, 16);

const sortByPath = (entries: readonly [string, string][]): FileList =>
  Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : 1)));

const statOf = (file: string) => statSync(file, { throwIfNoEntry: false });

const stampFrom = (stat: Stats): string =>
  `${stat.mtimeMs} ${stat.ctimeMs} ${stat.size} ${stat.ino}`;

function stampOf(file: string): string | null {
  const stat = statOf(file);
  return stat?.isFile() ? stampFrom(stat) : null;
}

function entriesIn(folder: string) {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    // The folder is gone.
    return [];
  }
}

function listStorybook(appDir: string): string[] {
  const queue = [join(appDir, ".storybook")];
  const found: string[] = [];
  for (let folder = queue.pop(); folder !== undefined; folder = queue.pop())
    for (const entry of entriesIn(folder)) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) queue.push(path);
      else found.push(path);
    }
  return found;
}

/** The files that `extends` and `references` of a tsconfig file name. */
function basesOf(file: string): string[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const named = [
    ...text.matchAll(/"extends"\s*:\s*("[^"]*"|\[[^\]]*\])/g),
    ...text.matchAll(/"path"\s*:\s*("[^"]*")/g),
  ].flatMap(([, value = ""]) =>
    [...value.matchAll(/"([^"]*)"/g)].map(([, path = ""]) => path),
  );
  return named
    .filter((path) => isAbsolute(path) || path.startsWith("."))
    .flatMap((path) => {
      const base = resolve(dirname(file), path);
      return [base, `${base}.json`, join(base, "tsconfig.json")];
    })
    .filter((path) => statOf(path)?.isFile() === true);
}
