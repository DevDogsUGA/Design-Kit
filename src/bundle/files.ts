import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";

interface Entry {
  path: string;
  /** "other" is a link, a pipe, a socket or a device. */
  kind: "file" | "folder" | "other";
}

/**
 * Lists each entry below a folder without following links. Yields folders
 * before their contents.
 */
export function* walk(folder: string): Generator<Entry> {
  const waiting = [""];
  for (
    let parent = waiting.pop();
    parent !== undefined;
    parent = waiting.pop()
  ) {
    const entries = readdirSync(join(folder, parent), { withFileTypes: true });
    for (const entry of entries) {
      const path = parent === "" ? entry.name : `${parent}/${entry.name}`;
      const kind = kindOf(entry);
      yield { path, kind };
      if (kind === "folder") waiting.push(path);
    }
  }
}

const kindOf = (entry: Dirent): Entry["kind"] =>
  entry.isFile() ? "file" : entry.isDirectory() ? "folder" : "other";

/** "12.3 MB", in units of 1,000,000 bytes. */
export const formatSize = (bytes: number): string =>
  `${(bytes / 1_000_000).toFixed(1)} MB`;
