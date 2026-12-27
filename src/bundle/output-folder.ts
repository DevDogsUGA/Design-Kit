/**
 * The folder that `design-kit bundle` writes. A second run may replace the files
 * of the first one, and no other file.
 */
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import {
  BUNDLE_FILE_NAME,
  readBundle,
  type ReviewBundle,
  STORYBOOK_FOLDER,
} from "./bundle-file";
import { IMAGES_FILE_NAME, IMAGES_FOLDER, readImages } from "./images-file";

type FolderSize = ReviewBundle["storybook"];

const ENTRIES = [
  ...[BUNDLE_FILE_NAME, STORYBOOK_FOLDER, IMAGES_FILE_NAME, IMAGES_FOLDER],
];

/** Why the command must not write to `folder`, or null when it may. */
export function refusalOfFolder(folder: string): string | null {
  const found = lstatSync(folder, { throwIfNoEntry: false });
  if (!found) return null;
  if (!found.isDirectory()) return "It is not a folder.";
  const names = readdirSync(folder);
  if (names.length === 0) return null;
  const foreign = names.find((name) => !ENTRIES.includes(name));
  if (foreign !== undefined)
    return `Design-Kit did not write ${foreign} in it.`;
  const written = names.includes(BUNDLE_FILE_NAME)
    ? readWritten(join(folder, BUNDLE_FILE_NAME), (text) => {
        const reading = readBundle(text);
        return reading.kind === "read" ? reading.bundle.storybook : null;
      })
    : null;
  if (!written)
    return `It has no ${BUNDLE_FILE_NAME} from this version of Design-Kit.`;
  if (!isWritten(folder, names, STORYBOOK_FOLDER, written))
    return `The files in ${STORYBOOK_FOLDER} are not the ones that Design-Kit wrote.`;
  if (!names.includes(IMAGES_FILE_NAME) && !names.includes(IMAGES_FOLDER))
    return null;
  const images = names.includes(IMAGES_FILE_NAME)
    ? readWritten(join(folder, IMAGES_FILE_NAME), (text) => {
        const reading = readImages(text);
        return reading.kind === "read" ? reading.images.folder : null;
      })
    : null;
  return images && isWritten(folder, names, IMAGES_FOLDER, images)
    ? null
    : `The files in ${IMAGES_FOLDER} are not the ones that Design-Kit wrote.`;
}

function readWritten(
  file: string,
  read: (text: string) => FolderSize | null,
): FolderSize | null {
  return lstatSync(file).isFile() ? read(readFileSync(file, "utf8")) : null;
}

function isWritten(
  folder: string,
  names: readonly string[],
  name: string,
  written: FolderSize,
): boolean {
  const size = names.includes(name) ? measureFolder(join(folder, name)) : null;
  return size?.files === written.files && size.bytes === written.bytes;
}

/** Null for a folder with anything but files and folders in it, such as a link. */
export function measureFolder(folder: string): FolderSize | null {
  if (!lstatSync(folder).isDirectory()) return null;
  let files = 0;
  let bytes = 0;
  const entries = readdirSync(folder, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) return null;
    files += 1;
    bytes += lstatSync(join(entry.parentPath, entry.name)).size;
  }
  return { files, bytes };
}

export const isInside = (path: string, folder: string): boolean =>
  path === folder ||
  path.startsWith(folder.endsWith(sep) ? folder : folder + sep);

/**
 * Deletes the bundle of an earlier run. `refusalOfFolder` has to allow it first.
 * `review.json` goes first, so a folder that has one is always complete.
 */
export function clearFolder(folder: string): void {
  mkdirSync(folder, { recursive: true });
  for (const name of ENTRIES)
    rmSync(join(folder, name), { recursive: true, force: true });
}

/** Nobody can read a part of the file, because it gets its name at the end. */
export function writeBundleFile(folder: string, text: string): void {
  const file = join(folder, BUNDLE_FILE_NAME);
  const part = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(part, text);
    renameSync(part, file);
  } finally {
    rmSync(part, { force: true });
  }
}
