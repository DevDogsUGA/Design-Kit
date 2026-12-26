/**
 * The saved review in `.design-kit/review.json`. Several studios can use one app
 * at a time, so each change reads the file again while it holds a lock.
 */
import { randomBytes } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type {
  EndedApproval,
  Progress,
  SavedApprovals,
  SavedChecks,
  SavedReview,
  SavedWaivers,
  Stamp,
  Waiver,
} from "./rules";
import { EMPTY_REVIEW } from "./rules";
import {
  isRecord,
  isVariationKey,
  readChoice,
  readId,
  readIssue,
  readList,
  readRecord,
  readVariationKey,
} from "./values";

export const STATE_FOLDER = ".design-kit";
const STATE_FILE = "review.json";
const LOCK_FILE = "review.lock";
const APPROVAL_LOCK_FILE = "approval.lock";
const DAMAGED_FILE = /^review-damaged-.+\.json$/;

/** A change takes a few milliseconds. An older lock belongs to a dead studio. */
const LOCK_AGE_MS = 10_000;
const LOCK_WAIT_MS = 15_000;
const RETRY_MS = 15;
const RENAME_TRIES = 20;

export interface StoredReview {
  saved: SavedReview;
  problems: string[];
}

export interface ReviewStore {
  read: () => Promise<StoredReview>;
  /**
   * Runs one change at a time, also across studios. `change` gets the newest
   * review. The file stays as it is when `change` returns the same object.
   */
  update: (
    change: (saved: SavedReview) => SavedReview,
  ) => Promise<StoredReview>;
  /** Null while another studio runs an approval. */
  lockApproval: () => Promise<(() => Promise<void>) | null>;
}

export function createReviewStore(appDir: string): ReviewStore {
  const folder = join(appDir, STATE_FOLDER);
  const path = join(folder, STATE_FILE);
  let lastText: string | null = null;
  let last: SavedReview = EMPTY_REVIEW;

  /** Null for a damaged file. */
  async function readSaved(): Promise<SavedReview | null> {
    const text = await readText(path);
    if (text === null) return EMPTY_REVIEW;
    if (text === lastText) return last;
    const saved = parseSaved(text);
    if (saved) [lastText, last] = [text, saved];
    return saved;
  }

  async function prepareFolder(): Promise<void> {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    try {
      // Git ignores the folder, and this file too.
      const file = await open(join(folder, ".gitignore"), "wx");
      await file.writeFile("*\n");
      await file.close();
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
    }
  }

  async function withLock<T>(action: () => Promise<T>): Promise<T> {
    await prepareFolder();
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      const release = await takeLock(join(folder, LOCK_FILE), LOCK_AGE_MS);
      if (release) {
        try {
          return await action();
        } finally {
          await release();
        }
      }
      if (Date.now() > deadline)
        throw new Error(
          `Another studio holds ${STATE_FOLDER}/${LOCK_FILE}. Stop it, or delete the file.`,
        );
      await sleep(RETRY_MS);
    }
  }

  /** Call it only with the lock. Another studio may have moved the file. */
  async function readOrMoveDamaged(): Promise<SavedReview> {
    const saved = await readSaved();
    if (saved) return saved;
    const name = `review-damaged-${new Date().toISOString().replaceAll(":", "-")}.json`;
    await replaceFile(path, join(folder, name));
    return EMPTY_REVIEW;
  }

  async function listProblems(): Promise<string[]> {
    const names = await readdir(folder).catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    });
    return names
      .filter((name) => DAMAGED_FILE.test(name))
      .sort()
      .map(
        (name) =>
          `The saved review was damaged, so a new one started. The old file is ${STATE_FOLDER}/${name}. Repair it and rename it to ${STATE_FILE}, or delete it.`,
      );
  }

  return {
    read: async () => {
      const saved = (await readSaved()) ?? (await withLock(readOrMoveDamaged));
      return { saved, problems: await listProblems() };
    },
    update: async (change) => {
      const saved = await withLock(async () => {
        const before = await readOrMoveDamaged();
        const next = change(before);
        if (next === before) return before;
        const text = `${JSON.stringify({ schemaVersion: 1, ...next }, null, 2)}\n`;
        await writeAtomic(path, text);
        [lastText, last] = [text, next];
        return next;
      });
      return { saved, problems: await listProblems() };
    },
    lockApproval: async () => {
      await prepareFolder();
      // An approval can take minutes, so only its process says if it still runs.
      return takeLock(join(folder, APPROVAL_LOCK_FILE), Infinity);
    },
  };
}

// ---- Files

function hasCode(error: unknown, ...codes: string[]): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    codes.includes(error.code)
  );
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

/** A crash leaves the old file or the new one, never a part of one. */
async function writeAtomic(path: string, text: string): Promise<void> {
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await replaceFile(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Windows answers this for a file that a program holds or is deleting. */
function isBusy(error: unknown): boolean {
  return (
    process.platform === "win32" && hasCode(error, "EPERM", "EACCES", "EBUSY")
  );
}

async function replaceFile(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      if (attempt === RENAME_TRIES || !isBusy(error)) throw error;
      await sleep(RETRY_MS);
    }
  }
}

