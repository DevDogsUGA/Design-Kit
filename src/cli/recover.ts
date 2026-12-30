/** What the commands say about files that a killed command left behind. */
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Diagnostic } from "../core/cli-types";
import { CONFIG_FILE_NAME } from "../core/config";
import {
  findOpenRecoveries,
  hasAbandonedChanges,
  type KeptFile,
  prepareStateFolder,
  type Recovery,
  recoverFiles,
  removeStateFolder,
  startOf,
  STATE_FOLDER,
} from "../core/recovery";
import { toPosixPath } from "../core/stories";
import { hasCode, isBusy, type Lock, readLock, takeLock } from "../review/lock";
import { TEST_LOCK_FOLDER, waitForStoryTests } from "../review/test-lock";

const LOCK_FOLDER = "files-lock";
/** A recovery takes less. A promotion takes longer, and nobody waits for it. */
const LOCK_WAIT_MS = 2000;
const LOCK_POLL_MS = 25;

/**
 * Restores the files of a `promote`, `add`, or Approve that was killed, and says
 * what it did. Every process can call it at any time, because it leaves the
 * files of a command that runs. Without a killed command it only reads one
 * folder. An error means that some files may be half changed, so the caller must
 * stop.
 */
export async function recoverProject(appDir: string): Promise<Diagnostic[]> {
  return hasAbandonedChanges(appDir)
    ? withFilesLock(appDir, "review", async (recovery) => recovery)
    : [];
}

/**
 * Says which command of another process changes the files of the app now. Null
 * when none does. It takes no lock, and nobody waits for it.
 */
export async function describeRunning(appDir: string): Promise<string | null> {
  const found = await readLock(join(appDir, STATE_FOLDER, LOCK_FOLDER));
  if (found === null || isReused(found)) return null;
  const command = found.note.split("\n")[1];
  return `${command ? `"design-kit ${command}"` : "Another Design-Kit command"} is changing the files of this app.`;
}

/** False for a folder that is no app. A lock would leave files in it. */
export function canLock(appDir: string): boolean {
  // A kill can come at the moment when design-kit.json has another name.
  return (
    existsSync(join(appDir, CONFIG_FILE_NAME)) || hasAbandonedChanges(appDir)
  );
}

/**
 * Runs `change` while no other process changes the files of the app through
 * Design-Kit. It first restores the files of a killed command. `change` gets
 * what `recoverProject` returns, and it must stop when that has an error. A lock
 * that another process keeps is such an error. `isHeld` is for the transaction.
 * The other processes see the name of the command.
 */
export async function withFilesLock<T>(
  appDir: string,
  command: string,
  change: (recovery: Diagnostic[], isHeld: () => boolean) => Promise<T>,
): Promise<T> {
  const lock = await lockFiles(appDir, command);
  if (lock === null) {
    const busy: Diagnostic[] = [
      {
        id: "files.busy",
        severity: "error",
        message:
          "Another Design-Kit command, or an approval in the studio, changes the files of this app.",
        fix: `Wait for it, and then try again. If none runs, delete the folder ${STATE_FOLDER}/${LOCK_FOLDER}.`,
      },
    ];
    return change(busy, () => false);
  }
  try {
    if (!(await waitForStoryTests(appDir)))
      return await change(
        [
          {
            id: "files.busy",
            severity: "error",
            message: "A story test of the studio does not stop.",
            fix: `Stop the studio, and then try again. If none runs, delete the folder ${STATE_FOLDER}/${TEST_LOCK_FOLDER}.`,
          },
        ],
        () => false,
      );
    return await change(restoreFiles(appDir), lock.isHeld);
  } finally {
    await lock.release();
  }
}

