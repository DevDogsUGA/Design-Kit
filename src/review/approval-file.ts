/**
 * Reads, checks and formats the files in design-approvals. It is apart from
 * approvals.ts, so that `design-kit doctor` does not load `promote`.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  joinShortArrays,
  PROJECT_PATH,
  RELATIVE_PATH,
  SHA_256,
} from "../core/config";
import { sha256 } from "../core/transaction";
import { isComplete } from "./choices";
import { type ApprovalFile, APPROVALS_FOLDER } from "./contract";
import { findRepository, isPackagePath, leavesApp } from "./repository";
import {
  isRecord,
  isVariationKey,
  readChoice,
  readDevices,
  readId,
  readList,
  readQuestion,
} from "./values";

export interface ApprovalFiles {
  /** By item id. */
  approvals: Record<string, ApprovalFile>;
  /** The bytes of every file as they were read, by path. */
  contents: Map<string, Buffer>;
  damaged: { file: string; message: string }[];
}

/**
 * The content with LF line ends. Git on Windows may check a file out with CRLF.
 * Latin-1 maps each byte to one character, so an image also keeps every byte
 * that is not part of a line end.
 */
export const withLf = (content: Buffer): Buffer =>
  content.includes("\r\n")
    ? Buffer.from(content.toString("latin1").replaceAll("\r\n", "\n"), "latin1")
    : content;

/** Hash of a file with LF line ends. */
export const hashSource = (content: Buffer): string => sha256(withLf(content));

/** False for the file of a component that `promote` moved without a review. */
export const isReviewed = ({
  reviewed,
}: Pick<ApprovalFile, "reviewed">): boolean => reviewed !== false;

/** An old approval names no story. Its hashes still list the story file. */
export const isAbout = (
  { storyFile, files }: Pick<ApprovalFile, "storyFile" | "files">,
  story: string,
): boolean =>
  storyFile === undefined ? Object.hasOwn(files, story) : storyFile === story;

/** What an approval or a promotion did to one file. */
export interface FileChange {
  /** Paths as in `ApprovalFile.files`. They differ for a file that moved. */
  from: string;
  to: string;
  /** From `hashSource`. Empty for a new file. */
  before: string;
  after: string;
}

/**
 * The files of an item after the changes. A file that did not have the content
 * from before a change keeps its hash, so it still differs from the disk. An
 * index file keeps its hash too, because a promotion does not change the names
 * behind that hash. A file of another package stays, because no command of
 * Design-Kit changes one.
 */
