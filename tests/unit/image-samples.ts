/** Pictures for the tests of the images before and after. */
import type { Picture } from "../../src/bundle/png";

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
  color: readonly [number, number, number];
}

/** A white page with boxes on it. */
export function pictureOf(
  width: number,
  height: number,
  boxes: readonly Box[] = [],
): Picture {
  const pixels = new Uint8Array(width * height * 4).fill(255);
  for (const box of boxes)
    for (let y = box.y; y < box.y + box.height; y++)
      for (let x = box.x; x < box.x + box.width; x++)
        pixels.set(box.color, (y * width + x) * 4);
  return { width, height, pixels };
}