/** Null when another process keeps the lock. */
async function lockFiles(
  appDir: string,
  command: string,
): Promise<Pick<Lock, "isHeld" | "release"> | null> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const state = prepareStateFolder(appDir);
      const path = join(state, LOCK_FOLDER);
      await removeReusedLock(path);
      const lock = await takeLock(
        path,
        `${startOf(process.pid) ?? ""}\n${command}`,
      );
      if (lock) {
        return {
          isHeld: lock.isHeld,
          release: async () => {
            await lock.release();
            try {
              if (existsSync(state)) removeStateFolder(state);
            } catch {
              // Someone else changes the folder. The work is done, so an empty
              // folder that stays is no failure.
            }
          },
        };
      }
    } catch (error) {
      // Another command has just removed the empty state folder. On a slow disk,
      // Windows can also need a while to delete the file of a lock.
      const canPass =
        hasCode(error, "ENOENT") || (isBusy(error) && Date.now() <= deadline);
      if (!canPass) throw error;
    }
    if (Date.now() > deadline) return null;
    await sleep(LOCK_POLL_MS);
  }
}

type Owner = NonNullable<Awaited<ReturnType<typeof readLock>>>;

/** The system can give the id of a dead owner to another program. */
function isReused({ owner, note }: Owner): boolean {
  const known = note.split("\n")[0];
  const start = known ? startOf(Number.parseInt(owner, 10)) : null;
  return start !== null && start !== known;
}

async function removeReusedLock(path: string): Promise<void> {
  const found = await readLock(path);
  if (found && isReused(found))
    await rm(join(path, found.owner), { force: true });
}

function restoreFiles(appDir: string): Diagnostic[] {
  const show = displayIn(appDir);
  return recoverFiles(appDir).flatMap((recovery): Diagnostic[] => {
    const { restored, kept, problems } = recovery;
    const name = nameOf(recovery);
    return [
      ...(restored.length > 0
        ? [
            {
              id: "recovery.restored",
              severity: "warning" as const,
              message: `${name} stopped before it was done, so these files are back to their state from before it: ${restored.map(show).join(", ")}.`,
            },
          ]
        : []),
      ...kept.map((file) => ({
        ...describeKept(file, show),
        id: "recovery.file-kept",
      })),
      ...problems.map((problem) => ({
        id: "recovery.failed",
        severity: "error" as const,
        message: `${name} stopped before it was done, and not every file could be restored. ${problem}`,
        fix: `Solve the problem and run the command again. The original files are in ${show(recovery.folder)}.`,
      })),
    ];
  });
}

/** Says what `recoverProject` would restore. Changes nothing. */
export function describeOpenRecoveries(
  appDir: string,
  fix: string,
): Diagnostic[] {
  const show = displayIn(appDir);
  return findOpenRecoveries(appDir).map((recovery) => ({
    id: "recovery.open",
    severity: "warning",
    message:
      recovery.files.length > 0
        ? `${nameOf(recovery)} stopped before it was done, so these files may be half changed: ${recovery.files.map(show).join(", ")}.`
        : `${nameOf(recovery)} stopped before it was done, and its list of files cannot be read. The original files are in ${show(recovery.folder)}.`,
    fix,
  }));
}

/** For a rollback that left a file alone, because someone else changed it. */
export function describeKeptFiles(
  appDir: string,
  command: string,
  files: readonly KeptFile[],
): Diagnostic[] {
  const show = displayIn(appDir);
  return files.map((file) => ({
    ...describeKept(file, show),
    id: `${command}.file-kept`,
  }));
}

function describeKept(
  { path, original, copy }: KeptFile,
  show: (path: string) => string,
): Omit<Diagnostic, "id"> {
  if (copy !== undefined) {
    return {
      severity: "warning",
      message: `${show(path)} changed at the moment when Design-Kit replaced it. The file with that change is ${show(copy)}.`,
      file: show(path),
      fix: `Compare the two files, and then delete ${show(copy)}.`,
    };
  }
  return {
    severity: "warning",
    message: `${show(path)} ${
      existsSync(path)
        ? "has a change that Design-Kit did not make, so it stays as it is"
        : "was deleted, and Design-Kit did not do that, so it stays deleted"
    }. ${
      original === null
        ? "There was no such file before the command."
        : `The version from before the command is in ${show(original)}.`
    }`,
    file: show(path),
  };
}

function nameOf({
  command,
  startedAt,
}: Pick<Recovery, "command" | "startedAt">): string {
  return command === ""
    ? "A command"
    : `The "design-kit ${command}" from ${startedAt}`;
}

function displayIn(appDir: string): (path: string) => string {
  return (path) => toPosixPath(relative(resolve(appDir), path));
}
