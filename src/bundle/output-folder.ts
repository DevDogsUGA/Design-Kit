/**
 * The folders that `design-kit bundle` and `design-kit review-page` write. A
 * second run may replace the files of the first one, and nothing that anyone
 * changed or added since.
 */
import { createHash } from "node:crypto";
import {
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
} from "node:fs";
import nodePath, { basename, dirname, join, resolve } from "node:path";
import type { Diagnostic } from "../core/cli-types";
import { sha256 } from "../core/files";
import { walk } from "../publish/files";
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
  const { digests } = reading.bundle;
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
  { replaced, changed }: KeptOutput,
): Diagnostic[] {
  return [
    ...changed.map((folder) => ({
      id: `${command}.old-output-changed`,
      severity: "warning" as const,
      message: `Something changed the output of an earlier run in ${folder}, so Design-Kit keeps it.`,
      fix: "Take the files that you need from it, and delete the folder yourself.",
    })),
    ...(replaced === null
      ? []
      : [
          {
            id: `${command}.old-output`,
            severity: "info" as const,
            message: `The output of the run before is now in ${replaced}. The next run deletes it if nothing changed in it.`,
          },
        ]),
  ];
}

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
  const work = mkdtempSync(join(dirname(out), ".design-kit-"));
  // The rights of `work` are for one person, and those of a new folder are not.
  const [next, old] = [join(work, "new"), join(work, "old")];
  /** Only what Design-Kit wrote and nobody changed. */
  const unwanted = [next];
  try {
    mkdirSync(next);
    const problem = await write(next);
    if (problem !== null) return { kind: "failed", problem };
    const reason = refusal(out);
    if (reason !== null) return { kind: "refused", reason };
    const hasOld = existsSync(out);
    if (hasOld) rename(out, old);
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
        kept: hasOld ? keepOld() : { replaced: null, changed: [] },
      };
    moveBack(new Error(late));
    return { kind: "refused", reason: late };
  } finally {
    for (const folder of unwanted)
      rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    // It stays when it still has files of the person.
    removeEmpty(work);
  }

  /** Runs when the new output is in its place, so nothing here may throw. */
  function keepOld(): KeptOutput {
    const changed: string[] = [];
    if (removeEmpty(old)) return { replaced: null, changed };
    const [parent, start] = [dirname(out), `.${basename(out)}.old-`];
    try {
      for (const name of readdirSync(parent)) {
        const code = name.startsWith(start) ? name.slice(start.length) : "";
        if (!/^[0-9a-f]{16}$/.test(code)) continue;
        const place = join(parent, name);
        if (codeOf(place) !== code) {
          changed.push(place);
          continue;
        }
        const earlier = join(work, name);
        rename(place, earlier);
        // Someone can save a file here too before the move.
        if (codeOf(earlier) === code) unwanted.push(earlier);
        else changed.push(earlier);
      }
      const code = codeOf(old);
      if (code === null) return { replaced: old, changed };
      const place = join(parent, start + code);
      rename(old, place);
      return { replaced: place, changed };
    } catch {
      return { replaced: old, changed };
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
