/** Moves the reviewer from one group of variations to the next. */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { BUILT, formatAddress, type View } from "../address";
import type { ReviewState, Variation, VariationKey } from "../contract";
import type { ReviewItem } from "../items";
import { flaggedVariations } from "../places";
import { useAction, useStudio } from "./context";
import type { Failure } from "./data";
import { isWorkspaceCovered } from "./drawer";
import { type Group, type GroupSize, nextGroup, variationsIn } from "./groups";
import {
  type Picked,
  previewsOf,
  type Previews,
  settlePicks,
  sightOf,
} from "./previews";
import { marksToTakeBack, type OldCode } from "./reports";
import { isTyping } from "./shortcuts";
import { firstOpenStep, isCovered } from "./status";
import { currentAddress, navigate } from "./use-address";

export interface VariationReview {
  /** The variations on screen. */
  shown: Variation[];
  /** Those of them that A approves, because their previews have rendered. */
  approvable: Variation[];
  /** Pending ones whose preview still loads. Approve waits for them. */
  loading: Variation[];
  /** Pending ones whose preview shows an error, so they get no approval. */
  failed: Variation[];
  isSeen: (variation: Variation) => boolean;
  /** Waits for a blocking comment, so no button approves it. */
  isFlagged: (variation: Variation) => boolean;
  /** How many variations of the item are approved. */
  approved: number;
  /** The item is approved, so nothing can be taken back. */
  isCovered: boolean;
  /** Not approved, and without a blocking comment. */
  pending: Variation[];
  isRunning: boolean;
  failure: Failure | null;
  /** Shows a variation, and approves it when its preview has rendered. */
  pick: (variation: Variation) => void;
  /** Picked, and still loading. */
  isWaiting: (variation: Variation) => boolean;
  mark: (variations: readonly Variation[], isApproved: boolean) => void;
  approveNext: () => void;
  /** Null when nothing else is pending. */
  next: (() => void) | null;
  undo: () => void;
}

const sizeOf = ({ stories, devices, themes }: View): GroupSize => ({
  stories: Math.max(1, stories.length),
  devices,
  themes,
});

function keepOrAdd<T>(list: readonly [T, ...T[]], value: T): [T, ...T[]] {
  if (list.length === 1) return [value];
  return list.includes(value) ? [...list] : [...list, value];
}

