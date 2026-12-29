/**
 * `gate.json`: what the trusted job tells the review page. The job writes it and
 * the page reads it. This file runs in a browser too.
 *
 * Paths, names, reasons and diffs come from the pull request, so a stranger can
 * put any character into them. Show every text as text, never as HTML, and encode
 * each part of a path before it goes into a link.
 */
import { HOST_NAMES, type HostName } from "../host/types";
import { cutText, isRecord } from "../host/values";

export const GATE_FILE_VERSION = 1;

export interface GateFile {
  designKitGate: typeof GATE_FILE_VERSION;
  host: HostName;
  /** For example "owner/name". The page makes links and API calls with it. */
  repository: string | null;
  change: {
    id: string;
    /** Always `https:`. */
    url: string | null;
    /** The review hashes below are for this commit. */
    head: string | null;
    base: { branch: string; commit: string };
    author: { id: string; name: string } | null;
  };
  /** In UTC with milliseconds. */
  createdAt: string;
  /** From `design-kit.json` on the default branch. True when every app has it. */
  authorCanApprove: boolean;
  /** The apps that the gate checked. */
  apps: GateApp[];
  items: GateItem[];
  /** Changed files that belong to no item. */
  otherFiles: FileDiff[];
  /** Changes that no hash covers, such as package versions. Whole sentences. */
  notes: string[];
}

export interface GateApp {
  /** From the root of the repository. "." for an app at the root. */
  folder: string;
  /** The bundle of this app is in `bundle/<id>/` next to this file. */
  id: string;
}

/**
 * Every item of the head, and every removed one. An item that only uses a
 * changed one is "changed" too, because its hash covers the files it imports.
 * The page names the changed component that it uses.
 */
export type GateItem = {
  /**
   * The path of the story file from the root of the repository. The key. When
   * nobody can read the settings of an app, its only item has the path of its
   * design-kit.json here and is "unknown".
   */
  story: string;
  /** The `id` of its app. */
  app: string;
  /** Only the files that changed. */
  files: FileDiff[];
} & (
  | {
      state: "changed" | "added";
      hash: string;
      /**
       * Who approved the same content in a change below this one in a stack, in
       * whole sentences. It is there only when nobody has to review the item
       * here. A later review can end that, so the status is what counts.
       */
      approvedBelow?: string[];
      /**
       * Who asks for a change to the item in a change below, in whole sentences.
       * It only informs, because an approval here still counts.
       */
      requestedBelow?: string[];
    }
  /** Null when Design-Kit cannot read the item. It needs no review. */
  | { state: "unchanged"; hash: string | null }
  | { state: "removed" }
  | { state: "unknown"; reasons: string[] }
);

export type FileDiff = {
  path: string;
  /** Null for a new file. Another path for a moved one. */
  oldPath: string | null;
  isRemoved: boolean;
} & (
  | {
      kind: "text";
      /**
       * Unified, with three lines around each change. It starts with the first
       * "@@" line. Empty when only the path or the mode changed.
       */
      diff: string;
    }
  /** Binary, or over a limit in `GATE_FILE_LIMITS`. */
  | { kind: "left-out"; reason: "binary" | "too-large" }
);

/** The job stays below these, and the parser refuses more. */
export const GATE_FILE_LIMITS = {
  /** Characters of the whole file. */
  characters: 60_000_000,
  /** Characters of one diff, and bytes of each version of the file. */
  diff: 200_000,
  /** Characters of all diffs together. A file counts once for each item. */
  allDiffs: 8_000_000,
  apps: 200,
  items: 10_000,
  /** Entries of all `files` and of `otherFiles` together. */
  files: 50_000,
  notes: 1000,
  reasons: 200,
  text: 2000,
  path: 5000,
} as const;

export type GateFileReading =
  | { kind: "read"; gate: GateFile }
  /** A later Design-Kit wrote it. `error` is a whole sentence. */
  | { kind: "newer"; version: number; error: string }
  | { kind: "invalid"; error: string };

export function readGateFile(text: string): GateFileReading {
  if (text.length > GATE_FILE_LIMITS.characters)
    return invalid("It is too large.");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return invalid("It is not valid JSON.");
  }
  if (!isRecord(value) || !Object.hasOwn(value, "designKitGate"))
    return invalid("Design-Kit did not write it.");
  const version = value.designKitGate;
  if (
    typeof version === "number" &&
    Number.isSafeInteger(version) &&
    version > GATE_FILE_VERSION
  )
    return {
      kind: "newer",
      version,
      error: `A newer Design-Kit wrote this gate.json. It has version ${version}, and this Design-Kit reads version ${GATE_FILE_VERSION}.`,
    };
  if (version !== GATE_FILE_VERSION)
    return invalid("designKitGate is not a known version.");
  try {
    return { kind: "read", gate: readVersion1(value) };
  } catch (error) {
    return invalid(
      error instanceof Refusal
        ? cutText(error.message, 500)
        : "It has a value that Design-Kit cannot read.",
    );
  }
}

