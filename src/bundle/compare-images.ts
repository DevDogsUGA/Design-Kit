/**
 * Finds the part of two pictures that has something in it, and compares it. The
 * review page names both limits, so this file is safe to load in a browser.
 */
import type { Picture } from "./png";

/** A channel has 256 steps. Up to this many are no difference. */
export const SMALL_STEP = 3;
/**
 * With fewer different pixels, two pictures are the same. It is no part of all
 * pixels, because a round corner is a very small part of a wide picture.
 */
export const SAME_BELOW = 10;
/** Empty pixels around the content. */
const MARGIN = 16;

interface Area {
  left: number;
  top: number;
  /** The first column and line after the area. */
  right: number;
  bottom: number;
}

export interface Comparison {
  isSame: boolean;
  /** Both show the same area, so they have the same size. */
  before: Picture;
  after: Picture;
}

export function comparePictures(before: Picture, after: Picture): Comparison {
  const area = areaOf([before, after]);
  const [first, second] = [cut(before, area), cut(after, area)];
  let different = 0;
  for (let at = 0; at < first.pixels.length; at += 4)
    if (isDifferent(first.pixels, at, second.pixels, at)) different += 1;
  return {
    isSame: different < SAME_BELOW,
    before: first,
    after: second,
  };
}

/** Without the empty part around the content. */
export const trimPicture = (picture: Picture): Picture =>
  cut(picture, areaOf([picture]));

function isDifferent(
  a: Uint8Array,
  atA: number,
  b: Uint8Array,
  atB: number,
): boolean {
  for (let channel = 0; channel < 4; channel++)
    if (
      Math.abs((a[atA + channel] ?? 0) - (b[atB + channel] ?? 0)) > SMALL_STEP
    )
      return true;
  return false;
}

/**
 * The area with the content of every picture, and a margin. A story is often
 * small on a large empty page, and there a change to it would be a very small
 * part of all pixels.
 */
function areaOf(pictures: readonly Picture[]): Area {
  const width = Math.max(...pictures.map((picture) => picture.width));
  const height = Math.max(...pictures.map((picture) => picture.height));
  const found = pictures.flatMap((picture) => contentOf(picture) ?? []);
  if (found.length === 0)
    return { left: 0, top: 0, right: width, bottom: height };
  return {
    left: Math.max(0, Math.min(...found.map(({ left }) => left)) - MARGIN),
    top: Math.max(0, Math.min(...found.map(({ top }) => top)) - MARGIN),
    right: Math.min(
      width,
      Math.max(...found.map(({ right }) => right)) + MARGIN,
    ),
    bottom: Math.min(
      height,
      Math.max(...found.map(({ bottom }) => bottom)) + MARGIN,
    ),
  };
}

/** Everything that differs from the first pixel. Null for an empty picture. */
function contentOf({ width, height, pixels }: Picture): Area | null {
  let [left, top, right, bottom] = [width, height, 0, 0];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      if (!isDifferent(pixels, (y * width + x) * 4, pixels, 0)) continue;
      if (x < left) left = x;
      if (x >= right) right = x + 1;
      if (y < top) top = y;
      bottom = y + 1;
    }
  return right > 0 ? { left, top, right, bottom } : null;
}

/** A shorter picture gets white pixels below, as an empty page has them. */
function cut(picture: Picture, { left, top, right, bottom }: Area): Picture {
  const [width, height] = [right - left, bottom - top];
  const pixels = new Uint8Array(width * height * 4).fill(255);
  const until = Math.min(right, picture.width);
  for (let y = top; y < Math.min(bottom, picture.height); y++) {
    const from = y * picture.width;
    if (until > left)
      pixels.set(
        picture.pixels.subarray((from + left) * 4, (from + until) * 4),
        (y - top) * width * 4,
      );
  }
  return { width, height, pixels };
}
