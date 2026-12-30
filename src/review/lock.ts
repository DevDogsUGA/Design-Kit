/**
 * Locks between the studios of one app. A lock is a folder with one file, whose
 * name is the id of a process and a random part. The owner prepares the folder
 * under another name and renames it, so a lock never exists without its owner.
 * Every studio that finds a dead owner deletes that owner's file by its name.
 * It can never delete the file of a new owner, so two studios can do it at once.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const RETRY_MS = 15;
const BUSY_TRIES = 20;
const OWNER_FILE = /^(\d+)-[0-9a-f]+$/;

export interface Lock {
  owner: string;
  /** Ask directly before a change that the lock protects. */
  isHeld: () => boolean;
  release: () => Promise<void>;
}

/** The owner files of this process. */
const mine = new Set<string>();

/** Null while another owner holds the lock. `note` is for the other studios. */
export async function takeLock(path: string, note = ""): Promise<Lock | null> {
  const found = await findOwner(path);
  if (found !== null && isAlive(found)) return null;
  await removeOwner(path, found);

  const owner = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const prepared = `${path}-${owner}`;
  await mkdir(prepared, { mode: 0o700 });
  mine.add(owner);
  try {
    await writeFile(join(prepared, owner), note, { mode: 0o600 });
    // This fails when the folder has an owner.
    await rename(prepared, path);
  } catch (error) {
    mine.delete(owner);
    await rm(prepared, { recursive: true, force: true });
    if (hasCode(error, "ENOTEMPTY", "EEXIST") || isBusy(error)) return null;
    throw error;
  }
  return {
    owner,
    isHeld: () => existsSync(join(path, owner)),
    release: async () => {
      await removeOwner(path, owner);
      mine.delete(owner);
    },
  };
}

/** The live owner of a lock, with its note. */
export async function readLock(
  path: string,
): Promise<{ owner: string; note: string } | null> {
  const owner = await findOwner(path);
  if (owner === null || !isAlive(owner)) return null;
  const note = await readText(join(path, owner));
  return note === null ? null : { owner, note };
}

async function findOwner(path: string): Promise<string | null> {
  try {
    // The owner may be deleting it at this moment.
    const names = await retryBusy(() => readdir(path));
    return names.find((name) => OWNER_FILE.test(name)) ?? null;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

/**
 * The system gives the id of a dead process to a new one after some time. Then
 * a dead lock looks alive, and nobody takes it. That stops the review until
 * someone deletes the folder, which the message names, but it loses nothing. An
 * id of this process with an unknown random part is from an earlier process.
 */
function isAlive(owner: string): boolean {
  const pid = Number(OWNER_FILE.exec(owner)?.[1]);
  return pid === process.pid ? mine.has(owner) : isRunning(pid);
}

export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Any other error means that the process exists and belongs to someone else.
    return !hasCode(error, "ESRCH");
  }
}

async function removeOwner(path: string, owner: string | null): Promise<void> {
  if (owner !== null)
    await retryBusy(() => rm(join(path, owner), { force: true }));
  try {
    // It only works on an empty folder, so it cannot remove a new owner.
    await rmdir(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT", "ENOTEMPTY", "EEXIST") && !isBusy(error))
      throw error;
  }
}

// ---- Errors of the file system

export function hasCode(error: unknown, ...codes: string[]): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    codes.includes(error.code)
  );
}

/** Windows answers this for a file that a program holds or is deleting. */
export function isBusy(error: unknown): boolean {
  return (
    process.platform === "win32" && hasCode(error, "EPERM", "EACCES", "EBUSY")
  );
}

export async function retryBusy<T>(job: () => T | Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await job();
    } catch (error) {
      if (attempt === BUSY_TRIES || !isBusy(error)) throw error;
      await sleep(RETRY_MS);
    }
  }
}

export async function readText(path: string): Promise<string | null> {
  try {
    return await retryBusy(() => readFile(path, "utf8"));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}
