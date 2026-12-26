/**
 * Undoes the changes of a command that was killed. A transaction writes each
 * step to a journal in `.design-kit/recovery/<id>/` before it touches a file.
 * The folder goes away when the transaction ends, so a folder that stays after
 * its process is gone belongs to a command that stopped half way.
 *
 * `journal.jsonl` holds one JSON object per line, and `originals/` holds the
 * files from before the command. `aside/` holds the files that the command took
 * away. They are the same files on the disk as before, so they get the edit of a
 * program that still has one open. Each one stays until the end of the
 * transaction, which looks for such an edit. `kept.json` replaces the journal
 * when a file had the edit of someone else, so its original has to stay on disk.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import {
  basename,
  dirname,
  join,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  bringBack,
  contentOf,
  dropForGood,
  findAside,
  type FoundAside,
  hasCode,
  isFile,
  isFolder,
  listTree,
  removeIfEmpty,
  removeTree,
  restoreFile,
  type SavedFile,
  sha256,
  stateOf,
  writeDurably,
} from "./files";

export const STATE_FOLDER = ".design-kit";
const RECOVERY_FOLDER = "recovery";
const JOURNAL_FILE = "journal.jsonl";
const KEPT_FILE = "kept.json";
const ORIGINALS_FOLDER = "originals";
const ASIDE_FOLDER = "aside";
const GITIGNORE = "*\n";
const OWNER_ONLY = 0o600;

/** A file that has the edit of someone else, so nobody restored it. */
export interface KeptFile {
  /** Absolute. */
  path: string;
  /** The saved original. Null when the file did not exist before. */
  original: string | null;
  /**
   * The file with the edit, when it could not stay at `path`. Then `path` can
   * have its old content again.
   */
  copy?: string;
}

export interface JournalOptions {
  appDir: string;
  /** Such as "promote", for the messages about a recovery. */
  command: string;
}

type Line =
  | {
      type: "start";
      schemaVersion: 1;
      /** Part of the names of the transaction's temporary files. */
      id: string;
      command: string;
      startedAt: string;
    }
  /** A recovery adds its own process here. */
  | { type: "owner"; pid: number; start: string | null }
  | { type: "file"; path: string; original: OriginalLine | null }
  /** Written before the change. A null hash stands for a deletion. */
  | { type: "write"; path: string; hash: string | null }
  /**
   * Written after a new file is at its path. When the path is empty later, and
   * no later turn took the file away, someone else deleted it.
   */
  | { type: "placed"; path: string; turn: number }
  /** A folder that the transaction creates for its files. */
  | { type: "folder"; path: string }
  /** A path that commands of the transaction can also fill. */
  | { type: "tracked"; path: string }
  | { type: "done" };

interface OriginalLine {
  /** Relative to the recovery folder. */
  copy: string;
  hash: string;
  mode: number;
}

/** Folder names of the transactions that this process has open. */
const openJournals = new Set<string>();

/** Writes the journal of one transaction. The first entry creates its folder. */
export class Journal {
  readonly #options: JournalOptions | undefined;
  readonly #id: string;
  #folder: string | null = null;
  #file: number | null = null;
  readonly #copies = new Map<string, string>();
  readonly #recorded = new Map<string, string | null>();

  /** Without options it writes nothing, except the originals of kept files. */
  constructor(options: JournalOptions | undefined, id: string) {
    this.#options = options;
    this.#id = id;
  }

