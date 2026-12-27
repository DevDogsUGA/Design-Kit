/**
 * Reads and writes the PNG files that Chromium makes: 8 bits for each channel,
 * RGB with or without alpha, and not interlaced. It never reads an image from
 * the code of a pull request in a trusted job.
 * https://www.w3.org/TR/png-3/
 */
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { sizeOfPng } from "./images-file";

export interface Picture {
  width: number;
  height: number;
  /** Four bytes for each pixel: red, green, blue and alpha. */
  pixels: Uint8Array;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** Channels by the color type in the header. */
const CHANNELS: Record<number, number> = { 2: 3, 6: 4 };

export function decodePng(file: Buffer): Picture {
  const size = sizeOfPng(file);
  const channels = CHANNELS[file[25] ?? 0];
  if (!size || channels === undefined || file[24] !== 8 || file[28] !== 0)
    throw new Error("The browser made an image that Design-Kit cannot read.");
  const { width, height } = size;
  const parts: Buffer[] = [];
  for (let at = SIGNATURE.length; at + 12 <= file.length;) {
    const length = file.readUInt32BE(at);
    if (file.toString("latin1", at + 4, at + 8) === "IDAT")
      parts.push(file.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const line = width * channels;
  const data = inflateSync(Buffer.concat(parts), {
    maxOutputLength: (line + 1) * height,
  });
  if (data.length !== (line + 1) * height)
    throw new Error("The browser made an image that is not complete.");
  unfilter(data, line, channels, height);
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0, to = 0; y < height; y++) {
    let from = y * (line + 1) + 1;
    for (let x = 0; x < width; x++, from += channels, to += 4) {
      pixels[to] = data[from] ?? 0;
      pixels[to + 1] = data[from + 1] ?? 0;
      pixels[to + 2] = data[from + 2] ?? 0;
      pixels[to + 3] = channels === 4 ? (data[from + 3] ?? 0) : 255;
    }
  }
  return { width, height, pixels };
}

/** Each line starts with the number of its filter. This works in place. */
function unfilter(
  data: Buffer,
  line: number,
  channels: number,
  height: number,
): void {
  for (let y = 0; y < height; y++) {
    const start = y * (line + 1) + 1;
    const filter = data[start - 1];
    for (let x = 0; x < line; x++) {
      const at = start + x;
      const left = x >= channels ? (data[at - channels] ?? 0) : 0;
      const up = y > 0 ? (data[at - line - 1] ?? 0) : 0;
      const corner =
        x >= channels && y > 0 ? (data[at - line - 1 - channels] ?? 0) : 0;
      data[at] = (data[at] ?? 0) + guess(filter, left, up, corner);
    }
  }
}

function guess(
  filter: number | undefined,
  left: number,
  up: number,
  corner: number,
): number {
  switch (filter) {
    case 0:
      return 0;
    case 1:
      return left;
    case 2:
      return up;
    case 3:
      return (left + up) >> 1;
    case 4: {
      const sum = left + up - corner;
      const [a, b, c] = [
        Math.abs(sum - left),
        Math.abs(sum - up),
        Math.abs(sum - corner),
      ];
      if (a <= b && a <= c) return left;
      return b <= c ? up : corner;
    }
    default:
      throw new Error("The browser made an image with an unknown filter.");
  }
}

/** Without alpha, because a page always has a background. */
export function encodePng({ width, height, pixels }: Picture): Buffer {
  const line = width * 3;
  const data = Buffer.alloc((line + 1) * height);
  for (let y = 0; y < height; y++) {
    const start = y * (line + 1) + 1;
    // Most lines of a page repeat the one above, which this filter makes zero.
    data[start - 1] = 2;
    for (let x = 0; x < width; x++)
      for (let channel = 0; channel < 3; channel++) {
        const from = (y * width + x) * 4 + channel;
        const up = y > 0 ? (pixels[from - width * 4] ?? 0) : 0;
        data[start + x * 3 + channel] = (pixels[from] ?? 0) - up;
      }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(data)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function chunk(name: string, content: Buffer): Buffer {
  const named = Buffer.concat([Buffer.from(name, "latin1"), content]);
  const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
  length.writeUInt32BE(content.length);
  sum.writeUInt32BE(crc32(named));
  return Buffer.concat([length, named, sum]);
}
