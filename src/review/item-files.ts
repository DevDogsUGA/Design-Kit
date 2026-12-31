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
import { remembered, toPosixPath } from "../core/stories";
import { type RunCommand, runCommand } from "../core/transaction";
import { type FileChange, hashSource } from "./approval-file";
import {
  type FileList,
  hashOfNames,
  INLINED_NAMES,
  PACKAGES_PATH,
  PUBLIC_NAMES,
  SETTING_NAMES,
  sortByPath,
} from "./file-list";
import type { ReviewItem } from "./items";
import { changesNoPreview } from "./no-preview-files";
import {
  changedFolders,
  type PackageFiles,
  readPackageFiles,
} from "./package-files";
import { listPublicFilesOnDisk } from "./public-folders";
import { findRepository } from "./repository";
import { hasUnfollowedImports } from "./unfollowed-imports";
import type { ItemSources, ShownSourceReader, ShownSources } from "./sources";
import { EMPTY_REPORT, type PreviewReport } from "./preview-report";
import { canTakeOver, listExtensions } from "./takeover";

/** The file of a list that changed last. */
export interface ChangedFile {
  /** From the folder of the app. */
  file: string;
  at: number;
}

export interface ItemLists {
  /** Null while every file on the list is as it was when Storybook started. */
  changed: (item: string, includeUnnamed?: boolean) => ChangedFile | null;
  /**
   * Looks at the files behind the item for a mark that is saved now. The click
   * came at `since`.
   */
  describe: (item: string, since: number) => Promise<Look>;
  /** True while each of these files has this content. */
  isCurrent: (list: FileList) => Promise<boolean>;
}

export interface Look {
  /** The file that makes the item stale. Null when a mark can count. */
  change: ChangedFile | null;
  /**
   * True when only a file changed that a page has asked for and not named. The
   * next look can know that another item uses it.
   */
  isForNow: boolean;
  /** What the mark is about. Its own files are in `ItemFacts.source`. */
  lists: FileList[];
  /**
   * Compares the files with this look, without the ones that Design-Kit changed
   * itself. Call `ItemFiles.look` first.
   */
  again: (changes: readonly FileChange[]) => Promise<ChangedFile | null>;
}

export interface ItemFiles {
  /** Remembers every file. It has to end before Storybook starts. */
  takeSnapshot: () => Promise<void>;
  /** The process starts now. */
  start: () => void;
  /** Replaces the report of before. */
  report: (report: PreviewReport) => void;
  /** True when a page with the item has said what it loaded. */
  hasReport: (item: Pick<ListedItem, "stories">) => boolean;
  /**
   * True while a page that asked for a file before this time has not named it.
   * That takes a moment. In a run of checks, other pages ask all the time.
   */
  isLoading: (before: number) => boolean;
  /**
   * A file whose request came before this time and has no end yet. Its page can
   * ask for more files after it, and nobody knows them now.
   */
  openFile: (before: number) => string | null;
  /** Looks at the files outside `node_modules`. It needs a snapshot. */
  read: (
    items: readonly ListedItem[],
    sources: Readonly<Record<string, Pick<ItemSources, "files">>>,
    reader: ShownSourceReader,
    config: DesignKitConfig,
  ) => Promise<ItemLists>;
  /**
   * Looks at `node_modules` and for new files. The look starts after the call,
   * and calls that wait share one.
   */
  look: () => Promise<PackageFiles>;
}

type ListedItem = Pick<ReviewItem, "id" | "kind" | "file" | "stories">;

/** The clock of a file system can be a little behind. */
const CLOCK_MS = 100;
/** How long a first read may keep the server from other requests. */
const TURN_MS = 15;
const LOCKFILE =
  /^(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?)$/;
const CONFIG_SCRIPT =
  /^(vite|postcss|tailwind|next|astro|svelte)\.config\.([cm]?[jt]s|json)$/;
const SETTINGS =
  /^(package\.json|(tsconfig|jsconfig)(\..+)?\.json|\.env(\..+)?|\.browserslistrc|\.postcssrc(\..+)?)$/;
