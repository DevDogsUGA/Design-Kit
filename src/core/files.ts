/** Reads and restores single files. Transactions and crash recovery share it. */
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export interface SavedFile {
  bytes: Buffer;
  mode: number;
}

/** Read, write, and enter permission for the owner of a folder. */
export const OWNER_ACCESS = 0o700;
const PERMISSIONS = 0o7777;
const BUSY_TRIES = 20;
const BUSY_WAIT_MS = 15;
const SKIPPED_FOLDERS = new Set(["node_modules", ".git"]);

/** Returns the lowercase hex SHA-256 hash of `content`. */
export function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function readSaved(file: string): SavedFile {
  return { bytes: readFileSync(file), mode: statSync(file).mode };
}

export function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** False for a link to a folder. */
export function isFolder(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/**
 * Whose content a path holds: the original, something that the transaction
 * wrote, or the edit of someone else.
 */
export type Content = "original" | "written" | "foreign";

/**
 * `current` and `original` are null for a missing file. `written` holds the hash
 * of everything that the transaction wrote to the path, and null for a deletion.
 */
export function contentOf(
  current: Buffer | null,
  original: Buffer | null,
  written: ReadonlySet<string | null>,
): Content {
  const isOriginal =
    current === null ? original === null : original?.equals(current);
  if (isOriginal) return "original";
  return written.has(current && sha256(current)) ? "written" : "foreign";
}

/** Null when there is nothing. Throws for a folder. */
export function readCurrent(path: string): Buffer | null {
  return existsSync(path) ? unlessGone(() => readFileSync(path)) : null;
}

/** Null for a file or folder that another process takes away before the read. */
export function unlessGone<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

/**
 * Without design-kit.json no command works in the app. So an undo brings it
 * back, also when someone deleted it while a command ran.
 */
export const isNeeded = (path: string, original: Buffer | null): boolean =>
  original !== null && basename(path) === "design-kit.json";

/** Whose content is at the path. A folder comes from someone else. */
export function stateOf(
  path: string,
  original: Buffer | null,
  written: ReadonlySet<string | null>,
): Content {
  return existsSync(path) && !isFile(path)
    ? "foreign"
    : contentOf(readCurrent(path), original, written);
}

/** Someone else changed a file that a transaction was about to change. */
export class FileConflict extends Error {
  readonly path: string;
  /**
   * The file with the edit, when it could not stay at `path`. Someone wrote it
   * through a file that was still open, or saved the path once more.
   */
  readonly copy: string | null;

  constructor(path: string, copy: string | null = null) {
    super(`${path} changed while Design-Kit worked on it.`);
    this.path = path;
    this.copy = copy;
  }
}

/** Decides from the present content whether a change may go on. */
export type Accepts = (current: Buffer | null) => boolean;

export interface ChangeOptions {
  /** A random part of the temporary names. A recovery finds them with it. */
  id: string;
  accepts?: Accepts;
  /** For a file that stays until the commit. Default: a name beside the path. */
  aside?: AsidePlace;
}

export interface AsidePlace {
  /** Counts up, because one path can change more than once. */
  turn: number;
  /**
   * A path that no tool of the app reads. Null when there is none. On another
   * disk than the file, the file stays beside its old path.
   */
  path: string | null;
}

/**
 * Writes a file through a temporary one beside it, so that a kill leaves the old
 * content or the new one. Any other content is the edit of a person. The old
 * file first gets another name, and the new one never replaces anything, so an
 * edit at any moment stays. A missing mode keeps the one of the present file.
 * Throws `FileConflict` when `accepts` refuses what is there, and when someone
 * edits the file meanwhile. The path keeps the edit. The caller drops the old
 * file that it returns, or puts it back.
 */
export function replaceFile(
  path: string,
  { bytes, mode }: { bytes: Buffer; mode?: number },
  options: ChangeOptions,
): SetAside {
  const file = linkTarget(path);
  const temporary = temporaryName(file, options.id, "new");
  mkdirSync(dirname(file), { recursive: true });
  writeDurably(temporary, bytes, { flag: "wx" });
  try {
    const kept = mode ?? statSync(file, { throwIfNoEntry: false })?.mode;
    if (kept !== undefined) copyMode(temporary, kept);
    const old = setAside(file, options);
    try {
      place(temporary, file);
    } catch (error) {
      const copy = old.putBack();
      throw isTaken(error) ? new FileConflict(path, copy) : error;
    }
    return old;
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** A file under another name, until its deletion is final. */
export interface SetAside {
  /** The other name. Null when there was no file. */
  file: string | null;
  /** Whether someone wrote into the file since then. */
  isChanged: () => boolean;
  /** Deletes the file. Throws `FileConflict` when it changed. */
  drop: () => void;
  /** Returns the `copy` of a `FileConflict`. */
  putBack: () => string | null;
}

/**
 * Takes a file away before it checks the content, so that no edit can come
 * between the check and the deletion. Throws `FileConflict`, and puts the file
 * back, when `accepts` refuses the content.
 */
export function setAside(
  path: string,
  { id, accepts, aside: place }: ChangeOptions,
): SetAside {
  if (!existsSync(path)) {
    if (accepts?.(null) === false) throw new FileConflict(path);
    return {
      file: null,
      isChanged: () => false,
      drop: () => {},
      putBack: () => null,
    };
  }
  const aside = takeAway(path, id, place);
  // Without a check, nobody has to be able to read the file.
  let known: Buffer | null = null;
  if (accepts) {
    try {
      const bytes = readFileSync(aside);
      if (accepts(bytes)) known = bytes;
    } catch (error) {
      giveBack(aside, path, () => true);
      throw error;
    }
    if (known === null)
      throw new FileConflict(
        path,
        giveBack(aside, path, () => false),
      );
  }
  const isKnown = (bytes: Buffer) => known === null || known.equals(bytes);
  // Someone can delete the folder of Design-Kit. Then no edit is left to find.
  const isChanged = () => existsSync(aside) && !isKnown(readFileSync(aside));
  return {
    file: aside,
    isChanged,
    drop: () => {
      if (known !== null && isChanged())
        throw new FileConflict(
          path,
          giveBack(aside, path, () => false),
        );
      rmSync(aside, { force: true });
    },
    putBack: () => giveBack(aside, path, isKnown),
  };
}

/** Gives a file its other name, and returns that. */
function takeAway(path: string, id: string, place?: AsidePlace): string {
  const beside = temporaryName(path, id, `old${place?.turn ?? ""}`);
  // A relative link only works in its own folder.
  if (place?.path && !lstatSync(path).isSymbolicLink()) {
    mkdirSync(dirname(place.path), { recursive: true });
    try {
      renameBusy(path, place.path);
      return place.path;
    } catch (error) {
      if (!hasCode(error, "EXDEV")) throw error;
    }
  }
  renameBusy(path, beside);
  return beside;
}

/**
 * Puts a file back that was set aside. A file that someone saved at the path in
 * the meantime is newer and stays. Then the one that was set aside gets a name
 * of its own when it has an edit too. Returns that name.
 */
function giveBack(
  aside: string,
  path: string,
  isKnown: (bytes: Buffer) => boolean,
): string | null {
  mkdirSync(dirname(path), { recursive: true });
  try {
    place(aside, path);
  } catch (error) {
    if (!isTaken(error)) throw error;
    const bytes = readFileSync(aside);
    const isSaved =
      isKnown(bytes) || (isFile(path) && readFileSync(path).equals(bytes));
    if (!isSaved) {
      const copy = copyName(path);
      renameBusy(aside, copy);
      return copy;
    }
  }
  rmSync(aside, { force: true });
  return null;
}

/** `accepts` tells the content of Design-Kit from an edit. */
export type UndoOptions = Required<Pick<ChangeOptions, "id" | "accepts">>;

/**
 * Undoes one change: the file that was set aside replaces what Design-Kit wrote.
 * It stays the same file on the disk, so a program that has it open can go on.
 * Returns the files with an edit that could not be at the path.
 */
export function bringBack(
  aside: string,
  path: string,
  options: UndoOptions,
): string[] {
  const file = linkTarget(path);
  const copies: (string | null)[] = [];
  const catchEdit = <T>(action: () => T): T | null => {
    try {
      return action();
    } catch (error) {
      if (!(error instanceof FileConflict)) throw error;
      copies.push(error.copy);
      return null;
    }
  };
  const isOurs = isFile(file) && options.accepts(readFileSync(file));
  const ours = isOurs ? catchEdit(() => setAside(file, options)) : null;
  try {
    copies.push(giveBack(aside, file, options.accepts));
  } catch (error) {
    ours?.putBack();
    throw error;
  }
  catchEdit(() => ours?.drop());
  return copies.filter((copy) => copy !== null);
}

/**
 * Deletes a file that was set aside and that nobody needs any more. An edit gets
 * a file of its own beside the path, even when it comes right before the
 * deletion. Returns that file.
 */
export function dropForGood(
  aside: string,
  path: string,
  accepts: Accepts,
): string | null {
  if (!existsSync(aside)) return null;
  const copy = copyName(linkTarget(path));
  if (!accepts(readFileSync(aside))) {
    mkdirSync(dirname(copy), { recursive: true });
    renameBusy(aside, copy);
    return copy;
  }
  const open = openSync(aside, "r");
  try {
    rmSync(aside, { force: true });
    // The open file still shows what came between the check and the deletion.
    const bytes = readFileSync(open);
    if (accepts(bytes)) return null;
    mkdirSync(dirname(copy), { recursive: true });
    writeDurably(copy, bytes, { flag: "wx" });
    return copy;
  } finally {
    closeSync(open);
  }
}

/** A file that a killed transaction set aside, and the turn of that change. */
export interface FoundAside {
  file: string;
  turn: number;
}

/**
 * Lists the files that a killed transaction set aside for this path, the newest
 * first. `places` are those that are not beside it. Deletes a new file that did
 * not get to the path.
 */
export function findAside(
  path: string,
  id: string,
  places: readonly FoundAside[],
): FoundAside[] {
  const file = linkTarget(path);
  const folder = dirname(file);
  const newestFirst = (a: FoundAside, b: FoundAside) =>
    a.turn < b.turn ? 1 : -1;
  const found = places.filter((place) => existsSync(place.file));
  if (!isFolder(folder)) return found.sort(newestFirst);
  rmSync(temporaryName(file, id, "new"), { force: true });
  const start = `.${basename(file)}.${id}-old`;
  // The one without a number is of a change that was undone.
  const turnOf = (name: string) =>
    Number.parseInt(name.slice(start.length), 10) || Infinity;
  return [
    ...readdirSync(folder)
      .filter((name) => name.startsWith(start) && name.endsWith(".tmp"))
      .map((name) => ({ file: join(folder, name), turn: turnOf(name) })),
    ...found,
  ].sort(newestFirst);
}

/** No program takes a hidden file with this ending for a source file. */
const temporaryName = (
  file: string,
  id: string,
  kind: "new" | "edit" | `old${number | ""}`,
): string => join(dirname(file), `.${basename(file)}.${id}-${kind}.tmp`);

const copyName = (file: string): string =>
  temporaryName(file, randomBytes(6).toString("hex"), "edit");

/** Puts a file at a second path. Fails when something is there. */
function place(from: string, to: string): void {
  if (lstatSync(from).isSymbolicLink()) {
    symlinkSync(readlinkSync(from), to);
    return;
  }
  try {
    linkSync(from, to);
  } catch (error) {
    if (isTaken(error)) throw error;
    // Some disks have no links. A real problem stops the copy too.
    copyFileSync(from, to, constants.COPYFILE_EXCL);
  }
}

const isTaken = (error: unknown): boolean => hasCode(error, "EEXIST");

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

/** A rename would replace a link. The file behind the link has to change. */
function linkTarget(path: string): string {
  let file = path;
  // A system allows about 40 links in a row.
  for (let count = 0; count < 40; count += 1) {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) break;
    file = resolve(dirname(file), readlinkSync(file));
  }
  return file;
}

/** Windows refuses a rename while another program reads one of the files. */
function renameBusy(from: string, to: string): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const isBusy =
        process.platform === "win32" &&
        error instanceof Error &&
        "code" in error &&
        ["EPERM", "EACCES", "EBUSY"].includes(String(error.code));
      if (!isBusy || attempt === BUSY_TRIES) throw error;
      Atomics.wait(SYNC_WAIT, 0, 0, BUSY_WAIT_MS);
    }
  }
}