export function followChanges(
  files: ApprovalFile["files"],
  changes: readonly FileChange[],
): ApprovalFile["files"] {
  const byPath = new Map(
    changes
      .filter(({ from, to }) => !leavesApp(from) && !leavesApp(to))
      .map((change) => [change.from, change]),
  );
  return Object.fromEntries(
    Object.entries(files)
      .map(([path, hash]) => {
        const change = byPath.get(path);
        return change
          ? ([change.to, hash === change.before ? change.after : hash] as const)
          : ([path, hash] as const);
      })
      // The source reader has this order too.
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

/**
 * Path of an item's approval, relative to the app directory. Null for an id that
 * is not a plain file name, because an id can come from a request.
 */
export function approvalPath(item: string): string | null {
  return isItemId(item) ? `${APPROVALS_FOLDER}/${item}.json` : null;
}

/** Storybook replaces punctuation in an id with hyphens. */
function isItemId(value: string): boolean {
  return value.length <= 200 && /^[\p{L}\p{M}\p{N}_-]+$/u.test(value);
}

/**
 * The text that Prettier would also write. Throws for an approval that nobody
 * could read again, because its item would never count as approved. `place` is
 * as in `parseApproval`.
 */
export function formatApproval(
  approval: ApprovalFile,
  place: string | null = null,
): string {
  const text = `${joinShortArrays(JSON.stringify(approval, null, 2))}\n`;
  const parsed = parseApproval(text, approval.item, place);
  if (!parsed.ok)
    throw new Error(
      `Design-Kit cannot write the approval of ${approval.name}. ${parsed.reason}`,
    );
  return text;
}

/**
 * The text of a changed approval. `before` is its old text. A field that
 * Design-Kit does not know stays, such as a note that a person added.
 */
export function updateApproval(
  before: string,
  approval: ApprovalFile,
  place: string | null = null,
): string {
  const all: unknown = JSON.parse(before);
  return formatApproval({ ...(isRecord(all) ? all : {}), ...approval }, place);
}

/** Reads every approval. A missing folder holds none. */
export async function readApprovalFiles(
  appDir: string,
): Promise<ApprovalFiles> {
  const names = await readdir(join(appDir, APPROVALS_FOLDER)).catch(
    (error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    },
  );
  const contents = new Map<string, Buffer>();
  const place = placeOf(appDir);
  const read = await Promise.all(
    names
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort()
      .map(async (name) => {
        const file = `${APPROVALS_FOLDER}/${name}`;
        try {
          const bytes = await readFile(join(appDir, file));
          contents.set(file, bytes);
          return {
            file,
            ...parseApproval(bytes.toString("utf8"), name.slice(0, -5), place),
          };
        } catch (error) {
          // Someone may delete a file after the folder was read.
          if (isMissing(error)) return null;
          const reason = error instanceof Error ? error.message : String(error);
          return { file, ok: false as const, reason };
        }
      }),
  );
  const found = read.filter((entry) => entry !== null);
  return {
    contents,
    approvals: Object.fromEntries(
      found.flatMap((entry) =>
        entry.ok ? [[entry.approval.item, entry.approval]] : [],
      ),
    ),
    damaged: found.flatMap((entry) =>
      entry.ok
        ? []
        : [
            {
              file: entry.file,
              message: `The approval in ${entry.file} cannot be read. ${entry.reason} Restore the file from Git, or delete it and approve the item again.`,
            },
          ],
    ),
  };
}

function isMissing(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

type Parsed =
  { ok: true; approval: ApprovalFile } | { ok: false; reason: string };

/** The folder of the app in its repository. Null without a repository. */
export const placeOf = (appDir: string): string | null =>
  findRepository(appDir)?.place ?? null;

/**
 * Checks every field, because people edit and merge these files. A path may
 * only lead out of the app when `place` from `placeOf` is given, and only to
 * another package in the repository.
 */
export function parseApproval(
  text: string,
  item: string,
  place: string | null = null,
): Parsed {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: "It is not valid JSON." };
  }
  if (!isRecord(value)) return { ok: false, reason: "It is not an object." };
  const wrong = (key: string, rule: string): Parsed => ({
    ok: false,
    reason: `${key} must be ${rule}.`,
  });
  const { schemaVersion, name, proposedBy, approvedAt, storyFile } = value;
  const { variations, isThemed, waived, files, movedFrom, movedAt } = value;
  const { reviewed } = value;
  const decisions = readList(value.decisions, readDecision);
  const devices = readDevices(value.devices);
  if (schemaVersion !== 1) return wrong("schemaVersion", "1");
  if (value.item !== item) {
    return wrong("item", `"${item}", as in the file name`);
  }
  if (!isText(name)) return wrong("name", "a text");
  if (!isText(proposedBy)) return wrong("proposedBy", "a name");
  if (!isTime(approvedAt)) {
    return wrong("approvedAt", "an ISO 8601 time");
  }
  if (reviewed !== undefined && reviewed !== false) {
    return wrong("reviewed", "false, or not in the file");
  }
  if (!decisions) {
    return wrong(
      "decisions",
      "a list of decisions with their options and a settled choice",
    );
  }
  if (!isListOf(variations, isVariationKey)) {
    return wrong("variations", 'a list of keys such as "outline/phone/dark"');
  }
  if (!devices) {
    return wrong("devices", "a width and a height for each device");
  }
  if (isThemed !== undefined && typeof isThemed !== "boolean") {
    return wrong("isThemed", "true or false");
  }
  if (!isListOf(waived, isWaiver)) {
    return wrong("waived", "a list of stories and rules");
  }
  if (
    storyFile !== undefined &&
    !(isText(storyFile) && isPath(storyFile, RELATIVE_PATH))
  ) {
    return wrong("storyFile", "a relative path");
  }
  if (movedFrom !== undefined && !(isText(movedFrom) && isItemId(movedFrom))) {
    return wrong("movedFrom", "the id of a draft");
  }
  if (movedAt !== undefined && !isTime(movedAt)) {
    return wrong("movedAt", "an ISO 8601 time");
  }
  if (!isHashes(files, place)) {
    return wrong(
      "files",
      "relative paths in this repository with SHA-256 hashes",
    );
  }
  return {
    ok: true,
    approval: {
      schemaVersion,
      item,
      name,
      proposedBy,
      approvedAt,
      ...(reviewed !== undefined && { reviewed }),
      decisions,
      variations,
      devices,
      ...(isThemed !== undefined && { isThemed }),
      waived,
      ...(storyFile !== undefined && { storyFile }),
      ...(movedFrom !== undefined && { movedFrom }),
      ...(movedAt !== undefined && { movedAt }),
      files,
    },
  };
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

const isTime = (value: unknown): value is string =>
  isText(value) && !Number.isNaN(Date.parse(value));

function isListOf<T>(
  value: unknown,
  isEntry: (entry: unknown) => entry is T,
): value is T[] {
  return Array.isArray(value) && value.every(isEntry);
}

/** Keeps a field that Design-Kit does not know, such as a person's note. */
function readDecision(
  value: unknown,
): ApprovalFile["decisions"][number] | null {
  if (!isRecord(value) || !isText(value.name)) return null;
  const id = readId(value.id);
  const question = readQuestion(value);
  const choice = readChoice(value.choice);
  return id !== null && question && choice && isComplete(choice)
    ? {
        ...value,
        ...{ id, ...question },
        choice: { ...(isRecord(value.choice) && value.choice), ...choice },
      }
    : null;
}

function isWaiver(value: unknown): value is ApprovalFile["waived"][number] {
  return (
    isRecord(value) &&
    readId(value.story) !== null &&
    readId(value.rule) !== null
  );
}

/** Node throws for a path with a null byte. */
function isPath(path: string, pattern: RegExp): boolean {
  return pattern.test(path) && !path.includes("\0");
}

function isHashes(
  value: unknown,
  place: string | null,
): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([path, hash]) =>
        (isPath(path, PROJECT_PATH) ||
          (place !== null && isPackagePath(path, place))) &&
        typeof hash === "string" &&
        SHA_256.test(hash),
    )
  );
}
