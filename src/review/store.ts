/**
 * The saved review in `.design-kit/review.json`. Several studios can use one app
 * at a time, so each change reads the file again while it holds a lock.
 */
import { randomBytes } from "node:crypto";
import { renameSync } from "node:fs";
import { mkdir, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  hasCode,
  type Lock,
  readLock,
  readText,
  RETRY_MS,
  retryBusy,
  takeLock,
} from "./lock";
import { REVIEW_EVENTS, type ReviewEvent } from "./comments";
import type {
  EndedApproval,
  Progress,
  SavedApprovals,
  SavedChecks,
  SavedReview,
  SavedWaivers,
  SeenReview,
  Stamp,
  Waiver,
} from "./rules";
import type { SavedMove } from "./moves";
import { EMPTY_REVIEW } from "./rules";
import { readPlayAnswer } from "./play-answers";
import type { SavedComment } from "./threads";
import {
  isRecord,
  isVariationKey,
  readAuthor,
  readChoice,
  readDevices,
  readElement,
  readId,
  readIssue,
  readList,
  readPlace,
  readQuestion,
  readRecord,
  readSeverity,
  readVariationKey,
} from "./values";

export const STATE_FOLDER = ".design-kit";
const STATE_FILE = "review.json";
const LOCK_FOLDER = "review-lock";
const APPROVAL_LOCK_FOLDER = "approval-lock";
const DAMAGED_FILE = /^review-damaged-.+\.json$/;

/** A change takes a few milliseconds. */
const LOCK_WAIT_MS = 15_000;

export interface StoredReview {
  saved: SavedReview;
  problems: string[];
  /** The item that another studio is approving. */
  approvingElsewhere: string | null;
}

export type ApprovalLock = Pick<Lock, "isHeld" | "release">;

export interface ReviewStore {
  read: () => Promise<StoredReview>;
  /**
   * Runs one change at a time, also across studios. `change` gets the newest
   * review, and the item that another studio is approving at that moment. The
   * file stays as it is when `change` returns the same object.
   */
  update: (
    change: (
      saved: SavedReview,
      approvingElsewhere: string | null,
    ) => SavedReview,
  ) => Promise<StoredReview>;
  /**
   * For everything that changes approval files. Null while another studio holds
   * it. The other studios see `item`, unless it is null. An `update` that ran
   * before is part of the next `update`, so a caller that reads the review with
   * `update` after it has this lock misses no accepted change.
   */
  lockApproval: (item: string | null) => Promise<ApprovalLock | null>;
}

export function createReviewStore(appDir: string): ReviewStore {
  const folder = join(appDir, STATE_FOLDER);
  const path = join(folder, STATE_FILE);
  let lastText: string | null = null;
  let last: SavedReview = EMPTY_REVIEW;
  let approvalLock: Lock | null = null;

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

  async function withLock<T>(action: (lock: Lock) => Promise<T>): Promise<T> {
    await prepareFolder();
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      const lock = await takeLock(join(folder, LOCK_FOLDER));
      if (lock) {
        try {
          return await action(lock);
        } finally {
          await lock.release();
        }
      }
      if (Date.now() > deadline)
        throw new Error(
          `Another studio holds ${STATE_FOLDER}/${LOCK_FOLDER}. Stop it. If no other studio runs, delete that folder.`,
        );
      await sleep(RETRY_MS);
    }
  }

  /** Another studio may have moved the file before this one got the lock. */
  async function readOrMoveDamaged(lock: Lock): Promise<SavedReview> {
    const saved = await readSaved();
    if (saved) return saved;
    const name = `review-damaged-${new Date().toISOString().replaceAll(":", "-")}.json`;
    await replaceFile(path, join(folder, name), lock);
    return EMPTY_REVIEW;
  }

  async function findApprovalElsewhere(): Promise<string | null> {
    const found = await readLock(join(folder, APPROVAL_LOCK_FOLDER));
    return found && found.owner !== approvalLock?.owner && found.note
      ? found.note
      : null;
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

  const describe = async (saved: SavedReview): Promise<StoredReview> => ({
    saved,
    problems: await listProblems(),
    approvingElsewhere: await findApprovalElsewhere(),
  });

  return {
    read: async () =>
      describe((await readSaved()) ?? (await withLock(readOrMoveDamaged))),
    update: async (change) =>
      describe(
        await withLock(async (lock) => {
          const before = await readOrMoveDamaged(lock);
          const next = change(before, await findApprovalElsewhere());
          if (next === before) return before;
          const text = `${JSON.stringify({ schemaVersion: 1, ...next }, null, 2)}\n`;
          await writeAtomic(path, text, lock);
          [lastText, last] = [text, next];
          return next;
        }),
      ),
    lockApproval: async (item) => {
      await prepareFolder();
      const lock = await takeLock(
        join(folder, APPROVAL_LOCK_FOLDER),
        item ?? "",
      );
      if (!lock) return null;
      approvalLock = lock;
      return {
        isHeld: lock.isHeld,
        release: async () => {
          await lock.release();
          approvalLock = null;
        },
      };
    },
  };
}

