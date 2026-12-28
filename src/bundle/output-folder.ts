/**
 * The folders that `design-kit bundle` and `design-kit review-page` write. A
 * second run may replace the files of the first one, and nothing that anyone
 * changed or added since.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { hostname } from "node:os";
import nodePath, { basename, dirname, join, resolve } from "node:path";
import type { Diagnostic } from "../core/cli-types";
import { sha256 } from "../core/files";
import { startOf } from "../core/recovery";
import { walk } from "../publish/files";
import { hasCode, isRunning } from "../review/lock";
import {
  BUNDLE_FILE_NAME,
  readBundle,
  type ReviewBundle,
  STORYBOOK_FOLDER,
} from "./bundle-file";
import { IMAGES_FILE_NAME, IMAGES_FOLDER } from "./images-file";

type FolderSize = ReviewBundle["storybook"];

// ---- What is in a folder

/** Null for a folder with anything but files and folders in it, such as a link. */
export function measureFolder(folder: string): FolderSize | null {
  if (!lstatSync(folder).isDirectory()) return null;
  let files = 0;
  let bytes = 0;
  for (const { path, kind } of walk(folder)) {
    if (kind === "folder") continue;
    if (kind === "other") return null;
    files += 1;
    bytes += lstatSync(join(folder, path)).size;
  }
  return { files, bytes };
}

/** The first folder with nothing in it, or null. Design-Kit writes none. */
export function findEmptyFolder(folder: string): string | null {
  for (const { path, kind } of walk(folder))
    if (kind === "folder" && readdirSync(join(folder, path)).length === 0)
      return path;
  return null;
}

/** A build can leave some. Then nobody could tell which one a person added. */
function removeEmptyFolders(folder: string): void {
  const folders = [...walk(folder)].filter(({ kind }) => kind === "folder");
  // `walk` gives a folder before the ones in it.
  for (const { path } of folders.toReversed()) removeEmpty(join(folder, path));
}

/** The SHA-256 of each file by its path. A link has null, and nobody follows it. */
export type FileHashes = ReadonlyMap<string, string | null>;

export function hashFiles(folder: string): FileHashes {
  const hashes = new Map<string, string | null>();
  const part = Buffer.allocUnsafe(1024 * 1024);
  for (const { path, kind } of walk(folder))
    if (kind !== "folder")
      hashes.set(
        path,
        kind === "file" ? hashFile(join(folder, path), part) : null,
      );
  return hashes;
}

/** Reads the file in parts, because Node reads no file over 2 GiB at once. */
function hashFile(path: string, part: Buffer): string {
  const hash = createHash("sha256");
  const file = openSync(path, "r");
  try {
    for (;;) {
      const bytes = readSync(file, part);
      if (bytes === 0) return hash.digest("hex");
      hash.update(part.subarray(0, bytes));
    }
  } finally {
    closeSync(file);
  }
}

/** One digest over all paths and contents. Null when there is a link. */
export function digestOfFiles(files: FileHashes): string | null {
  const entries = [...files].toSorted(([a], [b]) => (a < b ? -1 : 1));
  return entries.some(([, hash]) => hash === null)
    ? null
    : sha256(JSON.stringify(entries));
}

// ---- The bundle

const PARTS = {
  storybook: [STORYBOOK_FOLDER],
  images: [IMAGES_FILE_NAME, IMAGES_FOLDER],
} as const;
const ENTRIES: readonly string[] = [
  ...[BUNDLE_FILE_NAME, ...PARTS.storybook, ...PARTS.images],
];

/** The digest of some entries of a bundle, or null without any of them. */
function digestOfPart(
  files: FileHashes,
  part: keyof typeof PARTS,
): string | null {
  const own = [...files].filter(([path]) =>
    PARTS[part].some((name) => path === name || path.startsWith(`${name}/`)),
  );
  return own.length === 0 ? null : digestOfFiles(new Map(own));
}

/** The text of `review.json`, with the digests of everything in `folder`. */
export function formatBundle(folder: string, bundle: ReviewBundle): string {
  const files = hashFiles(folder);
  const storybook = digestOfPart(files, "storybook");
  if (storybook === null) throw new Error("There is no built Storybook.");
  const digests = { storybook, images: digestOfPart(files, "images") };
  const textWith = (file: string) =>
    `${JSON.stringify({ ...bundle, digests: { ...digests, file } })}\n`;
  return textWith(sha256(textWith("")));
}

