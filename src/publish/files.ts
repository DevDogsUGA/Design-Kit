/** Which files a site can have, and how many. */
import { type Dirent, readdirSync } from "node:fs";
import { join } from "node:path";
import { isRepositoryPath } from "../bundle/bundle-file";

export interface PublishLimits {
  /** Of one bundle, with every app in it. */
  files: number;
  bytes: number;
  /** Of one file. GitHub refuses a push with a larger one than 100 MiB. */
  fileBytes: number;
  /** GitHub Pages takes 1 GB. */
  siteBytes: number;
}

export const PUBLISH_LIMITS: PublishLimits = {
  files: 5000,
  bytes: 150_000_000,
  fileBytes: 100 * 1024 * 1024,
  siteBytes: 900_000_000,
};

export interface SizedFile {
  /** From the folder that was read, with forward slashes. */
  path: string;
  bytes: number;
}

export interface Entry {
  path: string;
  /** "other" is a link, a pipe, a socket or a device. */
  kind: "file" | "folder" | "other";
}

/**
 * Every entry below a folder. It follows no link. The caller sees a folder
 * before its content, and `skip` keeps the walk out of it.
 */
export function* walk(
  folder: string,
  skip: (path: string) => boolean = () => false,
): Generator<Entry> {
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
      if (kind === "folder" && !skip(path)) waiting.push(path);
    }
  }
}

const kindOf = (entry: Dirent): Entry["kind"] =>
  entry.isFile() ? "file" : entry.isDirectory() ? "folder" : "other";

/**
 * True for a path that no build of a Storybook has a reason for. Windows can read
 * `git~1` as `.git`, so Git refuses it. A name such as `.gitkeep` can come from the
 * public files of an app. It is hidden, so it is left out and not refused.
 */
export const isHostilePath = (path: string): boolean =>
  !isRepositoryPath(path) ||
  /[":\ufffd]|\p{Cf}/u.test(path) ||
  path.split("/").some((part) => /^git~\d/i.test(part));

/** What a browser loads from a built Storybook or the public files of an app. */
const ENDINGS = new Set([
  ...["html", "js", "mjs", "css", "json", "map", "txt", "xml", "wasm"],
  ...["svg", "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "bmp"],
  ...["woff", "woff2", "ttf", "otf", "eot"],
  ...["mp4", "webm", "ogv", "mp3", "ogg", "wav", "m4a", "vtt"],
  ...["pdf", "webmanifest", "csv", "md", "glb", "gltf", "riv", "lottie"],
]);

export const hasKnownEnding = (path: string): boolean =>
  ENDINGS.has(/\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? "");

/** "12.3 MB", in units of 1,000,000 bytes as GitHub counts them. */
export const formatSize = (bytes: number): string =>
  `${(bytes / 1_000_000).toFixed(1)} MB`;