/** Null unless the variations step of this item has something to review. */
export function useVariationReview(
  view: View,
  state: ReviewState | null,
  allPreviews: Previews,
  /** A panel can hide the previews. */
  cover: { isOn: boolean; close: () => void },
): {
  current: VariationReview | null;
  /**
   * Takes back the marks that this page sent just before an edit of the item, or
   * before a restart of Storybook, because they can be about old code. The
   * answer has the items that lost a mark.
   */
  takeBackMarks: (because: OldCode) => Promise<readonly string[]>;
} {
  const { project, storybook, links, act } = useStudio();
  const previews = previewsOf(allPreviews, storybook.run);
  const { run, isRunning, failure } = useAction();
  /** The item of the last action. Its error says nothing about another one. */
  const [marked, setMarked] = useState<string | null>(null);
  /** Clicks on cells whose previews did not show yet. */
  const [picks, setPicks] = useState<readonly Picked[]>([]);
  /** Why a click approved nothing, and where that was. */
  const [dropped, setDropped] = useState<(Failure & { at: string }) | null>(
    null,
  );
  const { item } = view;
  const review = item ? state?.items[item.id] : undefined;
  const variations = review?.variations ?? [];
  const flagged = flaggedVariations(
    item?.id ?? "",
    { variations },
    state?.comments ?? [],
  );
  const hasApproval = review !== undefined && isCovered(review);
  const isOpen =
    view.area === "review" &&
    view.step === "variations" &&
    variations.length > 0;

  /**
   * How much the reviewer wants to see at once. The last group can be smaller,
   * and the next item then starts with the full size again.
   */
  const size = useRef(sizeOf(view));
  /** The address that `open` wrote. Another one is the reviewer's choice. */
  const opened = useRef<string | null>(null);
  const address = item && formatAddress({ ...view, item }, project);

  function open(target: ReviewItem, group: Group, how: "push" | "replace") {
    const to = formatAddress(
      { area: "review", step: "variations", item: target, ...group },
      project,
    );
    opened.current = to;
    navigate(to, how);
  }
  useLayoutEffect(() => {
    if (!isOpen || !item) return;
    if (view.namesStory) {
      if (address !== opened.current) size.current = sizeOf(view);
      return;
    }
    // The step opens at the first variation that is not approved.
    size.current = { ...sizeOf(view), stories: 1 };
    const { stories, devices, themes } = view;
    const first = nextGroup(variations, [], size.current, flagged);
    open(item, first ?? { stories, devices, themes }, "replace");
  });

  // A design is not a variation of the item.
  const shown =
    isOpen && view.designs.includes(BUILT)
      ? variationsIn({ variations }, view)
      : [];
  const sight = (variation: Variation) =>
    item && review ? sightOf(previews, item.id, review, variation) : "loading";
  const isPending = ({ key, isApproved }: Variation) =>
    !isApproved && !flagged.has(key);
  const unapproved = shown.filter(isPending);
  const approvable = unapproved.filter(
    (variation) => sight(variation) === "seen",
  );
  const loading = unapproved.filter(
    (variation) => sight(variation) === "loading",
  );
  const failed = unapproved.filter(
    (variation) => sight(variation) === "failed",
  );

  const sent = useRef<{ item: string; key: VariationKey; at: number }[]>([]);
  async function takeBackMarks(because: OldCode) {
    const late = marksToTakeBack(sent.current, because);
    sent.current = sent.current.filter((mark) => !late.includes(mark));
    const taken: string[] = [];
    for (const id of new Set(late.map((mark) => mark.item))) {
      const source = state?.items[id]?.source;
      if (source === undefined) continue;
      // Not the source of the mark. A mark of an older source would come back
      // with that source, and this writes over it.
      const outcome = await act({
        type: "mark-variations",
        item: id,
        source,
        variations: late
          .filter((mark) => mark.item === id)
          .map(({ key }) => key),
        isApproved: false,
      });
      if (outcome.ok) taken.push(id);
    }
    return taken;
  }
  async function mark(changing: readonly Variation[], isApproved: boolean) {
    const changed = changing.filter(
      (variation) =>
        variation.isApproved !== isApproved &&
        (!isApproved || (isPending(variation) && sight(variation) === "seen")),
    );
    if (!item || !review || changed.length === 0) return null;
    setMarked(item.id);
    setDropped(null);
    if (isApproved)
      sent.current.push(
        ...changed.map(({ key }) => ({ item: item.id, key, at: Date.now() })),
      );
    const keys = new Set(changed.map(({ key }) => key));
    const pages = [...previews.values()].flatMap((preview) =>
      preview.item === item.id && keys.has(preview.variation)
        ? (preview.framePage ?? [])
        : [],
    );
    return run(
      {
        type: "mark-variations",
        item: item.id,
        source: review.source,
        variations: changed.map(({ key }) => key),
        isApproved,
      },
      // The previews that the reviewer saw are of this one.
      storybook.run,
      isApproved && pages.length > 0 ? Math.min(...pages) : undefined,
    );
  }
  function next() {
    const group = nextGroup(variations, shown, size.current, flagged);
    if (item && group) open(item, group, "push");
  }
  async function approveNext() {
    if (!item || isRunning || loading.length > 0) return;
    const from = currentAddress();
    const outcome = await mark(shown, true);
    // The reviewer can open something else before the answer comes.
    if (!outcome?.ok || currentAddress() !== from) return;
    const now = outcome.state.items[item.id];
    if (!now) return;
    const following = nextGroup(
      now.variations,
      shown,
      size.current,
      flaggedVariations(item.id, now, outcome.state.comments),
    );
    if (following) {
      open(item, following, "push");
      return;
    }
    const step = firstOpenStep(now);
    // The variations that are left wait for comments.
    const to = step === "variations" ? "comments" : step;
    navigate(links.review(item, to), "push");
  }
  function pick(variation: Variation) {
    if (!item || !review) return;
    const { code, source } = review;
    setDropped(null);
    cover.close();
    if (isPending(variation))
      setPicks((before) => [
        ...before.filter(({ key }) => key !== variation.key),
        { item: item.id, key: variation.key, code, source, run: storybook.run },
      ]);
    if (shown.includes(variation)) return;
    navigate(
      formatAddress(
        {
          ...view,
          item,
          stories: [variation.story],
          devices: keepOrAdd(view.devices, variation.device),
          themes: keepOrAdd(view.themes, variation.theme),
        },
        project,
      ),
      "replace",
    );
  }
  useEffect(() => {
    if (picks.length === 0) return;
    if (!isOpen || !item || !review) {
      setPicks([]);
      return;
    }
    const { waiting, ready, reason } = settlePicks({
      ...{ picks, item, review, shown },
      previews: cover.isOn ? new Map() : previews,
      run: storybook.run,
    });
    if (waiting.length === picks.length) return;
    setPicks(waiting);
    void mark(ready, true);
    if (reason !== null) setDropped({ error: reason, at: currentAddress() });
  });
  function undo() {
    if (!hasApproval) void mark(shown, false);
  }

  const press = useRef<(event: KeyboardEvent) => void>(() => {});
  useLayoutEffect(() => {
    press.current = (event) => {
      if (!isOpen || event.defaultPrevented || event.repeat) return;
      if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey)
        return;
      if (isTyping(event) || isWorkspaceCovered()) return;
      const action = {
        ArrowRight: next,
        a: () => void approveNext(),
        u: undo,
      }[event.key];
      if (!action) return;
      event.preventDefault();
      action();
    };
  });
  useEffect(() => {
    const listen = (event: KeyboardEvent) => press.current(event);
    window.addEventListener("keydown", listen);
    return () => window.removeEventListener("keydown", listen);
  }, []);

  if (!isOpen) return { current: null, takeBackMarks };
  const keys = new Set(shown.map(({ key }) => key));
  const pending = variations.filter(isPending);
  const current: VariationReview = {
    ...{ shown, approvable, loading, failed, pending, isRunning, pick, undo },
    isSeen: (variation) => sight(variation) === "seen",
    isFlagged: ({ key, isApproved }) => !isApproved && flagged.has(key),
    approved: variations.filter(({ isApproved }) => isApproved).length,
    isWaiting: ({ key }) =>
      picks.some((other) => other.key === key && other.run === storybook.run),
    failure:
      dropped?.at === currentAddress()
        ? dropped
        : marked === item?.id
          ? failure
          : null,
    isCovered: hasApproval,
    mark: (changing, isApproved) => void mark(changing, isApproved),
    approveNext: () => void approveNext(),
    next: pending.some(({ key }) => !keys.has(key)) ? next : null,
  };
  return { current, takeBackMarks };
}