/** Why `design-kit bundle` must not write to `folder`, or null when it may. */
export function refusalOfFolder(folder: string): string | null {
  const found = lstatSync(folder, { throwIfNoEntry: false });
  if (!found) return null;
  if (!found.isDirectory()) return "It is not a folder.";
  const names = readdirSync(folder);
  if (names.length === 0) return null;
  const foreign = names.find((name) => !ENTRIES.includes(name));
  if (foreign !== undefined)
    return `Design-Kit did not write ${foreign} in it.`;
  const file = join(folder, BUNDLE_FILE_NAME);
  const isFile = lstatSync(file, { throwIfNoEntry: false })?.isFile();
  const text = isFile ? readFileSync(file, "utf8") : "";
  const reading = readBundle(text);
  if (reading.kind !== "read")
    return `It has no ${BUNDLE_FILE_NAME} from this version of Design-Kit.`;
  return findMismatch(folder, text, reading.bundle) ?? refusalOfEmpty(folder);
}

/**
 * What differs from the digests in `review.json`, as a sentence, or null. Its
 * code can write any digest, so this finds an edit or a second build, and says
 * nothing about where the bundle came from.
 */
export function findMismatch(
  folder: string,
  /** The text of `review.json`. */
  text: string,
  { digests }: Pick<ReviewBundle, "digests">,
): string | null {
  const changed = (name: string) =>
    `Something changed ${name} after Design-Kit wrote it.`;
  // The digest of the file covers the file without that digest.
  if (sha256(text.replace(digests.file, "")) !== digests.file)
    return changed(BUNDLE_FILE_NAME);
  const files = hashFiles(folder);
  // Its digest is null, and so is the one of a part that the bundle never had.
  const link = [...files].find(([, hash]) => hash === null);
  if (link)
    return `${JSON.stringify(link[0])} is a link or another special file, and Design-Kit writes none.`;
  if (digestOfPart(files, "storybook") !== digests.storybook)
    return changed(`the folder ${STORYBOOK_FOLDER}`);
  return digestOfPart(files, "images") === digests.images
    ? null
    : changed(`${IMAGES_FILE_NAME} or the folder ${IMAGES_FOLDER}`);
}

/** Someone who adds an empty folder wants to put something into it. */
export function refusalOfEmpty(folder: string): string | null {
  const empty = findEmptyFolder(folder);
  return empty === null
    ? null
    : `Design-Kit did not write the empty folder ${JSON.stringify(empty)} in it.`;
}

// ---- Where a folder is

/** Compares only the two texts. On Windows the case makes no difference. */
export function isInside(
  path: string,
  folder: string,
  { relative, isAbsolute, sep } = nodePath,
): boolean {
  const way = relative(folder, path);
  return way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

/** True when one of the two is inside the other, also through a link. */
export function overlap(a: string, b: string): boolean {
  const [first, second] = [realPlace(a), realPlace(b)];
  return isInside(first, second) || isInside(second, first);
}

/** The end of the path may not exist yet, so its nearest folder decides. */
function realPlace(path: string): string {
  const missing: string[] = [];
  let at = resolve(path);
  while (!existsSync(at) && dirname(at) !== at) {
    missing.unshift(basename(at));
    at = dirname(at);
  }
  return existsSync(at)
    ? join(realpathSync.native(at), ...missing)
    : resolve(path);
}

/**
 * True for the place of another disk or of a volume of a container. The system
 * moves no such folder, so Design-Kit cannot replace it as a whole.
 */
export function isMountPoint(folder: string): boolean {
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory())
    return false;
  const place = realpathSync.native(folder);
  try {
    // A folder of the same disk can be a mount point too, and only this says so.
    return readFileSync("/proc/self/mountinfo", "utf8")
      .split("\n")
      .some((line) => unescapeMount(line.split(" ")[4] ?? "") === place);
  } catch {
    // Only Linux has the file.
    return statSync(place).dev !== statSync(dirname(place)).dev;
  }
}

/** Linux writes a space in a path as "\040". */
const unescapeMount = (path: string): string =>
  path.replace(/\\([0-7]{3})/g, (_, code: string) =>
    String.fromCharCode(Number.parseInt(code, 8)),
  );

