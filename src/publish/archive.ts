/**
 * Unpacks the zip file of an artifact. A stranger can make it by hand, so this
 * checks every entry before it writes the first file, and takes only what an
 * artifact of GitHub has: plain files and folders, stored or deflated, without a
 * password and below 4 GB.
 * https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT
 */
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { PublishError, shownName } from "./errors";
import { formatSize, isHostilePath, type PublishLimits } from "./files";

interface ZipEntry {
  path: string;
  isFolder: boolean;
  isDeflated: boolean;
  checksum: number;
  packed: number;
  size: number;
  /** Where its own header starts. */
  offset: number;
}

const refused = (message: string): PublishError =>
  new PublishError(
    "bundle-refused",
    `This archive cannot be unpacked. ${message}`,
    "Build the bundle again, and upload the folder as an artifact.",
  );

/** `folder` has to be new or empty. After an error it can have some files. */
export function unpackArchive(
  file: string,
  folder: string,
  limits: PublishLimits,
): void {
  const found = lstatSync(file, { throwIfNoEntry: false });
  if (!found?.isFile()) throw refused("The file is missing.");
  // Deflate makes a file that it cannot shrink larger by less than this.
  if (found.size > limits.bytes * 1.01 + 10_000_000)
    throw refused(`It has more than ${formatSize(limits.bytes)}.`);
  const zip = readFileSync(file);
  let entries: ZipEntry[];
  try {
    entries = readDirectory(zip, limits);
  } catch (error) {
    throw toRefusal(error);
  }
  mkdirSync(folder, { recursive: true });
  for (const entry of entries) {
    if (entry.isFolder) continue;
    try {
      const content = readContent(zip, entry);
      const target = join(folder, entry.path);
      mkdirSync(dirname(target), { recursive: true });
      // "wx" fails for a file that is there, and follows no link.
      writeFileSync(target, content, { flag: "wx" });
    } catch (error) {
      throw toRefusal(error, entry.path);
    }
  }
}

/** A number outside of the file makes a RangeError, so no text of it helps. */
const toRefusal = (error: unknown, path?: string): PublishError =>
  error instanceof PublishError
    ? error
    : refused(
        path === undefined
          ? "It is damaged, or is no zip file."
          : `${shownName(path)} is damaged.`,
      );

const END_SIGNATURE = 0x06054b50;
const END_LENGTH = 22;
const ENTRY_SIGNATURE = 0x02014b50;
const ENTRY_LENGTH = 46;
const FILE_SIGNATURE = 0x04034b50;
const FILE_LENGTH = 30;
const LONGEST_COMMENT = 0xffff;

/** The list at the end of the file. The headers in front of each file can lie. */
function readDirectory(zip: Buffer, limits: PublishLimits): ZipEntry[] {
  const end = findEnd(zip);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  // A larger archive has these numbers in another place.
  if (count === 0xffff || at === 0xffffffff)
    throw refused("It has too many files, or is too large.");
  const entries: ZipEntry[] = [];
  const files = new Set<string>();
  const folders = new Set<string>();
  let bytes = 0;
  for (let index = 0; index < count; index++) {
    if (at + ENTRY_LENGTH > end || zip.readUInt32LE(at) !== ENTRY_SIGNATURE)
      throw refused("Its list of files is damaged.");
    const nameEnd = at + ENTRY_LENGTH + zip.readUInt16LE(at + 28);
    const entry = readEntry(zip, at, nameEnd);
    const { path, isFolder } = entry;
    if (!isFolder) {
      if (files.has(path)) throw refused(`It has ${shownName(path)} twice.`);
      files.add(path);
      bytes += entry.size;
    }
    for (
      let parent = isFolder ? path : dirname(path);
      parent !== "." && !folders.has(parent);
      parent = dirname(parent)
    )
      folders.add(parent);
    if (files.size > limits.files || folders.size > limits.files)
      throw refused(`It has more than ${limits.files} files.`);
    if (bytes > limits.bytes)
      throw refused(`Its files have more than ${formatSize(limits.bytes)}.`);
    entries.push(entry);
    at = nameEnd + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  const both = [...files].find((path) => folders.has(path));
  if (both !== undefined)
    throw refused(`${shownName(both)} is a file and a folder in it.`);
  return entries;
}

function findEnd(zip: Buffer): number {
  const last = zip.length - END_LENGTH;
  for (let at = last; at >= Math.max(0, last - LONGEST_COMMENT); at--)
    if (
      zip.readUInt32LE(at) === END_SIGNATURE &&
      at + END_LENGTH + zip.readUInt16LE(at + 20) === zip.length
    )
      return at;
  throw refused("It is no zip file, or a part of it is missing.");
}

const KIND_OF_FILE = 0o170000;
const PLAIN_FILE = 0o100000;
const FOLDER = 0o040000;

function readEntry(zip: Buffer, at: number, nameEnd: number): ZipEntry {
  const name = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(zip.subarray(at + ENTRY_LENGTH, nameEnd));
  const isFolder = name.endsWith("/");
  const path = isFolder ? name.slice(0, -1) : name;
  // This refuses "..", an absolute path, a drive and a backslash too.
  if (isHostilePath(path)) throw refused(`It has the name ${shownName(name)}.`);
  // The upper half has the mode on Linux and macOS, and zeros on Windows.
  const kind = (zip.readUInt32LE(at + 38) >>> 16) & KIND_OF_FILE;
  if (kind !== 0 && kind !== (isFolder ? FOLDER : PLAIN_FILE))
    throw refused(`${shownName(name)} is a link, or no plain file.`);
  if ((zip.readUInt16LE(at + 8) & 1) !== 0)
    throw refused(`${shownName(name)} needs a password.`);
  const method = zip.readUInt16LE(at + 10);
  if (method !== 0 && method !== 8)
    throw refused(`${shownName(name)} has an unknown compression.`);
  return {
    path,
    isFolder,
    isDeflated: method === 8,
    checksum: zip.readUInt32LE(at + 16),
    packed: zip.readUInt32LE(at + 20),
    size: zip.readUInt32LE(at + 24),
    offset: zip.readUInt32LE(at + 42),
  };
}

function readContent(
  zip: Buffer,
  { isDeflated, checksum, packed, size, offset, path }: ZipEntry,
): Buffer {
  const damaged = () => refused(`${shownName(path)} is damaged.`);
  if (zip.readUInt32LE(offset) !== FILE_SIGNATURE) throw damaged();
  const start =
    offset +
    FILE_LENGTH +
    zip.readUInt16LE(offset + 26) +
    zip.readUInt16LE(offset + 28);
  const data = zip.subarray(start, start + packed);
  if (data.length !== packed) throw damaged();
  // A small file can unpack to gigabytes, so this stops at the size in the list.
  const content = isDeflated
    ? inflateRawSync(data, { maxOutputLength: Math.max(size, 1) })
    : data;
  if (content.length !== size || crc32(content) !== checksum) throw damaged();
  return content;
}