// ---- Files

/** A crash leaves the old file or the new one, never a part of one. */
async function writeAtomic(
  path: string,
  text: string,
  lock: Lock,
): Promise<void> {
  const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await replaceFile(temporary, path, lock);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Nobody takes the lock of a live process. Someone can still delete it by hand,
 * and a studio in another container cannot see this process.
 */
async function replaceFile(
  from: string,
  to: string,
  lock: Lock,
): Promise<void> {
  await retryBusy(() => {
    if (!lock.isHeld())
      throw new Error(
        "Another studio took the lock of the review, so nothing was saved. Try again.",
      );
    renameSync(from, to);
  });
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
  const checks = readRecord(dropOldChecks(value.checks), readChecks);
  const waived = readRecord(value.waived, readWaived);
  const ended = readRecord(value.ended, readEnded);
  // An older version saved no comments.
  const comments = readList(value.comments ?? [], readComment);
  if (!(decisions && approved && checks && waived && ended && comments))
    return null;
  const numbers = comments.map(({ number }) => number);
  const { lastNumber, lastEvent } = value;
  // A review is worth more than its log. Without it, agents ask for the work
  // again.
  const events = readList(value.events ?? [], readEvent) ?? [];
  // An older version saved no moves. Without one, a late comment stays.
  const moves = readList(value.moves ?? [], readMove) ?? [];
  return {
    ...{ decisions, approved, checks, waived, ended, moves, comments },
    lastNumber: Math.max(
      typeof lastNumber === "number" ? lastNumber : 0,
      ...numbers,
    ),
    events,
    lastEvent: Math.max(
      typeof lastEvent === "number" ? lastEvent : 0,
      ...events.map(({ id }) => id),
    ),
    seen: readSeen(value.seen),
    // Without them, the marks do not count, and nothing else is lost.
    lists: readRecord(value.lists ?? {}, readFileList) ?? {},
  };
}

function readMove(value: unknown): SavedMove | null {
  if (!isRecord(value)) return null;
  const { movedAt } = value;
  const [item, movedFrom] = [readId(value.item), readId(value.movedFrom)];
  return item !== null &&
    movedFrom !== null &&
    typeof movedAt === "string" &&
    !Number.isNaN(Date.parse(movedAt))
    ? { item, movedFrom, movedAt }
    : null;
}

function readEvent(value: unknown): ReviewEvent | null {
  if (!isRecord(value)) return null;
  const { id, at, item, comment, change } = value;
  const type = REVIEW_EVENTS.find((known) => known === value.type);
  const by = readAuthor(value.by);
  if (!type || !by || typeof id !== "number" || typeof at !== "number")
    return null;
  return {
    ...{ id, type, at, by },
    ...(typeof item === "string" && { item }),
    ...(typeof comment === "string" && { comment }),
    ...(typeof change === "string" && { change }),
  };
}

function readSeen(value: unknown): SeenReview | null {
  if (!isRecord(value)) return null;
  const isTime = (time: unknown): time is number | null =>
    time === null || typeof time === "number";
  const comments = readRecord(value.comments, (entry) => {
    if (!isRecord(entry)) return null;
    const { asked, replies, addressedAt, isResolved } = entry;
    return typeof asked === "string" &&
      typeof replies === "number" &&
      isTime(addressedAt) &&
      typeof isResolved === "boolean"
      ? { asked, replies, addressedAt, isResolved }
      : null;
  });
  const changes = readRecord(value.changes, (entry) => {
    if (!isRecord(entry)) return null;
    const { addressedAt } = entry;
    const state = (["sent", "addressed", "done"] as const).find(
      (known) => known === entry.state,
    );
    return state && isTime(addressedAt) ? { state, addressedAt } : null;
  });
  const items = readRecord(value.items, (entry) => {
    if (!isRecord(entry)) return null;
    const { approvedAt, isOutdated } = entry;
    return (approvedAt === null || typeof approvedAt === "string") &&
      typeof isOutdated === "boolean"
      ? { approvedAt, isOutdated }
      : null;
  });
  return comments && changes && items ? { comments, changes, items } : null;
}

function readComment(value: unknown): SavedComment | null {
  if (!isRecord(value)) return null;
  const { number, text, at, isSent, isResolved, isAboutOldCode } = value;
  const id = readId(value.id);
  const severity = readSeverity(value.severity);
  const by = readAuthor(value.by);
  const replies = readList(value.replies, readReply);
  const item = value.item === null ? null : readId(value.item);
  const place = value.place === null ? null : readPlace(value.place);
  const element = value.element === null ? null : readElement(value.element);
  const earlierMoves = readList(value.earlierMoves ?? [], (key) =>
    typeof key === "string" ? key : null,
  );
  const addressed =
    value.addressed === null ? null : readAddressed(value.addressed);
  if (
    (item === null && value.item !== null) ||
    (place === null && value.place !== null) ||
    (element === null && value.element !== null) ||
    (addressed === null && value.addressed !== null) ||
    !(id && severity && by && replies && earlierMoves) ||
    typeof number !== "number" ||
    typeof text !== "string" ||
    typeof at !== "number" ||
    typeof isSent !== "boolean" ||
    typeof isResolved !== "boolean" ||
    typeof isAboutOldCode !== "boolean"
  )
    return null;
  return {
    ...{ id, number, item, place, element, text, severity, by, at },
    ...{ isSent, replies, addressed, isResolved, isAboutOldCode },
    earlierMoves,
  };
}

function readReply(value: unknown): SavedComment["replies"][number] | null {
  if (!isRecord(value)) return null;
  const { text, at } = value;
  const [id, by] = [readId(value.id), readAuthor(value.by)];
  return id && by && typeof text === "string" && typeof at === "number"
    ? { id, by, text, at }
    : null;
}

function readProgress(value: unknown): Progress | null {
  if (!isRecord(value)) return null;
  const { isSent, isDone, at } = value;
  const question = isRecord(value.question)
    ? readQuestion(value.question)
    : null;
  const choice = value.choice === null ? null : readChoice(value.choice);
  const addressed =
    value.addressed === null ? null : readAddressed(value.addressed);
  if (
    question === null ||
    (choice === null && value.choice !== null) ||
    (addressed === null && value.addressed !== null) ||
    typeof isSent !== "boolean" ||
    typeof isDone !== "boolean" ||
    typeof at !== "number"
  )
    return null;
  return { question, choice, isSent, addressed, isDone, at };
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
  const devices = readDevices(value.devices);
  const lists = readList(value.lists, readString);
  return typeof value.source === "string" && devices
    ? { source: value.source, devices, ...(lists && { lists }) }
    : null;
}

const readString = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const readFileList = (value: unknown) => readRecord(value, readString);

function readApproved(value: unknown): SavedApprovals | null {
  if (!isRecord(value) || typeof value.at !== "number") return null;
  const { isThemed } = value;
  const stamp = readStamp(value);
  const variations = readList(value.variations, readVariationKey);
  return stamp && variations
    ? {
        ...stamp,
        ...(typeof isThemed === "boolean" && { isThemed }),
        ...{ variations, at: value.at },
      }
    : null;
}

/**
 * An older version did not save whether the previews had a theme. Such results
 * can be about another theme, so the checks run again.
 */
const dropOldChecks = (value: unknown): unknown =>
  isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).filter(
          ([, checks]) => !isRecord(checks) || checks.isThemed !== undefined,
        ),
      )
    : value;

function readChecks(value: unknown): SavedChecks | null {
  if (!isRecord(value) || typeof value.isThemed !== "boolean") return null;
  const stamp = readStamp(value);
  const results = readRecord(value.results, (issues, key) =>
    isVariationKey(key) ? readList(issues, readIssue) : null,
  );
  // Without them, the story tests only run again.
  const plays = readRecord(value.plays ?? {}, readPlayAnswer) ?? {};
  return stamp && results
    ? {
        ...stamp,
        isThemed: value.isThemed,
        results,
        ...(value.plays !== undefined && { plays }),
      }
    : null;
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