/** The name of the folder that holds the bundle of an app. */
export const idOfApp = (folder: string): string =>
  folder === "." ? "root" : folder.replaceAll("/", "--");

export const isAppId = (id: string): boolean =>
  /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$/.test(id);

const invalid = (error: string): GateFileReading => ({
  kind: "invalid",
  error: `This gate.json cannot be used. ${error}`,
});

class Refusal extends Error {}

const refuse = (where: string, text: string): never => {
  throw new Refusal(`${where} ${text}`);
};

const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const HASH = /^[0-9a-f]{64}$/;
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
/** GitLab has groups in groups, so a repository can have more than two parts. */
const REPOSITORY = /^[\w-][\w.-]*(\/[\w-][\w.-]*|\/\.[\w-][\w.-]*)+$/;

function readVersion1(value: Record<string, unknown>): GateFile {
  const file = readFields(value, "The file", [
    ...["designKitGate", "host", "repository", "change", "createdAt"],
    ...["authorCanApprove", "apps", "items", "otherFiles", "notes"],
  ]);
  const apps = readList(file.apps, "apps", GATE_FILE_LIMITS.apps, readApp);
  checkUnique(apps, "apps", ({ id }) => id);
  const items = readList(
    file.items,
    "items",
    GATE_FILE_LIMITS.items,
    (entry, where) => readItem(entry, where, apps),
  );
  checkUnique(items, "items", ({ story }) => story);
  const otherFiles = readFiles(file.otherFiles, "otherFiles");
  const count = items.reduce(
    (sum, { files }) => sum + files.length,
    otherFiles.length,
  );
  if (count > GATE_FILE_LIMITS.files) refuse("The file", "has too many files.");
  return {
    designKitGate: GATE_FILE_VERSION,
    host:
      HOST_NAMES.find((name) => name === file.host) ??
      refuse("host", "is no known host."),
    repository:
      file.repository === null
        ? null
        : readMatch(file.repository, "repository", REPOSITORY),
    change: readChange(file.change),
    createdAt: readTime(file.createdAt),
    authorCanApprove: readBoolean(file.authorCanApprove, "authorCanApprove"),
    apps,
    items,
    otherFiles,
    notes: readList(file.notes, "notes", GATE_FILE_LIMITS.notes, readText),
  };
}

function readChange(value: unknown): GateFile["change"] {
  const change = readFields(value, "change", [
    ...["id", "url", "head", "base", "author"],
  ]);
  const base = readFields(change.base, "change.base", ["branch", "commit"]);
  const author =
    change.author === null
      ? null
      : readFields(change.author, "change.author", ["id", "name"]);
  return {
    id: readText(change.id, "change.id"),
    url: change.url === null ? null : readUrl(change.url),
    head:
      change.head === null
        ? null
        : readMatch(change.head, "change.head", COMMIT),
    base: {
      branch: readText(base.branch, "change.base.branch"),
      commit: readMatch(base.commit, "change.base.commit", COMMIT),
    },
    author: author && {
      id: readText(author.id, "change.author.id"),
      name: readText(author.name, "change.author.name"),
    },
  };
}

/** Another scheme, such as `javascript:`, would run in the page. */
function readUrl(value: unknown): string {
  const text = readText(value, "change.url");
  const url = URL.canParse(text) ? new URL(text) : null;
  return url?.protocol === "https:" && url.username === "" && url.href === text
    ? text
    : refuse("change.url", "is no https address.");
}

function readTime(value: unknown): string {
  const text = readMatch(value, "createdAt", TIME);
  const time = Date.parse(text);
  return !Number.isNaN(time) && new Date(time).toISOString() === text
    ? text
    : refuse("createdAt", "is no time.");
}

function readApp(value: unknown, where: string): GateApp {
  const { folder, id } = readFields(value, where, ["folder", "id"]);
  const path = folder === "." ? "." : readPath(folder, `${where}.folder`);
  if (typeof id !== "string" || !isAppId(id) || id !== idOfApp(path))
    return refuse(`${where}.id`, "is not the id of its folder.");
  return { folder: path, id };
}