  save(
    files: readonly (readonly [path: string, original: SavedFile | null])[],
    { folders = [], tracked = [] }: { folders?: string[]; tracked?: string[] },
  ): void {
    if (!this.#options || files.length + folders.length + tracked.length === 0)
      return;
    const folder = this.#open(this.#options);
    this.#append([
      ...tracked.map((path) => ({ type: "tracked", path }) as const),
      ...folders.map((path) => ({ type: "folder", path }) as const),
      ...files.map(([path, saved]) => ({
        type: "file" as const,
        path,
        original: saved && {
          copy: this.#copy(folder, path, saved),
          hash: sha256(saved.bytes),
          mode: saved.mode,
        },
      })),
    ]);
  }

  /** Call it before the change, because a kill can follow at any time. */
  record(
    changes: readonly (readonly [path: string, hash: string | null])[],
  ): void {
    if (!this.#options) return;
    const added = changes.filter(
      ([path, hash]) => this.#recorded.get(path) !== hash,
    );
    if (added.length === 0) return;
    this.#open(this.#options);
    this.#append(added.map(([path, hash]) => ({ type: "write", path, hash })));
    for (const [path, hash] of added) this.#recorded.set(path, hash);
  }

  /**
   * Call it when the new file is at its path. A kill right before it leaves a
   * doubt, and then the recovery puts the old file back.
   */
  recordPlaced(path: string, turn: number): void {
    if (this.#file !== null) this.#append([{ type: "placed", path, turn }]);
  }

  /**
   * Where a file can wait for the end of the transaction. A recovery finds it
   * there from its path. Null without a journal.
   */
  asidePath(path: string, turn: number): string | null {
    return this.#folder === null || !this.#options
      ? null
      : asidePath(this.#folder, turn, this.#options.appDir, path);
  }

  /**
   * Marks the changes as final, so that no recovery undoes them. Throws when
   * the disk does not take the mark. `dropAside` runs after the mark, and
   * returns false when a file is left for the next recovery.
   */
  finish(dropAside: () => boolean = () => true): void {
    if (this.#file !== null) this.#append([{ type: "done" }]);
    this.#close();
    const isEmpty = dropAside();
    // The mark counts. The next recovery deletes a folder that stays.
    if (this.#folder !== null && isEmpty) attempt(() => tidy(this.#folder!));
  }

  /** Ends the journal, but its folder keeps the originals of these files. */
  keep(files: readonly (readonly [string, SavedFile | null])[]): KeptFile[] {
    const copyOf = (path: string, saved: SavedFile): string => {
      this.#folder ??= mkdtempSync(join(tmpdir(), "design-kit-recovery-"));
      return join(this.#folder, this.#copy(this.#folder, path, saved));
    };
    const kept = files.map(([path, saved]) => ({
      path,
      original: saved && copyOf(path, saved),
    }));
    if (this.#folder !== null) writeKept(this.#folder, kept);
    this.finish();
    return kept;
  }

  /** Leaves the journal open for the next recovery. */
  abandon(): void {
    this.#close();
  }

  #copy(folder: string, path: string, saved: SavedFile): string {
    const known = this.#copies.get(path);
    if (known !== undefined) return known;
    const copy = `${ORIGINALS_FOLDER}/${innerPath(
      this.#options?.appDir ?? parse(path).root,
      path,
    )}`;
    const file = join(folder, copy);
    mkdirSync(dirname(file), { recursive: true });
    writeDurably(file, saved.bytes, { mode: OWNER_ONLY });
    this.#copies.set(path, copy);
    return copy;
  }

  #open({ appDir, command }: JournalOptions): string {
    if (this.#folder !== null) return this.#folder;
    const now = new Date().toISOString();
    const root = join(prepareStateFolder(appDir), RECOVERY_FOLDER);
    const name = folderName(now.replaceAll(/[:.]/g, "-"));
    openJournals.add(name);
    const folder = join(root, name);
    mkdirSync(folder, { recursive: true });
    this.#folder = folder;
    this.#file = openSync(join(folder, JOURNAL_FILE), "ax", OWNER_ONLY);
    this.#append([
      {
        type: "start",
        schemaVersion: 1,
        id: this.#id,
        command,
        startedAt: now,
      },
      thisProcess(),
    ]);
    return folder;
  }

  #append(lines: readonly Line[]): void {
    if (this.#file === null) throw new Error("The journal is closed.");
    const { appDir } = this.#options!;
    appendLines(
      this.#file,
      lines.map((line) =>
        "path" in line
          ? { ...line, path: relativePath(appDir, line.path) }
          : line,
      ),
    );
  }

  #close(): void {
    if (this.#file !== null) closeSync(this.#file);
    this.#file = null;
    if (this.#folder !== null) openJournals.delete(basename(this.#folder));
  }
}

// ---- Recovery

export interface OpenRecovery {
  command: string;
  startedAt: string;
  /** Absolute. */
  folder: string;
  /** Files that differ from their original. Absolute. */
  files: string[];
}

export interface Recovery extends Omit<OpenRecovery, "files"> {
  restored: string[];
  kept: KeptFile[];
  /** Files that could not be restored. The next recovery tries again. */
  problems: string[];
}

/**
 * Whether a process ended in the middle of its changes. A folder that only keeps
 * an original has no journal any more.
 */
export function hasAbandonedChanges(appDir: string): boolean {
  return listAbandoned(appDir).some(
    ({ journal }) =>
      journal !== null && (journal === "damaged" || !journal.isDone),
  );
}

/** Lists what a killed command left behind. Changes nothing. */
export function findOpenRecoveries(appDir: string): OpenRecovery[] {
  return listAbandoned(appDir).flatMap(({ folder, journal }) => {
    if (journal === null || (journal !== "damaged" && journal.isDone))
      return [];
    if (journal === "damaged") {
      return isFolder(join(folder, ORIGINALS_FOLDER))
        ? [{ ...UNKNOWN, folder, files: [] }]
        : [];
    }
    const { command, startedAt } = journal;
    const files = [
      ...[...journal.files]
        .filter(([path, { original, written }]) => {
          const copy = original && join(folder, original.copy);
          const bytes =
            copy && isFile(copy) ? unlessGone(() => readFileSync(copy)) : null;
          // The recovery reports a copy that is gone.
          if (copy !== null && bytes === null) return true;
          return stateOf(path, bytes, written) !== "original";
        })
        .map(([path]) => path),
      ...unknownFiles(journal),
    ];
    return files.length > 0 ? [{ command, startedAt, folder, files }] : [];
  });
}

/**
 * Restores the files of every command that was killed. A file is restored only
 * when it still has the content that the command wrote. Any other file stays as
 * it is, and its original stays in the recovery folder.
 */
export function recoverFiles(appDir: string): Recovery[] {
  const found: Recovery[] = [];
  for (const { folder: abandoned, journal } of listAbandoned(appDir)) {
    if (journal === null) {
      attempt(() => tidy(abandoned));
      continue;
    }
    if (journal === "damaged") {
      if (isFolder(join(abandoned, ORIGINALS_FOLDER))) {
        found.push({
          ...UNKNOWN,
          folder: abandoned,
          restored: [],
          kept: [],
          problems: [
            `${relativePath(appDir, join(abandoned, JOURNAL_FILE))} cannot be read. Compare the files in ${ORIGINALS_FOLDER} beside it with the app, then delete the folder.`,
          ],
        });
      } else attempt(() => tidy(abandoned));
      continue;
    }
    const folder = claim(abandoned);
    // Another process was faster, and it restores the files.
    if (folder === null) continue;
    try {
      found.push({
        command: journal.command,
        startedAt: journal.startedAt,
        folder,
        ...(journal.isDone
          ? { restored: [], problems: [], kept: endCommit(folder, journal) }
          : restoreAll(folder, journal)),
      });
    } finally {
      openJournals.delete(basename(folder));
    }
  }
  return found.filter(
    ({ restored, kept, problems }) =>
      restored.length + kept.length + problems.length > 0,
  );
}

const UNKNOWN = { command: "", startedAt: "" } as const;

/** Deletes what a finished transaction could not. Returns the edits in it. */
function endCommit(folder: string, journal: JournalContent): KeptFile[] {
  const kept: KeptFile[] = [];
  let isEmpty = true;
  for (const [path, { original, written }] of journal.files) {
    // The hash is enough, because the original may be gone already.
    const isKnown = (current: Buffer | null) => {
      const hash = current && sha256(current);
      return hash === original?.hash || written.has(hash);
    };
    try {
      for (const { file } of listAside(folder, journal, path)) {
        const copy = dropForGood(file, path, isKnown);
        if (copy !== null) kept.push({ path, original: null, copy });
      }
    } catch {
      isEmpty = false;
    }
  }
  if (isEmpty) attempt(() => tidy(folder));
  return kept;
}

/** The files that the transaction set aside for a path, the newest first. */
function listAside(
  folder: string,
  { id, appDir }: JournalContent,
  path: string,
): FoundAside[] {
  const root = join(folder, ASIDE_FOLDER);
  const turns = isFolder(root) ? readdirSync(root).map(Number) : [];
  return findAside(
    path,
    id,
    turns.map((turn) => ({
      file: asidePath(folder, turn, appDir, path),
      turn,
    })),
  );
}

function restoreAll(
  folder: string,
  journal: JournalContent,
): Pick<Recovery, "restored" | "kept" | "problems"> {
  const restored: string[] = [];
  const kept: KeptFile[] = [];
  const problems: string[] = [];
  for (const [path, { original, written, placed }] of journal.files) {
    try {
      const copy = original && join(folder, original.copy);
      const bytes = copy === null ? null : readFileSync(copy);
      if (bytes !== null && sha256(bytes) !== original?.hash) {
        problems.push(`The saved original of ${path} is damaged.`);
        continue;
      }
      const before = stateOf(path, bytes, written);
      const accepts = (current: Buffer | null) =>
        contentOf(current, bytes, written) !== "foreign";
      const aside = listAside(folder, journal, path);
      // The transaction itself took the file away when that was a later turn.
      const isDeleted =
        !existsSync(path) && placed !== null && placed >= (aside[0]?.turn ?? 0);
      for (const { file } of aside) {
        const edits = isDeleted
          ? [dropForGood(file, path, accepts)]
          : bringBack(file, path, { id: journal.id, accepts });
        for (const edit of edits)
          if (edit !== null) kept.push({ path, original: null, copy: edit });
      }
      if (isDeleted) {
        if (bytes !== null) kept.push({ path, original: copy });
        continue;
      }
      switch (stateOf(path, bytes, written)) {
        case "original":
          // The file that was set aside is back.
          if (before !== "original") restored.push(path);
          break;
        case "written":
          restoreFile(
            path,
            bytes && original ? { bytes, mode: original.mode } : null,
            { id: journal.id, accepts },
          );
          restored.push(path);
          break;
        case "foreign":
          kept.push({ path, original: copy });
          break;
      }
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  for (const path of unknownFiles(journal)) {
    if (!kept.some(({ copy }) => copy === path))
      kept.push({ path, original: null });
  }

  for (const path of restored) {
    const top = journal.tracked.find((root) => path.startsWith(root + sep));
    let parent = dirname(path);
    while (top !== undefined && parent.startsWith(top + sep)) {
      const empty = parent;
      attempt(() => removeIfEmpty(empty));
      parent = dirname(parent);
    }
  }
  for (const path of journal.folders.sort().reverse()) {
    attempt(() => removeIfEmpty(path));
  }
  if (problems.length === 0) {
    writeKept(folder, kept);
    appendTo(folder, { type: "done" });
    attempt(() => tidy(folder));
  }
  return { restored, kept, problems };
}

/** New files where a command could write. The journal does not know them. */
function unknownFiles({ files, tracked }: JournalContent): string[] {
  return tracked.flatMap((root) =>
    (isFile(root) ? [root] : listTree(root).files).filter(
      (path) => !files.has(path),
    ),
  );
}

interface JournalContent {
  appDir: string;
  id: string;
  command: string;
  startedAt: string;
  owner: { pid: number; start: string | null } | null;
  files: Map<
    string,
    {
      original: OriginalLine | null;
      written: Set<string | null>;
      /** The last turn whose new file got to the path. */
      placed: number | null;
    }
  >;
  folders: string[];
  tracked: string[];
  isDone: boolean;
}

/** The newest comes first, because it changed what the older ones left. */
function listAbandoned(
  appDir: string,
): { folder: string; journal: JournalContent | "damaged" | null }[] {
  const root = join(resolve(appDir), STATE_FOLDER, RECOVERY_FOLDER);
  const names = isFolder(root) ? unlessGone(() => readdirSync(root)) : null;
  return (names ?? [])
    .sort()
    .reverse()
    .flatMap((name) => {
      const pid = Number(FOLDER_NAME.exec(name)?.[1] ?? 0);
      if (pid === 0) return [];
      const folder = join(root, name);
      const journal = readJournal(folder, resolve(appDir));
      const start =
        journal !== null && journal !== "damaged" && journal.owner?.pid === pid
          ? journal.owner.start
          : null;
      return isOwned(name, pid, start) ? [] : [{ folder, journal }];
    });
}

/**
 * Null for a file or folder that is gone. A studio looks for killed commands
 * without the lock, so another process can end a recovery between a check and a
 * read.
 */
function unlessGone<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

/** Null when there is no journal. */
function readJournal(
  folder: string,
  appDir: string,
): JournalContent | "damaged" | null {
  const file = join(folder, JOURNAL_FILE);
  const lines = isFile(file)
    ? unlessGone(() => readFileSync(file, "utf8").split("\n"))
    : null;
  if (lines === null) return null;
  const content: JournalContent = {
    appDir,
    id: "",
    command: "",
    startedAt: "",
    owner: null,
    files: new Map(),
    folders: [],
    tracked: [],
    isDone: false,
  };
  const entryOf = (path: string) => {
    let entry = content.files.get(path);
    if (!entry) {
      entry = { original: null, written: new Set(), placed: null };
      content.files.set(path, entry);
    }
    return entry;
  };
  let isStarted = false;
  for (const text of lines) {
    const line = parseLine(text);
    // A kill can cut a line. The change after it did not happen.
    if (line === null) continue;
    if (!isStarted && line.type !== "start") return "damaged";
    switch (line.type) {
      case "start":
        content.id = line.id;
        content.command = line.command;
        content.startedAt = line.startedAt;
        isStarted = true;
        break;
      case "owner":
        content.owner = line;
        break;
      case "file":
        entryOf(resolve(appDir, line.path)).original = line.original;
        break;
      case "write":
        entryOf(resolve(appDir, line.path)).written.add(line.hash);
        break;
      case "placed":
        entryOf(resolve(appDir, line.path)).placed = line.turn;
        break;
      case "folder":
        content.folders.push(resolve(appDir, line.path));
        break;
      case "tracked":
        content.tracked.push(resolve(appDir, line.path));
        break;
      case "done":
        content.isDone = true;
        break;
    }
  }
  return isStarted ? content : "damaged";
}

function parseLine(text: string): Line | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { type, path } = value;
  if (type === "done") return { type };
  if (type === "start") {
    const { schemaVersion, id, command, startedAt } = value;
    return schemaVersion === 1 &&
      typeof id === "string" &&
      /^[0-9a-f]+$/.test(id) &&
      typeof command === "string" &&
      typeof startedAt === "string"
      ? { type, schemaVersion, id, command, startedAt }
      : null;
  }
  if (type === "owner") {
    const { pid, start } = value;
    return typeof pid === "number" &&
      (start === null || typeof start === "string")
      ? { type, pid, start }
      : null;
  }
  if (typeof path !== "string") return null;
  switch (type) {
    case "folder":
    case "tracked":
      return { type, path };
    case "write": {
      const { hash } = value;
      return hash === null || typeof hash === "string"
        ? { type, path, hash }
        : null;
    }
    case "placed": {
      const { turn } = value;
      return typeof turn === "number" ? { type, path, turn } : null;
    }
    case "file": {
      const { original } = value;
      if (original === null) return { type, path, original };
      if (!isRecord(original)) return null;
      const { copy, hash, mode } = original;
      return typeof copy === "string" &&
        typeof hash === "string" &&
        typeof mode === "number"
        ? { type, path, original: { copy, hash, mode } }
        : null;
    }
    default:
      return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// ---- Folders

/** The process id in the name shows who works on the folder. */
const FOLDER_NAME = /_(\d+)_[0-9a-f]+$/;

function folderName(time: string): string {
  return `${time}_${process.pid}_${randomBytes(4).toString("hex")}`;
}

/** Takes the folder of a dead process. Null when someone else has taken it. */
function claim(folder: string): string | null {
  const name = folderName(basename(folder).replace(FOLDER_NAME, ""));
  const claimed = join(dirname(folder), name);
  openJournals.add(name);
  try {
    renameSync(folder, claimed);
    appendTo(claimed, thisProcess());
    return claimed;
  } catch {
    openJournals.delete(name);
    if (!isFolder(folder)) return null;
    // Windows refuses it while a program has a file in the folder open. The
    // caller has the lock of the files, so nobody else can take the folder.
    openJournals.add(basename(folder));
    return folder;
  }
}

/** Deletes what a finished transaction does not need any more. */
function tidy(folder: string): void {
  const kept = readKept(folder);
  if (kept === null) removeTree(folder);
  else {
    removeTree(join(folder, ASIDE_FOLDER));
    rmSync(join(folder, JOURNAL_FILE), { force: true });
    const { files, folders } = listTree(join(folder, ORIGINALS_FOLDER));
    for (const file of files) {
      if (!kept.has(relativePath(folder, file))) rmSync(file, { force: true });
    }
    for (const each of folders.reverse()) removeIfEmpty(each);
  }
  const root = dirname(folder);
  if (basename(root) !== RECOVERY_FOLDER) return;
  removeIfEmpty(root);
  removeStateFolder(dirname(root));
}

/**
 * Removes the folder when nothing is in it, so that an app that never ran the
 * studio gets none from `promote`.
 */
export function removeStateFolder(state: string): void {
  const ignore = join(state, ".gitignore");
  const names = readdirSync(state);
  if (
    names.length !== 1 ||
    names[0] !== ".gitignore" ||
    readFileSync(ignore, "utf8") !== GITIGNORE
  )
    return;
  rmSync(ignore);
  try {
    rmdirSync(state);
  } catch {
    // Another command has just put a file there.
    writeFileSync(ignore, GITIGNORE);
  }
}

/** Creates the folder for local state. Git ignores everything in it. */
export function prepareStateFolder(appDir: string): string {
  const folder = join(resolve(appDir), STATE_FOLDER);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const ignore = join(folder, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, GITIGNORE);
  return folder;
}

/** Does nothing when no original has to stay. */
function writeKept(folder: string, kept: readonly KeptFile[]): void {
  if (kept.every(({ original }) => original === null)) return;
  const files = kept.map(({ path, original }) => ({
    path,
    original: original && relativePath(folder, original),
  }));
  writeDurably(
    join(folder, KEPT_FILE),
    `${JSON.stringify({ files }, null, 2)}\n`,
    { mode: OWNER_ONLY },
  );
}

/** The originals that must stay, relative to the folder. */
function readKept(folder: string): Set<string> | null {
  const file = join(folder, KEPT_FILE);
  if (!isFile(file)) return null;
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isRecord(value) || !Array.isArray(value.files)) return null;
    return new Set(
      value.files.flatMap((entry: unknown) =>
        isRecord(entry) && typeof entry.original === "string"
          ? [entry.original]
          : [],
      ),
    );
  } catch {
    // The journal is still there, and the recovery writes this file again.
    return null;
  }
}

function appendTo(folder: string, line: Line): void {
  const file = openSync(join(folder, JOURNAL_FILE), "a");
  try {
    // A kill can leave a line without its end.
    writeSync(file, "\n");
    appendLines(file, [line]);
  } finally {
    closeSync(file);
  }
}

function appendLines(file: number, lines: readonly Line[]): void {
  writeSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  fsyncSync(file);
}

/** The path of an app file inside a folder of the journal. */
function innerPath(appDir: string, path: string): string {
  return relativePath(appDir, path)
    .replaceAll("../", "_parent/")
    .replace(":", "");
}

/** No tool takes a file with this ending for a source file. */
function asidePath(
  folder: string,
  turn: number,
  appDir: string,
  path: string,
): string {
  const name = `${innerPath(appDir, path)}.tmp`;
  return join(folder, ASIDE_FOLDER, String(turn), name);
}

/** With forward slashes, so that the messages and files look the same everywhere. */
function relativePath(from: string, path: string): string {
  return relative(from, path).replaceAll("\\", "/");
}

function attempt(action: () => void): void {
  try {
    action();
  } catch {
    // The next recovery cleans up.
  }
}

// ---- Processes

function thisProcess(): Line {
  return { type: "owner", pid: process.pid, start: startOf(process.pid) };
}

function isOwned(name: string, pid: number, start: string | null): boolean {
  if (pid === process.pid) return openJournals.has(name);
  try {
    // Signal 0 only checks that the process exists.
    process.kill(pid, 0);
  } catch (error) {
    // Any other error means that the process belongs to another user.
    if (error instanceof Error && "code" in error && error.code === "ESRCH")
      return false;
  }
  // The system can give the id of a dead process to a new one.
  const current = start === null ? null : startOf(pid);
  return current === null || current === start;
}

/** A text that differs for two processes with one id. Null when unknown. */
export function startOf(pid: number): string | null {
  try {
    if (process.platform === "linux") {
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8");
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The name of the program is in parentheses, and it may hold spaces.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return fields[19] === undefined ? null : `${boot.trim()} ${fields[19]}`;
    }
    if (process.platform === "darwin") {
      const { stdout } = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      });
      return stdout.trim() || null;
    }
  } catch {
    // The process ended, or the system does not say.
  }
  return null;
}