/** `command` is the start of the id, such as "bundle". */
export const describeMountPoint = (
  command: string,
  out: string,
): Diagnostic => ({
  id: `${command}.out-is-mount-point`,
  severity: "error",
  message: `The folder ${out} is a mount point, such as a volume of a container. Design-Kit replaces its output as a whole, and the system does not allow that for a mount point.`,
  fix: `Pass a folder inside it, such as --out ${join(out, command)}.`,
});

// ---- Replacing a folder

/**
 * Names the files of a folder and their content. A kept folder has it in its
 * name, so no other folder counts as one, and an edit shows. Null when nobody can
 * read the folder, or when it has a link.
 */
function codeOf(folder: string): string | null {
  try {
    return digestOfFiles(hashFiles(folder))?.slice(0, 16) ?? null;
  } catch {
    return null;
  }
}

/** False when the folder has anything in it, or is not there. */
function removeEmpty(folder: string): boolean {
  try {
    rmdirSync(folder);
    return true;
  } catch {
    return false;
  }
}

/** Where the files of earlier runs are now. All of them are whole paths. */
export interface KeptOutput {
  /** The output that this run replaced, or null without one. */
  replaced: string | null;
  /** Older ones that changed after their run, so Design-Kit deletes none. */
  changed: string[];
  /** Files of the replaced output had other permissions than the new ones. */
  hasOtherModes?: true;
}

export type Replaced<Problem> =
  | { kind: "written"; kept: KeptOutput }
  /** `write` said what is wrong. */
  | { kind: "failed"; problem: Problem }
  /** Someone changed the old output meanwhile. `reason` is a whole sentence. */
  | { kind: "refused"; reason: string };

/** `command` is the start of the ids, such as "bundle". */
export function describeKept(
  command: string,
  { replaced, changed, hasOtherModes }: KeptOutput,
): Diagnostic[] {
  return [
    ...describeChanged(command, changed),
    ...(replaced === null
      ? []
      : [
          {
            id: `${command}.old-output`,
            severity: "info" as const,
            message: `The output of the run before is now in ${replaced}. The next run deletes it if nothing changed in it.${hasOtherModes ? " Some of its files have other permissions than the new ones. Set them again if you need them." : ""}`,
          },
        ]),
  ];
}

const describeChanged = (
  command: string,
  changed: readonly string[],
): Diagnostic[] =>
  changed.map((folder) => ({
    id: `${command}.old-output-changed`,
    severity: "warning" as const,
    message: `Something changed the output of an earlier run in ${folder}, so Design-Kit keeps it.`,
    fix: "Take the files that you need from it, and delete the folder yourself.",
  }));

// ---- The work folder of a run

/** The work folders of this process that are in use. */
const working = new Set<string>();
/** In the place of the start of a process that the system does not tell. */
const UNKNOWN = "00000000";
const shortHash = (text: string): string => sha256(text).slice(0, 8);
const beganAt = (pid: number): string => {
  const start = startOf(pid);
  return start === null ? UNKNOWN : shortHash(start);
};

/** The start of the names for `out`. Several outputs can have one parent. */
const workStart = (out: string): string =>
  `.design-kit-${shortHash(basename(out))}-`;

/**
 * A process id means nothing on another computer, or in another container that
 * has the same folder. So the name of a work folder has the computer too.
 */
const here = (): string => shortHash(hostname());

function createWork(out: string): string {
  const { pid } = process;
  const start = `${workStart(out)}${here()}-${pid}-${beganAt(pid)}-`;
  const work = mkdtempSync(join(dirname(out), start));
  working.add(work);
  return work;
}

interface WorkFolder {
  path: string;
  /** "unsure" when nobody can tell whether its process still runs. */
  state: "abandoned" | "at work" | "unsure";
}

function listWork(out: string): WorkFolder[] {
  const [parent, start] = [dirname(out), workStart(out)];
  if (!existsSync(parent)) return [];
  return readdirSync(parent, { withFileTypes: true }).flatMap((entry) => {
    const { name } = entry;
    if (!name.startsWith(start) || !entry.isDirectory()) return [];
    const [, computer, id, began] =
      /^([0-9a-f]{8})-(\d+)-([0-9a-f]{8})-\w+$/.exec(
        name.slice(start.length),
      ) ?? [];
    if (id === undefined) return [];
    const path = join(parent, name);
    return [{ path, state: stateOf(path, Number(id)) }];

    function stateOf(work: string, pid: number): WorkFolder["state"] {
      if (working.has(work)) return "at work";
      if (computer !== here()) return "unsure";
      if (pid === process.pid || !isRunning(pid)) return "abandoned";
      // The system can give the id of a dead process to a new one.
      const now = beganAt(pid);
      if (began === UNKNOWN || now === UNKNOWN) return "unsure";
      return now === began ? "at work" : "abandoned";
    }
  });
}