/**
 * Creates a lock file with the id of this process. Returns null while another
 * process holds it. A lock of a dead process, or an older one, is removed.
 */
async function takeLock(
  path: string,
  maxAgeMs: number,
): Promise<(() => Promise<void>) | null> {
  const mark = `${process.pid} ${randomBytes(6).toString("hex")}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const file = await open(path, "wx", 0o600);
      try {
        await file.writeFile(mark);
      } finally {
        await file.close();
      }
      return async () => {
        if ((await readText(path)) === mark) await rm(path, { force: true });
      };
    } catch (error) {
      if (isBusy(error)) return null;
      if (!hasCode(error, "EEXIST")) throw error;
    }
    try {
      const held = await readText(path);
      if (held === null) continue;
      if (!(await isAbandoned(path, held, maxAgeMs))) return null;
      // Another studio can have removed it and taken the lock since then.
      if ((await readText(path)) === held) await rm(path, { force: true });
    } catch (error) {
      if (isBusy(error)) return null;
      throw error;
    }
  }
  return null;
}

async function isAbandoned(
  path: string,
  held: string,
  maxAgeMs: number,
): Promise<boolean> {
  const age = await stat(path).then(
    ({ mtimeMs }) => Date.now() - mtimeMs,
    () => 0,
  );
  const pid = Number(held.split(" ")[0]);
  // A new lock is empty until its process writes the id.
  if (!Number.isInteger(pid) || pid <= 0) return age > LOCK_AGE_MS;
  if (age > maxAgeMs) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return hasCode(error, "ESRCH");
  }
}

// ---- The format

/** Null for text that this version of Design-Kit did not write. */
export function parseSaved(text: string): SavedReview | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.schemaVersion !== 1) return null;
  const decisions = readRecord(value.decisions, readProgress);
  const approved = readRecord(value.approved, readApproved);
  const checks = readRecord(value.checks, readChecks);
  const waived = readRecord(value.waived, readWaived);
  const ended = readRecord(value.ended, readEnded);
  return decisions && approved && checks && waived && ended
    ? { decisions, approved, checks, waived, ended }
    : null;
}

function readProgress(value: unknown): Progress | null {
  if (!isRecord(value)) return null;
  const { isSent, isDone, at } = value;
  const choice = value.choice === null ? null : readChoice(value.choice);
  const addressed =
    value.addressed === null ? null : readAddressed(value.addressed);
  if (
    (choice === null && value.choice !== null) ||
    (addressed === null && value.addressed !== null) ||
    typeof isSent !== "boolean" ||
    typeof isDone !== "boolean" ||
    typeof at !== "number"
  )
    return null;
  return { choice, isSent, addressed, isDone, at };
}

function readAddressed(value: unknown): Progress["addressed"] {
  if (!isRecord(value)) return null;
  const { by, text, at } = value;
  return typeof by === "string" &&
    typeof text === "string" &&
    typeof at === "number"
    ? { by, text, at }
    : null;
}

function readStamp(value: Record<string, unknown>): Stamp | null {
  if (typeof value.source !== "string" || !isRecord(value.widths)) return null;
  const { desktop, tablet, phone } = value.widths;
  return typeof desktop === "number" &&
    typeof tablet === "number" &&
    typeof phone === "number"
    ? { source: value.source, widths: { desktop, tablet, phone } }
    : null;
}

function readApproved(value: unknown): SavedApprovals | null {
  if (!isRecord(value) || typeof value.at !== "number") return null;
  const stamp = readStamp(value);
  const variations = readList(value.variations, readVariationKey);
  return stamp && variations ? { ...stamp, variations, at: value.at } : null;
}

function readChecks(value: unknown): SavedChecks | null {
  if (!isRecord(value)) return null;
  const stamp = readStamp(value);
  const results = readRecord(value.results, (issues, key) =>
    isVariationKey(key) ? readList(issues, readIssue) : null,
  );
  return stamp && results ? { ...stamp, results } : null;
}

function readWaived(value: unknown): SavedWaivers | null {
  if (!isRecord(value) || typeof value.at !== "number") return null;
  const rules = readList(value.rules, readWaiver);
  return rules && { rules, at: value.at };
}

function readWaiver(value: unknown): Waiver | null {
  if (!isRecord(value)) return null;
  const [story, rule] = [readId(value.story), readId(value.rule)];
  return story !== null && rule !== null ? { story, rule } : null;
}

function readEnded(value: unknown): EndedApproval | null {
  if (!isRecord(value)) return null;
  const { approvedAt, reason } = value;
  return typeof approvedAt === "string" && typeof reason === "string"
    ? { approvedAt, reason }
    : null;
}
