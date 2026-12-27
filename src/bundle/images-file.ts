/**
 * `images.json` of a bundle: its types, its parser, and the rules for one image.
 * This file is safe to load in a browser.
 *
 * The code of a pull request can write anything into it, as into `review.json`.
 * So the parser takes nothing that it does not know. The images are only for
 * display. They decide nothing about a pull request.
 */
import { isColorScheme, isRecord } from "../review/values";
import type { ColorScheme } from "../theme/types";
import {
  readCommit,
  readCount,
  readFields,
  readFolderSize,
  readId,
  readList,
  readMatch,
  readOneOf,
  readPath,
  readText,
  refuse,
  textOf,
} from "./bundle-file";

/** Both are next to `review.json`. */
export const IMAGES_FILE_NAME = "images.json";
export const IMAGES_FOLDER = "images";

export const IMAGES_VERSION = 1;

/** The publish job leaves out every image that breaks one of these. */
export const IMAGE_LIMITS = {
  /** A new variation has one image, and counts as a pair too. */
  pairs: 20,
  bytes: 2_000_000,
  width: 4000,
  height: 10_000,
  /** Characters of images.json. */
  characters: 200_000,
} as const;

export interface BundleImages {
  designKitImages: typeof IMAGES_VERSION;
  /** Full commit ids, or null when nobody passed them. */
  head: string | null;
  base: string | null;
  /** In the order in which the command took them. */
  images: BundleImage[];
  /** How many variations have no image, because there was no room or time. */
  leftOut: number;
  /** The size of the folder `images`. */
  folder: { files: number; bytes: number };
}

export type BundleImage = {
  /** The key of the item, as in `review.json`. */
  story: string;
  /** The slug of the story, such as "outline". */
  variation: string;
  /** The images show only this size. */
  device: "desktop";
  width: number;
  height: number;
  theme: ColorScheme;
} & ImageResult;

/** The names are of files in the folder `images`. */
export type ImageResult =
  | { state: "changed" | "same"; before: string; after: string }
  /** The base has no such variation. */
  | { state: "added"; after: string }
  /** `reason` is a whole sentence. It can quote the story. */
  | { state: "failed"; reason: string };

export type ImagesReading =
  | { kind: "read"; images: BundleImages }
  /** `error` is a whole sentence. */
  | { kind: "invalid"; error: string };

/** A name says nothing about its item, so no text of the app is in it. */
export const imageName = (index: number, side: "before" | "after"): string =>
  `${index + 1}-${side}.png`;
const IMAGE_NAME = /^[1-9]\d?-(before|after)\.png$/;

export const namesOf = (image: BundleImage): string[] => {
  switch (image.state) {
    case "changed":
    case "same":
      return [image.before, image.after];
    case "added":
      return [image.after];
    case "failed":
      return [];
  }
};

export function readImages(text: string): ImagesReading {
  if (text.length > IMAGE_LIMITS.characters)
    return invalid(
      `It has more than ${IMAGE_LIMITS.characters.toLocaleString("en")} characters.`,
    );
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return invalid("It is not valid JSON.");
  }
  if (!isRecord(value) || !Object.hasOwn(value, "designKitImages"))
    return invalid("Design-Kit did not write it.");
  if (value.designKitImages !== IMAGES_VERSION)
    return invalid("Another version of Design-Kit wrote it.");
  try {
    return { kind: "read", images: readVersion1(value) };
  } catch (error) {
    return invalid(textOf(error));
  }
}

const invalid = (error: string): ImagesReading => ({
  kind: "invalid",
  error: `This ${IMAGES_FILE_NAME} cannot be used. ${error}`,
});

function readVersion1(value: Record<string, unknown>): BundleImages {
  const fields = readFields(value, "The file", [
    ...["designKitImages", "head", "base", "images", "leftOut", "folder"],
  ]);
  const images = readList(
    fields.images,
    "images",
    IMAGE_LIMITS.pairs,
    readImage,
  );
  const keys = images.map((image) =>
    JSON.stringify([image.story, image.variation, image.theme]),
  );
  if (new Set(keys).size !== keys.length)
    refuse("images", "has a variation twice.");
  const names = images.flatMap(namesOf);
  if (new Set(names).size !== names.length)
    refuse("images", "has a file twice.");
  return {
    designKitImages: IMAGES_VERSION,
    head: readCommit(fields.head, "head"),
    base: readCommit(fields.base, "base"),
    images,
    leftOut: readCount(fields.leftOut, "leftOut"),
    folder: readFolderSize(fields.folder, "folder"),
  };
}

const STATES = ["changed", "same", "added", "failed"] as const;
const PLACE_KEYS = [
  ...["story", "variation", "device", "width", "height", "theme", "state"],
];

function readImage(value: unknown, where: string): BundleImage {
  const state = readOneOf(
    isRecord(value) ? value.state : undefined,
    `${where}.state`,
    STATES,
  );
  const fieldsWith = (...keys: string[]) =>
    readFields(value, where, [...PLACE_KEYS, ...keys]);
  const readPlace = (fields: Record<string, unknown>) => ({
    story: readPath(fields.story, `${where}.story`),
    variation: readId(fields.variation, `${where}.variation`),
    device: readOneOf(fields.device, `${where}.device`, ["desktop"]),
    width: readCount(fields.width, `${where}.width`),
    height: readCount(fields.height, `${where}.height`),
    theme: isColorScheme(fields.theme)
      ? fields.theme
      : refuse(`${where}.theme`, 'must be "light" or "dark".'),
  });
  const readFile = (name: unknown, side: string) =>
    readMatch(name, `${where}.${side}`, IMAGE_NAME);
  switch (state) {
    case "changed":
    case "same": {
      const fields = fieldsWith("before", "after");
      const before = readFile(fields.before, "before");
      const after = readFile(fields.after, "after");
      return { ...readPlace(fields), state, before, after };
    }
    case "added": {
      const fields = fieldsWith("after");
      const after = readFile(fields.after, "after");
      return { ...readPlace(fields), state, after };
    }
    case "failed": {
      const fields = fieldsWith("reason");
      const reason = readText(fields.reason, `${where}.reason`);
      return { ...readPlace(fields), state, reason };
    }
  }
}

// ---- One image

const PNG_START = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** The first part has 13 bytes and the name IHDR. */
const HEADER_START = [0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52];
/** So many bytes of a file are enough for `refusalOfImage`. */
export const IMAGE_HEAD_BYTES = 24;

/** From the first bytes of a PNG file. Null for any other file. */
export function sizeOfPng(
  head: Uint8Array,
): { width: number; height: number } | null {
  const start = [...PNG_START, ...HEADER_START];
  if (head.length < IMAGE_HEAD_BYTES) return null;
  if (start.some((byte, index) => head[index] !== byte)) return null;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const [width, height] = [view.getUint32(16), view.getUint32(20)];
  return width > 0 && height > 0 ? { width, height } : null;
}

/** Why nobody may publish the image, as a part of a sentence, or null. */
export function refusalOfImage(head: Uint8Array, bytes: number): string | null {
  if (bytes > IMAGE_LIMITS.bytes)
    return `it has more than ${IMAGE_LIMITS.bytes / 1_000_000} MB`;
  const size = sizeOfPng(head);
  if (!size) return "it is no PNG image";
  return size.width > IMAGE_LIMITS.width || size.height > IMAGE_LIMITS.height
    ? `it has more than ${IMAGE_LIMITS.width.toLocaleString("en")} by ${IMAGE_LIMITS.height.toLocaleString("en")} pixels`
    : null;
}