const SYNC_WAIT = new Int32Array(new SharedArrayBuffer(4));

/** Returns after the content is on the disk. */
export function writeDurably(
  path: string,
  content: string | Buffer,
  { flag = "w", mode = 0o666 }: { flag?: "w" | "wx"; mode?: number } = {},
): void {
  const file = openSync(path, flag, mode);
  try {
    writeFileSync(file, content);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

/**
 * Puts a file back. Null deletes what is at the path. `accepts` works as in
 * `replaceFile`. Without it, a folder at the path goes away too.
 */
export function restoreFile(
  path: string,
  saved: SavedFile | null,
  options: ChangeOptions,
): void {
  const { accepts } = options;
  if (existsSync(path) && !isFile(path)) {
    if (accepts) throw new FileConflict(path);
    removeTree(path);
  }
  if (saved === null) {
    setAside(path, options).drop();
    return;
  }
  if (isFile(path)) {
    if (accepts?.(readFileSync(path)) === false) throw new FileConflict(path);
    // A failed install can leave a file that nobody can read.
    copyMode(path, saved.mode);
    if (readFileSync(path).equals(saved.bytes)) return;
  }
  replaceFile(path, saved, options).drop();
}

/** Sets the mode after a write, because the umask limits the mode of a new file. */
export function copyMode(path: string, mode: number): void {
  if (statSync(path).mode !== mode) chmodSync(path, mode & PERMISSIONS);
}

/** Deletes a file or folder, including folders that their owner cannot open. */
export function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    const unlock = (folder: string) => {
      chmodSync(folder, OWNER_ACCESS);
      for (const name of readdirSync(folder)) {
        if (isFolder(join(folder, name))) unlock(join(folder, name));
      }
    };
    if (isFolder(path)) unlock(path);
    rmSync(path, { recursive: true, force: true });
  }
}

/**
 * Lists parents before children. It does not enter linked folders. `onFolder`
 * runs before each folder is read.
 */
export function listTree(
  root: string,
  onFolder?: (folder: string) => void,
): { files: string[]; folders: string[] } {
  const files: string[] = [];
  const folders: string[] = [];
  const visit = (folder: string) => {
    folders.push(folder);
    onFolder?.(folder);
    for (const name of readdirSync(folder)) {
      if (SKIPPED_FOLDERS.has(name)) continue;
      const path = join(folder, name);
      if (lstatSync(path).isDirectory()) visit(path);
      else if (isFile(path)) files.push(path);
    }
  };
  if (existsSync(root)) visit(root);
  return { files, folders };
}

export function removeIfEmpty(folder: string): void {
  if (existsSync(folder) && readdirSync(folder).length === 0) {
    rmdirSync(folder);
  }
}
