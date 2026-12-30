/**
 * Checks a folder with bundles before anything of it is copied. The code of a
 * pull request wrote it, so every name and every byte can be hostile.
 *
 * It refuses the whole bundle for a link, a special file, a hostile name, a size
 * over a limit, or a wrong review.json. It leaves out what it does not know, such
 * as `.assetsignore` from the public files of an app, and an image that is wrong,
 * also when a link is in its place. It names each one.
 */
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BUNDLE_FILE_NAME,
  readBundle,
  STORYBOOK_FOLDER,
} from "../bundle/bundle-file";
import {
  type ImageFiles,
  readImageList,
  refusalOfImageFile,
} from "../bundle/image-files";
import { IMAGES_FILE_NAME, IMAGES_FOLDER } from "../bundle/images-file";
import { plainText } from "../gate/decide";
import type { GateApp } from "../gate/gate-file";
import { PublishError, shownName } from "./errors";
import {
  type Entry,
  formatSize,
  hasKnownEnding,
  isHostilePath,
  type PublishLimits,
  type SizedFile,
  walk,
} from "./files";

export interface CheckedBundle {
  folder: string;
  /** Only the files to copy. Each path starts with the id of an app. */
  files: SizedFile[];
  bytes: number;
  /** The ids of the apps in gate.json that have no bundle. */
  missing: string[];
  /** Paths from the bundle. Pass them to `shownName` before you print them. */
  leftOut: { path: string; reason: string }[];
}

/** What the folder of one app can have. Everything else is left out. */
const KNOWN_ENTRIES = new Map<string, Entry["kind"]>([
  [BUNDLE_FILE_NAME, "file"],
  [STORYBOOK_FOLDER, "folder"],
  [IMAGES_FILE_NAME, "file"],
  [IMAGES_FOLDER, "folder"],
]);

const refused = (message: string): PublishError =>
  new PublishError(
    "bundle-refused",
    `This bundle cannot be published. ${message}`,
    "Build the bundle again with design-kit bundle, and publish that one.",
  );

/** `head` is the commit that the trusted job checked, and `base` its merge base. */
export function checkBundle(
  folder: string,
  {
    apps,
    head,
    base,
  }: { apps: readonly GateApp[]; head: string; base: string },
  limits: PublishLimits,
): CheckedBundle {
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory())
    throw refused("Its folder is missing, or is no folder.");
  const ids = new Set(apps.map(({ id }) => id));
  const found = new Set<string>();
  const files: SizedFile[] = [];
  const leftOut: CheckedBundle["leftOut"] = [];
  let bytes = 0;
  let count = 0;
  const imageLists = new Map<string, ImageFiles>();

  /**
   * A bundle without its images still shows every preview. So a wrong image is
   * left out alone, and a wrong images.json takes only the images along. The walk
   * has seen the folder of the app before this, so that one is no link.
   */
  const reasonToLeaveOutImage = (
    id: string,
    [first = "", ...rest]: readonly string[],
  ): string | null => {
    const place = join(folder, id);
    const list = imageLists.get(id) ?? readImageList(place, { head, base });
    imageLists.set(id, list);
    if (list.kind === "none") return `there is no ${IMAGES_FILE_NAME}`;
    if (list.kind === "refused")
      return first === IMAGES_FILE_NAME
        ? list.reason
        : `Design-Kit cannot use ${IMAGES_FILE_NAME}`;
    return rest.length === 0
      ? null
      : refusalOfImageFile(place, rest.join("/"), list.names);
  };

  /** Why the entry is not published, or null. A folder takes its content along. */
  const reasonToLeaveOut = ({ path, kind }: Entry): string | null => {
    const [id = "", first, ...rest] = path.split("/");
    if (kind === "other") return "it is no plain file";
    if (!ids.has(id) || (first === undefined && kind !== "folder"))
      return "gate.json has no app with this name";
    if (first === undefined) return null;
    if (rest.length === 0 && KNOWN_ENTRIES.get(first) !== kind)
      return "it is no part of a bundle";
    if (first === IMAGES_FILE_NAME || first === IMAGES_FOLDER)
      return reasonToLeaveOutImage(id, [first, ...rest]);
    if (path.split("/").at(-1)?.startsWith(".")) return "its name is hidden";
    return kind === "file" && !hasKnownEnding(path)
      ? "Design-Kit does not know its ending"
      : null;
  };

  const isImagePlace = (path: string): boolean => {
    const [id = "", first] = path.split("/");
    return (
      ids.has(id) && (first === IMAGES_FILE_NAME || first === IMAGES_FOLDER)
    );
  };

  const skipped = new Set<string>();
  for (const entry of walk(folder, (path) => skipped.has(path))) {
    const { path, kind } = entry;
    count += 1;
    // Folders count too, so that nobody can send a million of them.
    if (count > limits.files * 2)
      throw refused(`It has more than ${limits.files} files.`);
    if (isHostilePath(path))
      throw refused(`It has the name ${shownName(path)}.`);
    // The walk goes through no link, so a wrong image costs only itself.
    if (kind === "other" && !isImagePlace(path))
      throw refused(`${shownName(path)} is a link, or no plain file.`);
    const reason = reasonToLeaveOut(entry);
    if (reason !== null) {
      skipped.add(path);
      leftOut.push({ path, reason });
      continue;
    }
    if (kind === "folder") {
      if (!path.includes("/")) found.add(path);
      continue;
    }
    const { size, nlink } = lstatSync(join(folder, path));
    if (nlink > 1)
      throw refused(`${shownName(path)} is a second name of another file.`);
    if (size > limits.fileBytes)
      throw refused(
        `${shownName(path)} has ${formatSize(size)}, and GitHub takes no file over 100 MiB.`,
      );
    files.push({ path, bytes: size });
    bytes += size;
    if (files.length > limits.files)
      throw refused(`It has more than ${limits.files} files.`);
    if (bytes > limits.bytes)
      throw refused(`It has more than ${formatSize(limits.bytes)}.`);
  }

  const paths = new Set(files.map(({ path }) => path));
  for (const app of apps)
    if (found.has(app.id)) checkReview(folder, app, head, paths);
  return {
    ...{ folder, files, bytes, leftOut },
    missing: apps.map(({ id }) => id).filter((id) => !found.has(id)),
  };
}

/** A bundle of another commit would show something that nobody asked about. */
function checkReview(
  folder: string,
  app: GateApp,
  head: string,
  paths: ReadonlySet<string>,
): void {
  const path = `${app.id}/${BUNDLE_FILE_NAME}`;
  if (!paths.has(path)) throw refused(`It has no ${path}.`);
  const reading = readBundle(readFileSync(join(folder, path), "utf8"));
  if (reading.kind !== "read")
    throw refused(`In ${path}: ${plainText(reading.error, 500)}`);
  const { bundle } = reading;
  if (bundle.app.path !== (app.folder === "." ? "" : app.folder))
    throw refused(`${path} names another app.`);
  if (bundle.head !== head)
    throw new PublishError(
      "wrong-head",
      `${path} is for ${bundle.head === null ? "no commit" : `the commit ${bundle.head}`}, and the check was for ${head}. Nothing was published.`,
      "Pass --head with that commit to design-kit bundle.",
    );
}