export interface Recovered {
  /** The output was missing, and it is back now. */
  isRestored: boolean;
  /** Whole paths of what Design-Kit keeps, because someone changed it. */
  changed: string[];
  /** Whole paths of old outputs whose run may still be at work. */
  unsure: string[];
}

/**
 * Cleans up after runs for `out` that something killed. Call it before the first
 * look at `out`, because the old output can still be in the folder of such a run.
 * It then goes back as it is, also with an edit. Two runs can do this at once: a
 * move works for one of them, and both delete only what nobody changed.
 */
export function recoverOutput(
  out: string,
  /** As in `replaceFolder`. */
  refusal: (folder: string) => string | null,
): Recovered {
  let isRestored = false;
  const changed: string[] = [];
  const unsure: string[] = [];
  for (const { path: work, state } of listWork(out)) {
    const old = join(work, "old");
    if (state === "unsure" && existsSync(old)) unsure.push(old);
    if (state !== "abandoned") continue;
    if (!existsSync(out) && existsSync(old))
      try {
        renameSync(old, out);
        isRestored = true;
      } catch (error) {
        // Another run was faster.
        if (!existsSync(old)) continue;
        throw new Error(
          `An earlier run was stopped while it replaced ${out}. The files that were there are now in ${old}, and Design-Kit could not move them back. Move them back yourself. ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    for (const name of namesIn(work)) {
      const folder = join(work, name);
      const code = codeOfKept(out, name);
      const isOwn =
        // Nobody has seen the output of a run that did not end.
        name === "new" ||
        (name === "old" && hasNoRefusal(refusal, folder)) ||
        (code !== null && codeOf(folder) === code);
      if (isOwn) removeAll(folder);
      else if (existsSync(folder)) changed.push(folder);
    }
    removeEmpty(work);
  }
  return {
    isRestored,
    changed: changed.toSorted(),
    unsure: unsure.toSorted(),
  };
}

/** Another run can delete the folder meanwhile. */
function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

/** False when nobody can read the folder. */
function hasNoRefusal(
  refusal: (folder: string) => string | null,
  folder: string,
): boolean {
  try {
    return refusal(folder) === null;
  } catch {
    return false;
  }
}

/** The next run tries again when a program still uses a file. */
function removeAll(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // As above.
  }
}

/** `command` is the start of the ids, such as "bundle". */
export const describeRecovered = (
  command: string,
  out: string,
  { isRestored, changed, unsure }: Recovered,
): Diagnostic[] => [
  ...unsure.map((folder) => ({
    id: `${command}.old-output-found`,
    severity: "warning" as const,
    message: `Another run moved an old output of ${out} to ${folder}. Design-Kit cannot tell whether that run is still at work, for example on another computer. So it leaves the folder alone.`,
    fix: "When no other run is at work, take the files that you need from it, and delete the folder yourself.",
  })),
  ...(isRestored
    ? [
        {
          id: `${command}.output-restored`,
          severity: "info" as const,
          message: `An earlier run was stopped while it replaced ${out}, so Design-Kit put the old output back first.`,
        },
      ]
    : []),
  ...describeChanged(command, changed),
];

// ---- The replacement

const startOfKept = (out: string): string => `.${basename(out)}.old-`;

/** The code in the name of a kept output, or null for any other folder. */
function codeOfKept(out: string, name: string): string | null {
  const start = startOfKept(out);
  const code = name.startsWith(start) ? name.slice(start.length) : "";
  return /^[0-9a-f]{16}$/.test(code) ? code : null;
}

const modeOf = (path: string): number => statSync(path).mode & 0o7777;

/** True when a file that both folders have has other permissions in one. */
const haveOtherModes = (a: string, b: string): boolean =>
  [...walk(a)].some(({ path, kind }) => {
    const other = lstatSync(join(b, path), { throwIfNoEntry: false });
    return (
      kind === "file" &&
      other !== undefined &&
      (other.mode & 0o7777) !== modeOf(join(a, path))
    );
  });

/**
 * Lets `write` fill a new folder next to `out`, and then puts that one in the
 * place of `out`. The old output stays as it is until then, so a run that stops
 * or fails changes nothing. `refusal` says why nobody may replace the folder that
 * it gets. It looks at the old output before the move and again after it.
 *
 * A program can have a file of the old output open and write to it later, and no
 * look finds that. So the old output stays next to the new one until the next
 * run, which deletes it only when nothing in it changed.
 */
export async function replaceFolder<Problem>({
  out,
  refusal,
  write,
  rename = renameSync,
}: {
  out: string;
  refusal: (folder: string) => string | null;
  /** Returns null when the folder is complete. */
  write: (folder: string) => Promise<Problem | null>;
  /** A test passes its own. */
  rename?: (from: string, to: string) => void;
}): Promise<Replaced<Problem>> {
  mkdirSync(dirname(out), { recursive: true });
  const work = createWork(out);
  // The rights of `work` are for one person, and those of a new folder are not.
  const [next, old] = [join(work, "new"), join(work, "old")];
  /** Only what Design-Kit wrote and nobody changed. */
  const unwanted = [next];
  try {
    mkdirSync(next);
    const problem = await write(next);
    if (problem !== null) return { kind: "failed", problem };
    removeEmptyFolders(next);
    // Before the looks, so a save after the last one does not fit this code.
    const code = codeOf(out);
    const reason = refusal(out);
    if (reason !== null) return { kind: "refused", reason };
    const hasOld = existsSync(out);
    if (hasOld) {
      // A person can have closed the output to others. The files in it are new.
      chmodSync(next, modeOf(out));
      moveAway();
    }
    let late: string | null;
    try {
      // Someone can save a file after the look above has read it.
      late = hasOld ? refusal(old) : null;
      if (late === null) rename(next, out);
    } catch (error) {
      if (hasOld) moveBack(error);
      throw error;
    }
    if (late === null)
      return {
        kind: "written",
        kept: hasOld ? keepOld(code) : { replaced: null, changed: [] },
      };
    moveBack(new Error(late));
    return { kind: "refused", reason: late };
  } finally {
    for (const folder of unwanted)
      rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    // It stays when it still has files of the person.
    removeEmpty(work);
    working.delete(work);
  }

  function moveAway(): void {
    try {
      rename(out, old);
    } catch (error) {
      if (!hasCode(error, "EBUSY", "EXDEV")) throw error;
      throw new Error(
        `Design-Kit could not replace ${out}, because the system does not move that folder. It is a mount point, or another program uses it. Pass a folder inside it as --out, or close the program. ${String(error)}`,
        { cause: error },
      );
    }
  }

  /** Runs when the new output is in its place, so nothing here may throw. */
  function keepOld(code: string | null): KeptOutput {
    const changed: string[] = [];
    if (removeEmpty(old)) return { replaced: null, changed };
    const parent = dirname(out);
    let modes: Pick<KeptOutput, "hasOtherModes"> = {};
    try {
      if (haveOtherModes(out, old)) modes = { hasOtherModes: true };
      for (const name of readdirSync(parent)) {
        const earlierCode = codeOfKept(out, name);
        if (earlierCode === null) continue;
        const place = join(parent, name);
        if (codeOf(place) !== earlierCode) {
          changed.push(place);
          continue;
        }
        const earlier = join(work, name);
        rename(place, earlier);
        // Someone can save a file here too before the move.
        if (codeOf(earlier) === earlierCode) unwanted.push(earlier);
        else changed.push(earlier);
      }
      if (code === null) return { replaced: old, changed, ...modes };
      const place = join(parent, startOfKept(out) + code);
      rename(old, place);
      return { replaced: place, changed, ...modes };
    } catch {
      return { replaced: old, changed, ...modes };
    }
  }

  function moveBack(cause: unknown): void {
    try {
      rename(old, out);
    } catch {
      throw new Error(
        `Design-Kit could not replace ${out}. ${cause instanceof Error ? cause.message : String(cause)} The files that were there are now in ${old}. Move them back yourself.`,
        { cause },
      );
    }
  }
}
