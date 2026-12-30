/**
 * What the page says about the images before and after. The build of the pull
 * request wrote them and `images.json`, so they are only for display. No mark and
 * no approval depends on them.
 */
import { SAME_BELOW, SMALL_STEP } from "../../bundle/compare-images";
import {
  type BundleImages,
  IMAGE_LIMITS,
  type ImageResult,
} from "../../bundle/images-file";
import type { ColorScheme } from "../../theme/types";
import { count } from "../ui/context";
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
      /** What the build says about them. Show it with `textOfLoaded`. */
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
  const image = state.images.images.find(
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
  const { leftOut } = state.images;
  return note(
    leftOut === 0
      ? "There are no images of this story in this theme."
      : `There are no images of this story in this theme. The build takes at most ${IMAGE_LIMITS.pairs} pairs in a limited time, and it left out ${count(leftOut, "variation")} of this app.`,
  );
}

/**
 * A result about two images helps nobody who cannot see both, and it could hide
 * that one is damaged. So it waits until the browser has loaded them.
 */
export const textOfLoaded = (
  { before, after, text }: ShownImages & { kind: "images" },
  loaded: ReadonlySet<string>,
): string | null =>
  before === null || (loaded.has(before) && loaded.has(after)) ? text : null;

const PART = `${SAME_BELOW} pixels`;
/** What `compare-images.ts` leaves out. */
const LEFT_OUT = `It does not count a pixel whose red, green, blue and opacity each differ by at most ${SMALL_STEP} of 255.`;
const TEXTS = {
  changed: `The build of the pull request measured that at least ${PART} differ. ${LEFT_OUT}`,
  same: `The build of the pull request measured that fewer than ${PART} differ. ${LEFT_OUT}`,
  added:
    "The build of the pull request has no image before. The story is new, or the app had no such theme before.",
} as const satisfies Record<Exclude<ImageResult["state"], "failed">, string>;
