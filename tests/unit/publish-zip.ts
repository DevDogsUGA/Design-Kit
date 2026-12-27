/** Writes a zip file with any names and numbers, as a stranger can. */
import { crc32, deflateRawSync } from "node:zlib";

export interface ZipPart {
  name: string | Buffer;
  content?: string | Buffer;
  /** A Unix mode. Default: a plain file. */
  mode?: number;
  flags?: number;
  method?: number;
  /** What the list of files says. Default: the truth. */
  size?: number;
  checksum?: number;
  /** The header has zeros, and the numbers come after the content. */
  isStreamed?: boolean;
}

export function zip(...parts: ZipPart[]): Buffer {
  const files: Buffer[] = [];
  const list: Buffer[] = [];
  let offset = 0;
  for (const part of parts) {
    const { method = 8, mode = 0o100644, isStreamed = false } = part;
    const { flags = isStreamed ? 8 : 0 } = part;
    const name = Buffer.from(part.name);
    const content = Buffer.from(part.content ?? "");
    const data = method === 8 ? deflateRawSync(content) : content;
    const size = part.size ?? content.length;
    const checksum = part.checksum ?? crc32(content);

    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(method, 8);
    const numbers = Buffer.alloc(12);
    numbers.writeUInt32LE(checksum, 0);
    numbers.writeUInt32LE(data.length, 4);
    numbers.writeUInt32LE(size, 8);
    if (!isStreamed) numbers.copy(header, 14);
    header.writeUInt16LE(name.length, 26);
    const after = isStreamed
      ? Buffer.concat([Buffer.from("PK\x07\x08", "latin1"), numbers])
      : Buffer.alloc(0);
    files.push(header, name, data, after);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(0x0314, 4);
    entry.writeUInt16LE(flags, 8);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(checksum, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(size, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(mode * 0x10000, 38);
    entry.writeUInt32LE(offset, 42);
    list.push(entry, name);
    offset += header.length + name.length + data.length + after.length;
  }
  const directory = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, directory, end]);
}
