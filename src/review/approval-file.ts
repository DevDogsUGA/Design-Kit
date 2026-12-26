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
import {
  type ApprovalFile,
  APPROVALS_FOLDER,
  type Choice,
  type VariationKey,
} from "./contract";

export interface ApprovalFiles {
  /** By item id. */
  approvals: Record<string, ApprovalFile>;
  damaged: { file: string; message: string }[];
}

/**
 * Hash of a file with LF line ends. Git on Windows may check a file out with
 * CRLF. Latin-1 maps each byte to one character, so an image also keeps every
 * byte that is not part of a line end.
 */
export function hashSource(content: Buffer): string {
  return sha256(
    content.includes("\r\n")
      ? Buffer.from(
          content.toString("latin1").replaceAll("\r\n", "\n"),
          "latin1",
        )
      : content,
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

/** The text that Prettier would also write. */
export function formatApproval(approval: ApprovalFile): string {
  return `${joinShortArrays(JSON.stringify(approval, null, 2))}\n`;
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
  const read = await Promise.all(
    names
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort()
      .map(async (name) => {
        const file = `${APPROVALS_FOLDER}/${name}`;
        try {
          const text = await readFile(join(appDir, file), "utf8");
          return { file, ...parseApproval(text, name.slice(0, -5)) };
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

/** Checks every field, because people edit and merge these files. */
export function parseApproval(text: string, item: string): Parsed {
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
  const { schemaVersion, name, approvedBy, approvedAt, storyFile } = value;
  const { decisions, variations, waived, files } = value;
  if (schemaVersion !== 1) return wrong("schemaVersion", "1");
  if (value.item !== item) {
    return wrong("item", `"${item}", as in the file name`);
  }
  if (!isText(name)) return wrong("name", "a text");
  if (!isText(approvedBy)) return wrong("approvedBy", "a name");
  if (!isText(approvedAt) || Number.isNaN(Date.parse(approvedAt))) {
    return wrong("approvedAt", "an ISO 8601 time");
  }
  if (!isListOf(decisions, isDecision)) {
    return wrong("decisions", "a list of decisions with a choice");
  }
  if (!isListOf(variations, isVariationKey)) {
    return wrong("variations", 'a list of keys such as "outline/phone/dark"');
  }
  if (!isListOf(waived, isWaiver)) {
    return wrong("waived", "a list of stories and rules");
  }
  if (
    storyFile !== undefined &&
    !(isText(storyFile) && RELATIVE_PATH.test(storyFile))
  ) {
    return wrong("storyFile", "a relative path");
  }
  if (!isHashes(files)) {
    return wrong("files", "relative paths with SHA-256 hashes");
  }
  return {
    ok: true,
    approval: {
      schemaVersion,
      item,
      name,
      approvedBy,
      approvedAt,
      decisions,
      variations,
      waived,
      ...(storyFile !== undefined && { storyFile }),
      files,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isListOf<T>(
  value: unknown,
  isEntry: (entry: unknown) => entry is T,
): value is T[] {
  return Array.isArray(value) && value.every(isEntry);
}

function isDecision(
  value: unknown,
): value is ApprovalFile["decisions"][number] {
  return (
    isRecord(value) &&
    isText(value.id) &&
    isText(value.name) &&
    isChoice(value.choice)
  );
}

function isChoice(value: unknown): value is Choice {
  return (
    isRecord(value) &&
    isListOf(value.keep, isText) &&
    (value.as === null || value.as === "prop" || value.as === "test") &&
    isRecord(value.split) &&
    Object.values(value.split).every((part) => typeof part === "number")
  );
}

function isVariationKey(value: unknown): value is VariationKey {
  return (
    typeof value === "string" &&
    /^[^/]+\/(desktop|tablet|phone)\/(light|dark)$/.test(value)
  );
}

function isWaiver(value: unknown): value is ApprovalFile["waived"][number] {
  return isRecord(value) && isText(value.story) && isText(value.rule);
}

function isHashes(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([path, hash]) =>
        PROJECT_PATH.test(path) &&
        typeof hash === "string" &&
        SHA_256.test(hash),
    )
  );
}
