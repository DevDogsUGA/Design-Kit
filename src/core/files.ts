/** Reads and restores single files. Transactions and crash recovery share it. */
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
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

/** Someone else changed a file that a transaction was about to change. */
export class FileConflict extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`${path} changed while Design-Kit worked on it.`);
    this.path = path;
  }
}

/** Decides from the present content whether a change may go on. */
export type Accepts = (current: Buffer | null) => boolean;

/**
 * Writes a file through a temporary one beside it, so that a kill leaves the old
 * content or the new one. Any other content is the edit of a person. A missing
 * mode keeps the one of the present file. Throws `FileConflict`, and changes
 * nothing, when `accepts` refuses what is there.
 */
export function replaceFile(
  path: string,
  { bytes, mode }: { bytes: Buffer; mode?: number },
  accepts?: Accepts,
): void {
  const file = linkTarget(path);
  const temporary = temporaryOf(file);
  mkdirSync(dirname(file), { recursive: true });
  try {
    rmSync(temporary, { force: true });
    writeDurably(temporary, bytes);
    const kept = mode ?? statSync(file, { throwIfNoEntry: false })?.mode;
    if (kept !== undefined) copyMode(temporary, kept);
    if (accepts?.(readCurrent(file)) === false) throw new FileConflict(path);
    renameBusy(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** A file under another name, until its deletion is final. */
export interface SetAside {
  drop: () => void;
  putBack: () => void;
}

/**
 * Takes a file away before it checks the content, so that no edit can come
 * between the check and the deletion. Throws `FileConflict`, and puts the file
 * back, when `accepts` refuses the content.
 */
export function setAside(path: string, accepts?: Accepts): SetAside {
  const aside = asideOf(path);
  if (!existsSync(path)) {
    if (accepts?.(null) === false) throw new FileConflict(path);
    return { drop: () => {}, putBack: () => {} };
  }
  renameBusy(path, aside);
  const held: SetAside = {
    drop: () => rmSync(aside, { force: true }),
    putBack: () => putBack(aside, path),
  };
  try {
    if (accepts?.(readFileSync(aside)) === false) throw new FileConflict(path);
  } catch (error) {
    held.putBack();
    throw error;
  }
  return held;
}

/** A file that someone saved at the old path in the meantime is newer. */
function putBack(aside: string, path: string): void {
  if (existsSync(path)) rmSync(aside, { force: true });
  else renameBusy(aside, path);
}

/** Cleans up after a kill in the middle of a change of this file. */
export function finishChange(path: string): void {
  const file = linkTarget(path);
  rmSync(temporaryOf(file), { force: true });
  if (existsSync(asideOf(file))) putBack(asideOf(file), file);
}

/** No program takes a hidden file with this ending for a source file. */
const temporaryOf = (file: string) =>
  join(dirname(file), `.${basename(file)}.design-kit-new.tmp`);
const asideOf = (file: string) =>
  join(dirname(file), `.${basename(file)}.design-kit-old.tmp`);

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
  mode = 0o666,
): void {
  const file = openSync(path, "w", mode);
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
  accepts?: Accepts,
): void {
  if (existsSync(path) && !isFile(path)) {
    if (accepts) throw new FileConflict(path);
    removeTree(path);
  }
  if (saved === null) {
    setAside(path, accepts).drop();
    return;
  }
  if (isFile(path)) {
    if (accepts?.(readFileSync(path)) === false) throw new FileConflict(path);
    // A failed install can leave a file that nobody can read.
    copyMode(path, saved.mode);
    if (readFileSync(path).equals(saved.bytes)) return;
  }
  replaceFile(path, saved, accepts);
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
