/** What the previews on the stage show, so nobody approves something unseen. */
import { useCallback, useState } from "react";
import type { ItemReview, Variation, VariationKey } from "../contract";
import type { ReviewItem } from "../items";
import type { Preview } from "./story-frame";

/** The preview of one variation of one item. */
export interface ShownPreview extends Preview {
  item: string;
  variation: VariationKey;
}

/** By frame. A frame that shows nothing current is not in it. */
export type Previews = ReadonlyMap<string, ShownPreview>;

export type Show = (frame: string, preview: ShownPreview | null) => void;

export function usePreviews(): { previews: Previews; show: Show } {
  const [previews, setPreviews] = useState<Previews>(new Map());
  const show = useCallback<Show>(
    (frame, preview) =>
      setPreviews((before) => {
        if (!preview && !before.has(frame)) return before;
        const next = new Map(before);
        if (preview) next.set(frame, preview);
        else next.delete(frame);
        return next;
      }),
    [],
  );
  return { previews, show };
}

/**
 * The previews of the Storybook that runs now. Those of an earlier run can still
 * be in the list for a moment after a restart.
 */
export const previewsOf = (previews: Previews, run: number): Previews =>
  new Map([...previews].filter(([, preview]) => preview.run === run));

/**
 * "seen" when a page that opened for this code has rendered the variation. The
 * code also changes with the size of the device.
 */
export function sightOf(
  previews: Previews,
  item: string,
  { code }: Pick<ItemReview, "code">,
  { key }: Pick<Variation, "key">,
): "loading" | "seen" | "failed" {
  const found = [...previews.values()].find(
    (preview) =>
      preview.item === item &&
      preview.variation === key &&
      preview.code === code,
  );
  if (!found) return "loading";
  return found.hasRendered ? "seen" : "failed";
}

/**
 * A click waits for the code, source and Storybook run the reviewer had open.
 */
export interface Picked extends Pick<ItemReview, "code" | "source"> {
  item: string;
  key: VariationKey;
  run: number;
}

/**
 * Says which clicks can be sent now and which still wait. Any other click is
 * dropped, and `reason` tells the reviewer why.
 */
export function settlePicks({
  picks,
  item,
  review,
  shown,
  previews,
  run,
}: {
  picks: readonly Picked[];
  item: Pick<ReviewItem, "id" | "name">;
  review: ItemReview;
  /** The variations on screen. */
  shown: readonly Variation[];
  previews: Previews;
  run: number;
}): { waiting: Picked[]; ready: Variation[]; reason: string | null } {
  const waiting: Picked[] = [];
  const ready: Variation[] = [];
  let reason: string | null = null;
  for (const pick of picks) {
    const found = review.variations.find(({ key }) => key === pick.key);
    // The reviewer went on to another item, or another studio approved this.
    if (pick.item !== item.id || !found || found.isApproved) continue;
    if (run !== pick.run) {
      reason =
        "Storybook restarted before its preview showed. Look at it, then click again.";
      continue;
    }
    if (review.code !== pick.code) {
      reason = `${item.name} changed before its preview showed. Look at it, then click again.`;
      continue;
    }
    if (review.source !== pick.source) {
      reason = `A decision about ${item.name} changed before its preview showed. Look at the decision, then click again.`;
      continue;
    }
    if (!shown.includes(found)) {
      reason =
        "A variation left the screen before its preview showed, so it is not approved.";
      continue;
    }
    const sight = sightOf(previews, item.id, review, found);
    switch (sight) {
      case "loading":
        waiting.push(pick);
        break;
      case "seen":
        ready.push(found);
        break;
      case "failed":
        reason =
          "The preview did not render, so its variation is not approved.";
        break;
      default: {
        const _exhaustive: never = sight;
        return _exhaustive;
      }
    }
  }
  return { waiting, ready, reason };
}
