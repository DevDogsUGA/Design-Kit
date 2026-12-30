/**
 * Reads the images of a bundle from its folder. The code of a pull request wrote
 * them, so a job without that code asks here before it copies one.
 */
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  IMAGE_LIMITS,
  IMAGES_FILE_NAME,
  IMAGES_FOLDER,
  namesOf,
  readImages,
  refusalOfImage,
  refusalOfImageBytes,
} from "./images-file";

export type ImageFiles =
  | { kind: "none" }
  /** `reason` is a part of a sentence, such as "it is a link". */
  | { kind: "refused"; reason: string }
  /** The names of the files in the folder that `images.json` names. */
  | { kind: "read"; names: ReadonlySet<string> };

/** `folder` has review.json. Its own path must have no link that others made. */
export function readImageList(
  folder: string,
  /** The two commits that the images have to be of. */
  { head, base }: { head: string | null; base: string | null },
): ImageFiles {
  const file = join(folder, IMAGES_FILE_NAME);
  const found = lstatSync(file, { throwIfNoEntry: false });
  if (!found) return { kind: "none" };
  if (!found.isFile() || found.nlink > 1)
    return { kind: "refused", reason: "it is no plain file" };
  // A link in the place of the folder would lead every name somewhere else.
  const place = lstatSync(join(folder, IMAGES_FOLDER), {
    throwIfNoEntry: false,
  });
  if (!place?.isDirectory())
    return { kind: "refused", reason: "there is no folder with the images" };
  // A character has at most 4 bytes.
  if (found.size > IMAGE_LIMITS.characters * 4)
    return { kind: "refused", reason: "it is too large" };
  const reading = readImages(readFileSync(file, "utf8"));
  // The error can quote the file, and the reason goes into the log of a job.
  if (reading.kind === "invalid")
    return { kind: "refused", reason: "Design-Kit cannot read it" };
  const { images } = reading;
  if (images.head !== head)
    return { kind: "refused", reason: "it is for another commit" };
  if (images.base === null)
    return { kind: "refused", reason: "it names no commit to compare with" };
  return images.base === base
    ? { kind: "read", names: new Set(images.images.flatMap(namesOf)) }
    : { kind: "refused", reason: "it compares with another commit" };
}

/** Why nobody may copy the image, as a part of a sentence, or null. */
export function refusalOfImageFile(
  folder: string,
  name: string,
  names: ReadonlySet<string>,
): string | null {
  if (!names.has(name)) return `${IMAGES_FILE_NAME} does not name it`;
  const file = join(folder, IMAGES_FOLDER, name);
  const found = lstatSync(file, { throwIfNoEntry: false });
  if (!found) return "it is missing";
  if (!found.isFile() || found.nlink > 1) return "it is no plain file";
  return refusalOfImageBytes(found.size) ?? refusalOfImage(readFileSync(file));
}