function readItem(
  value: unknown,
  where: string,
  apps: readonly GateApp[],
): GateItem {
  const state = isRecord(value) ? value.state : undefined;
  const more =
    state === "removed" ? [] : [state === "unknown" ? "reasons" : "hash"];
  const item = readFields(
    value,
    where,
    [...["story", "app", "files", "state"], ...more],
    state === "changed" || state === "added"
      ? ["approvedBelow", "requestedBelow"]
      : [],
  );
  const story = readPath(item.story, `${where}.story`);
  const app =
    apps.find(({ id }) => id === item.app) ??
    refuse(`${where}.app`, "is no app of this file.");
  if (app.folder !== "." && !story.startsWith(`${app.folder}/`))
    refuse(`${where}.story`, "is not in the folder of its app.");
  const shared = {
    story,
    app: app.id,
    files: readFiles(item.files, `${where}.files`),
  };
  switch (state) {
    case "changed":
    case "added":
      return {
        ...shared,
        state,
        hash: readMatch(item.hash, `${where}.hash`, HASH),
        ...(Object.hasOwn(item, "approvedBelow") && {
          approvedBelow: readReasons(
            item.approvedBelow,
            `${where}.approvedBelow`,
          ),
        }),
        ...(Object.hasOwn(item, "requestedBelow") && {
          requestedBelow: readReasons(
            item.requestedBelow,
            `${where}.requestedBelow`,
          ),
        }),
      };
    case "unchanged":
      return {
        ...shared,
        state,
        hash:
          item.hash === null
            ? null
            : readMatch(item.hash, `${where}.hash`, HASH),
      };
    case "removed":
      return { ...shared, state };
    case "unknown":
      return {
        ...{ ...shared, state },
        reasons: readReasons(item.reasons, `${where}.reasons`),
      };
    default:
      return refuse(`${where}.state`, "is no known state.");
  }
}

function readReasons(value: unknown, where: string): string[] {
  const reasons = readList(value, where, GATE_FILE_LIMITS.reasons, readText);
  return reasons.length > 0 ? reasons : refuse(where, "is empty.");
}

const readFiles = (value: unknown, where: string): FileDiff[] => {
  const files = readList(value, where, GATE_FILE_LIMITS.files, readFileDiff);
  checkUnique(files, where, ({ path }) => path);
  return files;
};

function readFileDiff(value: unknown, where: string): FileDiff {
  const kind = isRecord(value) ? value.kind : undefined;
  const file = readFields(value, where, [
    ...["path", "oldPath", "isRemoved", "kind"],
    kind === "text" ? "diff" : "reason",
  ]);
  const shared = {
    path: readPath(file.path, `${where}.path`),
    oldPath:
      file.oldPath === null ? null : readPath(file.oldPath, `${where}.oldPath`),
    isRemoved: readBoolean(file.isRemoved, `${where}.isRemoved`),
  };
  if (shared.isRemoved && shared.oldPath !== shared.path)
    refuse(`${where}.oldPath`, "is not the path of the removed file.");
  if (kind === "text") {
    const { diff } = file;
    if (typeof diff !== "string" || diff.length > GATE_FILE_LIMITS.diff)
      return refuse(`${where}.diff`, "is no text, or is too long.");
    if (diff !== "" && !diff.startsWith("@@ "))
      return refuse(`${where}.diff`, "is no diff.");
    return { ...shared, kind, diff };
  }
  if (kind !== "left-out")
    return refuse(`${where}.kind`, 'must be "text" or "left-out".');
  const { reason } = file;
  return reason === "binary" || reason === "too-large"
    ? { ...shared, kind, reason }
    : refuse(`${where}.reason`, "is no known reason.");
}

// ---- Values

/** The value has exactly these keys. Each of `optional` can be missing. */
function readFields(
  value: unknown,
  where: string,
  keys: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (!isRecord(value)) return refuse(where, "is no object.");
  const missing = keys.find((key) => !Object.hasOwn(value, key));
  if (missing !== undefined) refuse(where, `has no "${missing}".`);
  const extra = Object.keys(value).find(
    (key) => !keys.includes(key) && !optional.includes(key),
  );
  if (extra !== undefined)
    refuse(where, `has an unknown key ${JSON.stringify(extra)}.`);
  return value;
}

function readList<T>(
  value: unknown,
  where: string,
  longest: number,
  read: (entry: unknown, where: string) => T,
): T[] {
  if (!Array.isArray(value)) return refuse(where, "is no list.");
  if (value.length > longest) return refuse(where, "is too long.");
  return value.map((entry, index) => read(entry, `${where}[${index}]`));
}

function checkUnique<T>(
  entries: readonly T[],
  where: string,
  keyOf: (entry: T) => string,
): void {
  if (new Set(entries.map(keyOf)).size !== entries.length)
    refuse(where, "has the same entry twice.");
}

const readBoolean = (value: unknown, where: string): boolean =>
  typeof value === "boolean" ? value : refuse(where, "is not true or false.");

const readMatch = (value: unknown, where: string, pattern: RegExp): string =>
  typeof value === "string" && pattern.test(value)
    ? value
    : refuse(where, "is not valid.");

function readText(value: unknown, where: string): string {
  return typeof value === "string" &&
    value !== "" &&
    value.length <= GATE_FILE_LIMITS.text
    ? value
    : refuse(where, "is no text, or is too long.");
}

/** Git takes nearly every character in a name, also a line break. */
function readPath(value: unknown, where: string): string {
  return typeof value === "string" && isGatePath(value)
    ? value
    : refuse(where, "is no path from the root of the repository.");
}

export const isGatePath = (path: string): boolean =>
  path.length <= GATE_FILE_LIMITS.path &&
  !path.includes("\0") &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