/** What can have a style sheet in Less. */
const LESS = /\.(less|vue|svelte|astro)$/i;
/** Less reads the bytes of an image for these. */
const READS_IMAGE = /(?:data-uri|image-(?:size|width|height))\(/i;
/** Scripts and documents. A sheet has no use for their bytes. */
const NOT_INLINED = /\.([cm]?[jt]sx?|vue|svelte|astro|mdx?|txt|html?)$/i;
/** Files that no build of the app can lead an import to. */
const IGNORED_FOLDERS = new Set(["node_modules", ".git"]);

interface Snapshot {
  /** When the process of Storybook started. Null before that. */
  startedAt: number | null;
  /** By absolute path. Every file that Git does not ignore, and more. */
  stamps: Map<string, string>;
  /**
   * The paths of the lists without a regular file: a link to nothing, a named
   * pipe, or a file that Git still has and somebody deleted.
   */
  absent: Set<string>;
  /** The files that Git does not ignore. */
  known: Set<string>;
  settings: string[];
  publicFiles: string[];
  packages: PackageFiles;
  /** By item, its own files when this first saw them without a change. */
  first: Map<string, FileList>;
  firstShared: FileList | null;
  /** Every file that the reader gave to an item, by absolute path. */
  given: Set<string>;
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
  // Each look asks for these of the same files many times.
  const keyOf = remembered((file) => toPosixPath(relative(appDir, file)));
  const pathOf = remembered((key) =>
    isAbsolute(key) ? resolve(key) : resolve(appDir, key),
  );

  let snapshot: Snapshot | null = null;
  let report = EMPTY_REPORT;
  /** What the last look found. */
  let packages: PackageFiles | null = null;
  let known: Set<string> | null = null;
  let packagesChangedAt = 0;
  let looking: Promise<PackageFiles> | null = null;
  let nextLook: Promise<PackageFiles> | null = null;
  const hashes = new Map<string, { stamp: string; hash: string }>();
  const unfollowed = new Map<string, { stamp: string; has: boolean }>();
  const inlining = new Map<string, { stamp: string; has: boolean }>();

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
          .map((name) => join(root, name))
          .filter((path) => !changesNoPreview(root, path)),
      );
    const found = new Set<string>();
    const queue = [root];
    for (let folder = queue.pop(); folder !== undefined; folder = queue.pop())
      for (const entry of entriesIn(folder)) {
        if (IGNORED_FOLDERS.has(entry.name)) continue;
        const path = join(folder, entry.name);
        if (changesNoPreview(root, path)) continue;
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

  /** The settings above and in the app, and what `.storybook` has for previews. */
  function listSettings(): string[] {
    const found = new Set([
      ...listStorybook(root, appDir),
      ...foldersAbove().flatMap((folder) =>
        entriesIn(folder)
          .filter(
            ({ name }) =>
              LOCKFILE.test(name) ||
              SETTINGS.test(name) ||
              CONFIG_SCRIPT.test(name),
          )
          .map(({ name }) => join(folder, name)),
      ),
    ]);
    // A set also visits what the loop adds.
    for (const file of found)
      if (/config(\..+)?\.json$/.test(basename(file)))
        for (const base of basesOf(file)) found.add(base);
    return [...found].sort();
  }

  async function lookAtPackages(): Promise<PackageFiles> {
    const { stamps } = await stampAll(await listKnown());
    // Git still names a file that somebody deleted or renamed.
    known = new Set(stamps.keys());
    const next = await readPackageFiles({
      ...{ root, appDir, run },
      folders: foldersOf(known),
    });
    if (packages?.hash !== next.hash) packagesChangedAt = Date.now();
    packages = next;
    return next;
  }

  async function stampAll(files: Iterable<string>) {
    const stamps = new Map<string, string>();
    const absent = new Set<string>();
    let turn = performance.now();
    for (const file of files) {
      const stamp = stampOf(file);
      if (stamp === null) absent.add(file);
      else stamps.set(file, stamp);
      if (performance.now() - turn > TURN_MS) {
        await nextTurn();
        turn = performance.now();
      }
    }
    return { stamps, absent };
  }

  function look(): Promise<PackageFiles> {
    const begin = () => {
      nextLook = null;
      looking = lookAtPackages().finally(() => {
        looking = null;
      });
      return looking;
    };
    if (!looking) return begin();
    nextLook ??= looking.then(begin, begin);
    return nextLook;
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

  /** True when the file has an import that the builder does not follow. */
  const canLoadAny = (file: string): boolean =>
    asksText(unfollowed, file, (text) => hasUnfollowedImports(text, file));

  /**
   * True when the file has a sheet with one of `READS_IMAGE`. Less puts the bytes of a
   * file into the styles then, and names that file to nobody.
   */
  const inlinesFiles = (file: string): boolean =>
    LESS.test(file) &&
    asksText(inlining, file, (text) => READS_IMAGE.test(text));

  /** Asks again only when the file has changed. */
  function asksText(
    answers: Map<string, { stamp: string; has: boolean }>,
    file: string,
    question: (text: string) => boolean,
  ): boolean {
    const stamp = stampOf(file);
    if (stamp === null) return false;
    const before = answers.get(file);
    if (before?.stamp === stamp) return before.has;
    let has = true;
    try {
      has = question(readFileSync(file, "utf8"));
    } catch {
      // It has just gone. The next look says so.
    }
    answers.set(file, { stamp, has });
    return has;
  }

  // ---- What changed since the start

  /** Null for a file as it was before the process started. */
  function changeOf(from: Snapshot, file: string): ChangedFile | null {
    const stat = statSync(file, { throwIfNoEntry: false });
    const before = from.stamps.get(file);
    const change = (at: number) => ({ file: keyOf(file), at });
    if (!stat?.isFile())
      return from.absent.has(file) ? null : change(noteTime(from, file));
    // The file behind a link can be older than the start.
    if (from.absent.has(file)) return change(noteTime(from, file));
    if (before !== undefined)
      return before === stampFrom(stat) ? null : change(stat.ctimeMs);
    // It joined the list later, so only its time can say when it changed.
    return from.startedAt === null || stat.ctimeMs < from.startedAt - CLOCK_MS
      ? null
      : change(stat.ctimeMs);
  }

  /** For a file that came or went without a time of its own: the first look. */
  function noteTime(from: Snapshot, file: string): number {
    const name = `${isRegular(file) ? "came" : "gone"} ${file}`;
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
  const compareValues = (from: Snapshot, before: FileList, now: FileList) =>
    newest(
      [...new Set([...Object.keys(before), ...Object.keys(now)])]
        .filter((key) => before[key] !== now[key])
        .map((key) => ({
          file: key,
          at: statOf(pathOf(key))?.ctimeMs ?? noteTime(from, pathOf(key)),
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

  const nowAt = (file: string): ChangedFile => ({
    file: keyOf(file),
    at: statOf(file)?.ctimeMs ?? Date.now(),
  });

  function newest(changes: Iterable<ChangedFile | null>): ChangedFile | null {
    let last: ChangedFile | null = null;
    for (const change of changes)
      if (change && (last === null || change.at > last.at)) last = change;
    return last;
  }

  // ---- The lists

  function findSnapshot(): Snapshot {
    if (snapshot) return snapshot;
    throw new Error("Nobody has remembered the files of the previews yet.");
  }

  async function read(
    items: readonly ListedItem[],
    sources: Readonly<Record<string, Pick<ItemSources, "files">>>,
    reader: ShownSourceReader,
    config: DesignKitConfig,
  ): Promise<ItemLists> {
    const settings = listSettings();
    const publicFiles = listPublicFilesOnDisk(root, appDir);
    const namesOf = (all: readonly string[]) =>
      hashOfNames(all.filter((file) => stampOf(file) !== null).map(keyOf));
    const names: FileList = {
      [SETTING_NAMES]: namesOf(settings),
      [PUBLIC_NAMES]: namesOf(publicFiles),
    };
    const shown = await reader.readShown(
      items,
      settings.filter((file) => CONFIG_SCRIPT.test(basename(file))),
    );
    const from = findSnapshot();
    const loaded = readLoaded(items, sources, shown, from.given);
    const shared = await splitByValue(shown.shared);
    /**
     * What `READS_IMAGE` can read. Nobody knows which of them it is. Most apps have
     * no such sheet, and then nobody asks for this.
     */
    let inlined: { files: string[]; names: string } | null = null;
    const readInlined = () => {
      if (inlined) return inlined;
      const files = [...(known ?? from.known)].filter(
        (file) => !NOT_INLINED.test(file),
      );
      return (inlined = { files, names: hashOfNames(files.map(keyOf)) });
    };
    const isSharedInlining = Object.keys(shown.shared)
      .map(pathOf)
      .some(inlinesFiles);
    const inlines = (id: string): boolean =>
      isSharedInlining ||
      [
        ...Object.keys(sources[id]?.files ?? {}).map(pathOf),
        ...Object.keys(shown.items[id]?.styles ?? {}).map(pathOf),
        ...(loaded.files.get(id) ?? []),
      ].some(inlinesFiles);

    const changes = new Map<string, ChangedFile | null>();
    const changeAt = (file: string): ChangedFile | null => {
      let change = changes.get(file);
      if (change === undefined) {
        const isAbsent = from.absent.has(file) && !isRegular(file);
        const event = isAbsent
          ? undefined
          : report.events.findLast((entry) => entry.file === file);
        const stamp = changeOf(from, file);
        change = newest([
          stamp,
          event
            ? {
                file: keyOf(file),
                at: event.at ?? stamp?.at ?? noteTime(from, file),
              }
            : null,
        ]);
        changes.set(file, change);
      }
      return change;
    };
    /** Files that are new or gone, and could lead an import to another file. */
    const moved = listMoved(from);
    const extensions = listExtensions(report.extensions);
    const separateFolders = [[config.paths.draft, config.paths.ui]] as const;
    const takenOver = (
      others: readonly string[],
      moves: readonly string[] = moved,
    ) =>
      newest(
        moves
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
      const change = newest([
        ...[...new Set([...from.settings, ...settings])].map(
          (file) => isNew(from.settings, file) ?? changeAt(file),
        ),
        ...[...new Set([...from.publicFiles, ...publicFiles])].map(
          (file) => isNew(from.publicFiles, file) ?? changeAt(file),
        ),
        ...shared.bytes.map((file) => changeAt(file)),
        compareValues(from, from.firstShared, shared.values),
        takenOver(Object.keys(shown.shared).map(pathOf)),
        ...changedPackages(from, packages),
      ]);
      return keep(from, "shared", change);
    }

    /** The first folder of an installed package that is not as in the snapshot. */
    function changedPackages(from: Snapshot, now: PackageFiles | null) {
      const folders = now === null ? [] : changedFolders(from.packages, now);
      return folders
        .slice(0, 1)
        .map((folder) => ({ file: keyOf(folder), at: packagesChangedAt }));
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
      const others = namedOf(item.id);
      const unsure = loaded.unsure.get(item.id) ?? [];
      ownBytes.set(item.id, own.bytes);
      const before = from.first.get(item.id);
      const name = `item ${item.id}`;
      const change = newest([
        ...[...own.bytes, ...others].map((file) => changeAt(file)),
        before
          ? compareValues(from, before, files)
          : changeOfValues(from, own.values),
        takenOver([...Object.keys(files).map(pathOf), ...others]),
        ...(inlines(item.id)
          ? moved
              .filter((file) => !NOT_INLINED.test(file))
              .map((file) => ({
                file: keyOf(file),
                at: statOf(file)?.ctimeMs ?? noteTime(from, file),
              }))
          : []),
      ]);
      if (!before) from.first.set(item.id, files);
      const kept = keep(from, name, change);
      sure.set(item.id, newest([forAll, kept]));
      return newest([
        kept,
        // Nothing keeps these, because the next look can know whose they are.
        ...unsure.map((file) => changeAt(file)),
        takenOver(unsure),
      ]);
    }

    /** The style sheets behind index files, and what only a page has loaded. */
    const namedOf = (id: string): string[] => [
      ...Object.keys(shown.items[id]?.styles ?? {}).map(pathOf),
      ...(loaded.files.get(id) ?? []),
      ...(inlines(id) ? readInlined().files : []),
    ];
    const othersOf = (id: string): string[] => [
      ...namedOf(id),
      ...(loaded.unsure.get(id) ?? []),
    ];
    const ownBytes = new Map<string, string[]>();
    /** By item, the change of a file that is on its list for sure. */
    const sure = new Map<string, ChangedFile | null>();
    const forAll = await changedForAll(from);
    const changed = new Map<string, ChangedFile | null>();
    for (const item of items)
      changed.set(item.id, newest([forAll, await changedFor(from, item)]));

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

    function changedForItem(id: string, includeUnnamed = false) {
      const known = changed.get(id) ?? null;
      const more = [
        ...(loaded.unnamed.get(id) ?? []),
        ...(loaded.open.get(id) ?? []),
      ];
      return includeUnnamed ? newest([known, ...more.map(changeAt)]) : known;
    }

    async function describe(id: string, since: number): Promise<Look> {
      // The page of the item can be the one that still loads such a file. Without
      // it on the list, the mark would stay when the file changes later.
      const users = new Set([
        ...Object.keys(sources[id]?.files ?? {}).map(pathOf),
        ...othersOf(id),
      ]);
      const usesAny = [...users].some(canLoadAny);
      const asked = (loaded.open.get(id) ?? []).filter((file) => {
        const entry = report.asked?.find((other) => other.file === file);
        if (entry !== undefined && entry.at <= since) return true;
        // The page has loaded it for another item. It asks for no file twice, so
        // it says nothing when this item uses the file too.
        const near = report.files.filter((other) => other.file === file);
        return (
          near.some(({ nearStories }) => nearStories !== undefined) &&
          (usesAny ||
            near.some(({ importers }) =>
              importers?.some((importer) => users.has(importer)),
            ))
        );
      });
      const mine = [
        ...new Set([
          ...othersOf(id),
          ...(loaded.unnamed.get(id) ?? []),
          ...asked,
        ]),
      ];
      const own = ownBytes.get(id) ?? [];
      const all = [
        ...new Set([
          ...own,
          ...mine,
          ...shared.bytes,
          ...settings,
          ...publicFiles,
        ]),
      ];
      const values = Object.keys(shared.values).map(pathOf);
      const stamps = new Map(
        [...all, ...values].map((file) => [file, stampOf(file)]),
      );
      // Another click can replace both while this waits.
      const [packagesThen, knownThen] = [packages, known];
      const lists = await Promise.all([
        describeFiles(mine),
        describeFiles(shared.bytes, shared.values),
        describeFiles(settings),
        describeFiles(publicFiles),
      ]);
      /** The last of these files that is not as in this look. */
      const compare = (files: readonly string[]) =>
        newest(
          files.filter((file) => stampOf(file) !== stamps.get(file)).map(nowAt),
        );
      // The files can change after `read` has looked at them, and while this
      // reads them. So each one has to be as in the snapshot after its hash.
      const certain = newest([
        sure.get(id) ?? null,
        ...[
          ...own,
          ...namedOf(id),
          ...shared.bytes,
          ...settings,
          ...publicFiles,
        ].map((file) => changeOf(from, file)),
        ...changedPackages(from, packagesThen),
      ]);
      const change = newest([
        certain,
        changedForItem(id, true),
        ...[...mine, ...(loaded.open.get(id) ?? [])].map((file) =>
          changeOf(from, file),
        ),
      ]);
      return {
        change,
        isForNow: change !== null && certain === null,
        lists: [
          ...lists,
          names,
          inlines(id) ? { [INLINED_NAMES]: readInlined().names } : {},
          // The previews have these packages. A package can change after the last
          // walk, and then the next one finds another hash.
          { [PACKAGES_PATH]: from.packages.hash },
        ].filter((list) => Object.keys(list).length > 0),
        async again(changes) {
          const written = new Set(
            changes.flatMap(({ from, to }) => [pathOf(from), pathOf(to)]),
          );
          const isOther = (file: string) => !written.has(file);
          const joined = [
            ...listSettings(),
            ...listPublicFilesOnDisk(root, appDir),
          ];
          const folders =
            packagesThen && packages
              ? changedFolders(packagesThen, packages)
              : [];
          const moves = [
            ...[...(known ?? [])].filter((file) => !knownThen?.has(file)),
            ...[...(knownThen ?? [])].filter((file) => !statOf(file)),
          ].filter(isOther);
          return newest([
            compare(all.filter(isOther)),
            ...joined
              .filter((file) => isOther(file) && !stamps.has(file))
              .map(nowAt),
            await compareIndexFiles(values.filter(isOther)),
            takenOver([...all, ...values], moves),
            ...folders.slice(0, 1).map((folder) => ({
              file: keyOf(folder),
              at: packagesChangedAt,
            })),
          ]);
        },
      };

      /** A new export for another component changes nothing. */
      async function compareIndexFiles(files: string[]) {
        const edited = files.filter(
          (file) => stampOf(file) !== stamps.get(file),
        );
        if (edited.length === 0) return null;
        const { shared: now } = await reader.readShown(
          items,
          settings.filter((file) => CONFIG_SCRIPT.test(basename(file))),
        );
        return newest(
          edited
            .filter((file) => now[keyOf(file)] !== shared.values[keyOf(file)])
            .map(nowAt),
        );
      }
    }

    return {
      changed: changedForItem,
      describe,
      async isCurrent(list) {
        for (const [key, hash] of Object.entries(list)) {
          if (key === PACKAGES_PATH) {
            if (packages?.hash !== hash) return false;
            continue;
          }
          const named =
            key === INLINED_NAMES ? readInlined().names : names[key];
          if (named !== undefined) {
            if (named !== hash) return false;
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
    given: Set<string>,
  ): {
    files: Map<string, string[]>;
    /**
     * By item, the files that the reader does not know, and that a page asked
     * for without a story, or before it showed this item.
     */
    unsure: Map<string, string[]>;
    /**
     * By item without a page that has said what it loaded. Every loaded file
     * that the reader does not know can be one of its files.
     */
    unnamed: Map<string, string[]>;
    /**
     * By item, the files of other items that a page has asked for and has not
     * named, or that it loaded before it showed this item. The item can use them
     * in a way that the reader does not follow. A mark counts them only while
     * they have changed, because the other item is the likely one.
     */
    open: Map<string, string[]>;
  } {
    const byComponent = new Map<string, Set<string>>();
    const nearComponent = new Map<string, Set<string>>();
    const nobody = new Set<string>();
    const note = (
      where: Map<string, Set<string>>,
      file: string,
      stories: readonly string[],
    ) => {
      for (const story of stories) {
        const name = componentOf(story);
        where.set(name, (where.get(name) ?? new Set()).add(file));
      }
    };
    for (const { file, stories, nearStories = [] } of report.files) {
      if (stories === null) nobody.add(file);
      note(byComponent, file, stories ?? []);
      note(nearComponent, file, nearStories);
    }
    /** Files that the reader gives to some item, so it knows who uses them. */
    const known = new Set(
      items.flatMap(({ id }) => [
        ...Object.keys(sources[id]?.files ?? {}).map(pathOf),
      ]),
    );
    // Vite can ask for a draft again after an approval has moved it. The items
    // that used it have another list now, and the others never had it.
    const gone = new Set<string>();
    // The files that the reader still names are there, or the reader is behind.
    for (const file of given)
      if (!known.has(file) && !statOf(file)) gone.add(file);
    for (const file of gone) known.add(file);
    for (const file of known) given.add(file);
    /** Nothing here waits, so one look at each file is enough for all items. */
    const hasOpenImport = remembered(canLoadAny);
    const files = new Map<string, string[]>();
    const unsure = new Map<string, string[]>();
    const unnamed = new Map<string, string[]>();
    const open = new Map<string, string[]>();
    const asked = report.asked?.map(({ file }) => file) ?? [...nobody];
    for (const { id, stories } of items) {
      const own = sources[id]?.files ?? {};
      const pages = new Set(stories.map((story) => componentOf(story.id)));
      const mine = [...pages].flatMap((page) => [
        ...(byComponent.get(page) ?? []),
      ]);
      const near = [...pages].flatMap((page) => [
        ...(nearComponent.get(page) ?? []),
      ]);
      const isListed = (file: string) =>
        [own, shown.shared].some((list) => Object.hasOwn(list, keyOf(file)));
      const { leftOut, usedIndexes } = confirmLeftOut({
        candidates: shown.items[id]?.leftOut ?? [],
        takes: shown.takes,
        loaded: new Set([...mine, ...near, ...nobody]),
        listed: [...Object.keys(own), ...Object.keys(shown.shared)].map(pathOf),
        isListed,
        hasOpenImport,
      });
      const isMine = (file: string) =>
        !leftOut.has(file) && (usedIndexes.has(file) || !isListed(file));
      const isUnknown = (file: string) => !known.has(file);
      const named = new Set(mine.filter(isMine));
      files.set(id, [...named]);
      unsure.set(
        id,
        [...new Set([...nobody, ...near])].filter(
          (file) => isUnknown(file) && isMine(file) && !named.has(file),
        ),
      );
      open.set(
        id,
        [...new Set([...asked, ...near])].filter(
          (file) => !gone.has(file) && isMine(file) && !named.has(file),
        ),
      );
      if (mine.length === 0)
        unnamed.set(
          id,
          report.files
            .map(({ file }) => file)
            .filter((file) => isUnknown(file) && isMine(file)),
        );
    }
    return { files, unsure, unnamed, open };
  }

  /**
   * The candidates that the page loads only for an index file of which the item
   * uses other names, or for another one of them. The builder says who imports a
   * file. When it does not, or when a file of the item has an import that no
   * builder follows, a candidate can be there for the item, so it counts.
   *
   * An index file on the list of the item has the hash of the names that the
   * reader finds. The builder can know more: an alias, a glob or a plugin leads
   * there too. Then every file behind it counts, and so do its own bytes, because
   * it can lead to another file later.
   */
  function confirmLeftOut({
    candidates,
    takes,
    loaded,
    listed,
    isListed,
    hasOpenImport,
  }: {
    candidates: readonly string[];
    takes: ShownSources["takes"];
    /** What the pages of the item loaded, or what they can have loaded. */
    loaded: ReadonlySet<string>;
    listed: readonly string[];
    /** True for a file on the list. A candidate is there only for its names. */
    isListed: (file: string) => boolean;
    hasOpenImport: (file: string) => boolean;
  }): { leftOut: ReadonlySet<string>; usedIndexes: ReadonlySet<string> } {
    const all = new Set(candidates.filter((file) => loaded.has(file)));
    const listedIndexes = [...all].filter(isListed);
    const others = [...loaded].filter((file) => !all.has(file));
    if ([...listed, ...others].some(hasOpenImport))
      return { leftOut: new Set(), usedIndexes: new Set(listedIndexes) };
    const reported = new Map(report.files.map((entry) => [entry.file, entry]));
    /** The index files of which the item takes only what the reader knows. */
    const indexes = new Set(listedIndexes);
    const left = new Set([...all].filter((file) => !indexes.has(file)));
    /** Only the page of another item has it. */
    const isElsewhere = (importer: string) =>
      reported.has(importer) && !loaded.has(importer);
    const isBeside = (importer: string) =>
      left.has(importer) || isElsewhere(importer);
    const isHarmless = (importer: string) =>
      isBeside(importer) || indexes.has(importer);
    /** No importer takes a name from it that the reader does not know. */
    const isKnown = (index: string): boolean => {
      const { importers = [], names = {} } = reported.get(index) ?? {};
      return (
        !importers.every(isElsewhere) &&
        importers.every((importer) => {
          if (isBeside(importer)) return true;
          const expected = takes.get(importer)?.get(index);
          if (expected === undefined) return false;
          // What another index file takes counts only when the item uses it.
          if (listedIndexes.includes(importer) && !indexes.has(importer))
            return false;
          const taken = names[importer];
          return (
            expected === null ||
            (taken !== undefined && taken.every((name) => expected.has(name)))
          );
        })
      );
    };
    for (let size = -1; size !== left.size + indexes.size;) {
      size = left.size + indexes.size;
      for (const index of indexes) if (!isKnown(index)) indexes.delete(index);
      for (const file of left) {
        const { importers = [] } = reported.get(file) ?? {};
        const here = importers.filter((one) => loaded.has(one));
        if (here.length === 0 || !importers.every(isHarmless))
          left.delete(file);
      }
    }
    return {
      leftOut: new Set([...left, ...indexes]),
      usedIndexes: new Set(listedIndexes.filter((file) => !indexes.has(file))),
    };
  }

  function listMoved(from: Snapshot): string[] {
    const found = new Set<string>();
    for (const file of known ?? []) if (!from.known.has(file)) found.add(file);
    for (const file of from.known) if (!isRegular(file)) found.add(file);
    for (const { kind, file } of report.events) {
      const isThere = isRegular(file);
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
      const publicFiles = listPublicFilesOnDisk(root, appDir);
      const files = await listKnown();
      const { stamps, absent } = await stampAll(
        new Set([
          ...files,
          ...settings,
          ...publicFiles,
          ...listStorybook(root, appDir),
        ]),
      );
      const next = await look();
      report = EMPTY_REPORT;
      snapshot = {
        startedAt: null,
        ...{ stamps, absent, settings, publicFiles, packages: next },
        known: new Set([...files].filter((file) => stamps.has(file))),
        first: new Map(),
        firstShared: null,
        given: new Set(),
        noted: new Map(),
      };
    },
    start() {
      if (snapshot) snapshot.startedAt = Date.now();
    },
    report(next) {
      const events = next.events.filter(
        ({ file }) => !changesNoPreview(root, file),
      );
      report = { ...next, events };
    },
    hasReport({ stories }) {
      const pages = new Set(stories.map(({ id }) => componentOf(id)));
      return report.files.some(({ stories: named }) =>
        named?.some((story) => pages.has(componentOf(story))),
      );
    },
    isLoading: (before) =>
      [...(report.asked ?? []), ...(report.open ?? [])].some(
        ({ at }) => at <= before,
      ),
    openFile(before) {
      const found = report.open?.find(({ at }) => at <= before);
      return found ? keyOf(found.file) : null;
    },
    read,
    look,
  };
}

/** The part of a story's id that all stories of one title share. */
const componentOf = (story: string) => story.replace(/--.*$/, "");

const statOf = (file: string) => statSync(file, { throwIfNoEntry: false });

const isRegular = (file: string): boolean => statOf(file)?.isFile() === true;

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

function listStorybook(root: string, appDir: string): string[] {
  const queue = [join(appDir, ".storybook")];
  const found: string[] = [];
  for (let folder = queue.pop(); folder !== undefined; folder = queue.pop())
    for (const entry of entriesIn(folder)) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) queue.push(path);
      else if (!changesNoPreview(root, path)) found.push(path);
    }
  return found;
}

/** The files that `extends` and `references` of a tsconfig file name. */
function basesOf(file: string): string[] {
  // Nobody may write to a named pipe, and then a read never ends.
  if (!isRegular(file)) return [];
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
    .filter(isRegular);
}
