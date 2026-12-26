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
  return existsSync(path) ? readFileSync(path) : null;
}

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
}

/**
 * Writes a file through a temporary one beside it, so that a kill leaves the old
 * content or the new one. Any other content is the edit of a person. The old
 * file first gets another name, and the new one never replaces anything, so an
 * edit at any moment stays. A missing mode keeps the one of the present file.
 * Throws `FileConflict` when `accepts` refuses what is there, and when someone
 * edits the file meanwhile. Without a `copy` in the error, the path keeps the
 * edit. With one, the path can have the new content.
 */
export function replaceFile(
  path: string,
  { bytes, mode }: { bytes: Buffer; mode?: number },
  options: ChangeOptions,
): void {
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
    old.drop();
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** A file under another name, until its deletion is final. */
export interface SetAside {
  /** Throws `FileConflict` when someone wrote into the file in the meantime. */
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
  { id, accepts }: ChangeOptions,
): SetAside {
  if (!existsSync(path)) {
    if (accepts?.(null) === false) throw new FileConflict(path);
    return { drop: () => {}, putBack: () => null };
  }
  const aside = temporaryName(path, id, "old");
  renameBusy(path, aside);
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
  return {
    drop: () => {
      if (known !== null && !known.equals(readFileSync(aside)))
        throw new FileConflict(
          path,
          giveBack(aside, path, () => false),
        );
      rmSync(aside, { force: true });
    },
    putBack: () => giveBack(aside, path, isKnown),
  };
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
  try {
    place(aside, path);
  } catch (error) {
    if (!isTaken(error)) throw error;
    const bytes = readFileSync(aside);
    const isSaved =
      isKnown(bytes) || (isFile(path) && readFileSync(path).equals(bytes));
    if (!isSaved) {
      const copy = temporaryName(path, randomBytes(6).toString("hex"), "edit");
      renameBusy(aside, copy);
      return copy;
    }
  }
  rmSync(aside, { force: true });
  return null;
}

/**
 * Cleans up after a kill in the middle of a change of this file. `isKnown` tells
 * the content of Design-Kit from an edit. Returns the file with an edit that
 * could not go back to the path.
 */
export function finishChange(
  path: string,
  id: string,
  isKnown: (bytes: Buffer) => boolean,
): string | null {
  const file = linkTarget(path);
  rmSync(temporaryName(file, id, "new"), { force: true });
  const aside = temporaryName(file, id, "old");
  return existsSync(aside) ? giveBack(aside, file, isKnown) : null;
}

/** No program takes a hidden file with this ending for a source file. */
const temporaryName = (
  file: string,
  id: string,
  kind: "new" | "old" | "edit",
): string => join(dirname(file), `.${basename(file)}.${id}-${kind}.tmp`);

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

function isTaken(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST";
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
  replaceFile(path, saved, options);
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
