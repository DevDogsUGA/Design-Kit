/**
 * What the page says about the images before and after. The build of the pull
 * request wrote them and `images.json`, so they are only for display. No mark and
 * no approval depends on them.
 */
import {
  type BundleImages,
  IMAGE_LIMITS,
  type ImageResult,
} from "../../bundle/images-file";
import type { ColorScheme } from "../../theme/types";
import type { PageItem } from "./items";

export type ImagesState =
  | { kind: "read"; images: BundleImages }
  /** The build took none. */
  | { kind: "none" }
  /** `reason` is a whole sentence. */
  | { kind: "failed"; reason: string };

export type ShownImages =
  | {
      kind: "images";
      /** Names of files. Null for a new variation. */
      before: string | null;
      after: string;
      text: string;
      /** The size of the page in the images. */
      width: number;
      height: number;
    }
  | { kind: "note"; text: string };

/** Null when there is nothing to say, as for a component that did not change. */
export function imagesOf(
  state: ImagesState,
  item: Pick<PageItem, "story" | "place">,
  variation: string,
  theme: ColorScheme,
): ShownImages | null {
  const isChanged = item.place === "review";
  const note = (text: string): ShownImages => ({ kind: "note", text });
  if (state.kind === "none")
    return isChanged
      ? note("The build took no images before and after.")
      : null;
  if (state.kind === "failed") return isChanged ? note(state.reason) : null;
  const { images, leftOut } = state.images;
  const image = images.find(
    (one) =>
      one.story === item.story &&
      one.variation === variation &&
      one.theme === theme,
  );
  if (image)
    return image.state === "failed"
      ? note(`The build could not take images of this story. ${image.reason}`)
      : {
          kind: "images",
          before: image.state === "added" ? null : image.before,
          after: image.after,
          text: TEXTS[image.state],
          width: image.width,
          height: image.height,
        };
  if (!isChanged) return null;
  return note(
    leftOut > 0
      ? `The build took no images of this story. It takes at most ${IMAGE_LIMITS.pairs} pairs, and left out ${leftOut}.`
      : "The build found the same files for this component before and after, so it took no images.",
  );
}

const TEXTS = {
  changed: "The two images differ.",
  same: "Fewer than 0.1% of the pixels differ.",
  added: "The story is new, so there is no image before.",
} as const satisfies Record<Exclude<ImageResult["state"], "failed">, string>;
