/** Takes the images of all wanted variations, one after another. */
import { sha256 } from "../core/files";
import { cleanText } from "./bundle-file";
import { comparePictures, trimPicture } from "./compare-images";
import {
  type BundleImage,
  IMAGE_LIMITS,
  imageName,
  type ImageResult,
} from "./images-file";
import { decodePng, encodePng } from "./png";
import type { WantedImage, WantedImages } from "./select-images";

export interface View {
  /** The id of the story in Storybook. */
  id: string;
  viewMode: "story" | "docs";
  theme: BundleImage["theme"];
}

/** A browser with one page at a time. A test passes its own. */
export interface Camera {
  /** A PNG file of the whole page. An error is a sentence for `reason`. */
  take: (side: "base" | "head", view: View) => Promise<Buffer>;
}

/**
 * After this time no new pair starts, so that a job always ends. The rest counts
 * as left out.
 */
export const IMAGES_TIME_MS = 5 * 60_000;
const LONGEST_REASON = 500;

export async function takeImages({
  wanted: { wanted, leftOut },
  camera,
  size,
  write,
  signal,
  now = Date.now,
}: {
  wanted: WantedImages;
  camera: Camera;
  /** Of the page, and not of an image. */
  size: { width: number; height: number };
  write: (name: string, file: Buffer) => void;
  signal: AbortSignal;
  now?: () => number;
}): Promise<{ images: BundleImage[]; leftOut: number }> {
  const end = now() + IMAGES_TIME_MS;
  const images: BundleImage[] = [];
  for (const [index, one] of wanted.entries()) {
    if (signal.aborted) break;
    if (now() >= end)
      return { images, leftOut: leftOut + wanted.length - index };
    images.push({
      ...{ story: one.story, variation: one.variation, theme: one.theme },
      ...{ device: "desktop", width: size.width, height: size.height },
      ...(await takePair(one, index, camera, write)),
    });
  }
  return { images, leftOut };
}

async function takePair(
  { before: oldId, after: newId, viewMode, theme }: WantedImage,
  index: number,
  camera: Camera,
  write: (name: string, file: Buffer) => void,
): Promise<ImageResult> {
  try {
    if (oldId === null) {
      const file = await camera.take("head", { id: newId, viewMode, theme });
      const image = checked(encodePng(trimPicture(decodePng(file))));
      const after = imageName(index, "after", sha256(image));
      write(after, image);
      return { state: "added", after };
    }
    const old = await takeOld(camera, { id: oldId, viewMode, theme });
    const file = await camera.take("head", { id: newId, viewMode, theme });
    const compared = comparePictures(decodePng(old), decodePng(file));
    const [oldImage, newImage] = [
      checked(encodePng(compared.before)),
      checked(encodePng(compared.after)),
    ];
    const before = imageName(index, "before", sha256(oldImage));
    const after = imageName(index, "after", sha256(newImage));
    // Nothing is written until both are fine, so no pair is half there.
    write(before, oldImage);
    write(after, newImage);
    return { state: compared.isSame ? "same" : "changed", before, after };
  } catch (error) {
    return { state: "failed", reason: reasonOf(error) };
  }
}

async function takeOld(camera: Camera, view: View): Promise<Buffer> {
  try {
    return await camera.take("base", view);
  } catch (error) {
    throw new Error(`In the version before: ${reasonOf(error)}`, {
      cause: error,
    });
  }
}

function checked(file: Buffer): Buffer {
  if (file.length > IMAGE_LIMITS.bytes)
    throw new Error(
      `The image has more than ${IMAGE_LIMITS.bytes / 1_000_000} MB.`,
    );
  return file;
}

const reasonOf = (error: unknown): string =>
  cleanText(
    error instanceof Error ? error.message : String(error),
    LONGEST_REASON,
  ) || "The browser gave no reason.";
