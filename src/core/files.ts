/** Reads and restores single files. Transactions and crash recovery share it. */
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export interface SavedFile {
  bytes: Buffer;
  mode: number;
}

/** Read, write, and enter permission for the owner of a folder. */
export const OWNER_ACCESS = 0o700;
const OWNER_READ_WRITE = 0o600;
const PERMISSIONS = 0o7777;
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
 * `written` holds the hash of everything that the transaction wrote to the path.
 * Null stands for a deletion there, and for a missing file in `original`.
 */
export function contentOf(
  path: string,
  original: Buffer | null,
  written: ReadonlySet<string | null>,
): Content {
  if (!isFile(path)) {
    if (existsSync(path)) return "foreign";
    if (original === null) return "original";
    return written.has(null) ? "written" : "foreign";
  }
  const current = readFileSync(path);
  if (original?.equals(current)) return "original";
  // A write that stops half way can leave an empty file, and it holds no edit.
  const isEmpty = current.length === 0 && written.size > 0;
  return isEmpty || written.has(sha256(current)) ? "written" : "foreign";
}

/** Puts a file back. Null deletes what is at the path. */
export function restoreFile(path: string, saved: SavedFile | null): void {
  if (saved === null) {
    removeTree(path);
    return;
  }
  if (isFile(path)) {
    const sameMode = statSync(path).mode === saved.mode;
    if (!sameMode) chmodSync(path, saved.mode | OWNER_READ_WRITE);
    if (!readFileSync(path).equals(saved.bytes)) {
      writeFileSync(path, saved.bytes);
    }
    if (!sameMode) chmodSync(path, saved.mode);
    return;
  }
  if (existsSync(path)) removeTree(path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, saved.bytes);
  copyMode(path, saved.mode);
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
