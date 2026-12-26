/** What the previews on the stage show, so nobody approves something unseen. */
import { useCallback, useState } from "react";
import type { ItemReview, Variation, VariationKey } from "../contract";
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
 * "seen" when a preview finished rendering the variation for this source. The
 * source also changes with the size of the device.
 */
export function sightOf(
  previews: Previews,
  item: string,
  { source }: Pick<ItemReview, "source">,
  { key }: Pick<Variation, "key">,
): "loading" | "seen" | "failed" {
  const found = [...previews.values()].find(
    (preview) =>
      preview.item === item &&
      preview.variation === key &&
      preview.source === source,
  );
  if (!found) return "loading";
  return found.hasRendered ? "seen" : "failed";
}
