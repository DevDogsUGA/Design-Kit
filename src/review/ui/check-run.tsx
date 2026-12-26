/** Collects what Storybook found, and loads the variations nobody opened. */
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { ColorScheme } from "../../theme/types";
import type {
  ItemReview,
  ReviewState,
  Variation,
  VariationKey,
} from "../contract";
import type { ReviewItem } from "../items";
import type { DeviceSize, ReviewProject } from "../project";
import type { Act, Failure } from "./data";
import { createReportQueue, type Report } from "./reports";
import { StoryFrame, type StoryResult } from "./story-frame";

/** Pages that load at the same time. */
const LANES = 4;
/** A story that needs longer stays without a result. */
const LIMIT_MS = 60_000;
const NO_ARGS = {};

export interface Reports {
  report: (found: Report & { result: StoryResult }) => void;
  failure: Failure | null;
  /** True when the Storybook has no accessibility addon. */
  isAxeMissing: boolean;
  /** Finished variations that stay unchecked, because axe sent no report. */
  withoutAxe: (item: string, review: ItemReview) => Variation[];
}

/** Sends the results that the server does not have yet. */
export function useReports(act: Act, state: ReviewState | null): Reports {
  const [failure, setFailure] = useState<Failure | null>(null);
  const [isAxeMissing, setAxeMissing] = useState(false);
  /** The source of the last render without a report, by item and variation. */
  const [silent, setSilent] = useState<Readonly<Record<string, string>>>({});
  const [queue] = useState(() => createReportQueue(act, setFailure));
  useLayoutEffect(() => queue.update(state), [queue, state]);
  useEffect(() => queue.stop, [queue]);
  const report = useCallback<Reports["report"]>(
    (found) => {
      const { item, variation, result } = found;
      if (result.axe === "silent") {
        const name = `${item} ${variation}`;
        setSilent((before) => ({ ...before, [name]: result.source }));
        return;
      }
      if (result.axe === "missing") setAxeMissing(true);
      queue.add(found);
    },
    [queue],
  );
  return {
    ...{ report, failure, isAxeMissing },
    withoutAxe: (item, { source, variations }) =>
      variations.filter(
        ({ key, issues }) =>
          issues === null && silent[`${item} ${key}`] === source,
      ),
  };
}

export interface CheckRun {
  /** Null while nothing runs. */
  progress: { item: string; done: number; total: number } | null;
  /** Variations of the last run that gave no result in time. */
  missed: { item: string; count: number } | null;
  start: (item: ReviewItem, variations: readonly Variation[]) => void;
}

interface Running {
  item: ReviewItem;
  /** The source that the results so far are about. */
  source: string | null;
  left: readonly Variation[];
  total: number;
  missed: number;
}

/**
 * Loads variations in frames that nobody sees. One page shows the stories of one
 * device and theme after each other, so a run opens few pages.
 */
export function useCheckRun(
  { storybook, colorSchemes, devices, items }: ReviewProject,
  state: ReviewState | null,
  report: Reports["report"],
): CheckRun & { frames: ReactNode } {
  const [running, setRunning] = useState<Running | null>(null);
  const [missed, setMissed] = useState<CheckRun["missed"]>(null);
  useEffect(() => {
    if (running?.left.length !== 0) return;
    if (running.missed > 0)
      setMissed({ item: running.item.id, count: running.missed });
    setRunning(null);
  }, [running]);
  const review = running ? state?.items[running.item.id] : undefined;
  useEffect(() => {
    if (!running || !state) return;
    // An approved draft can have a new id, and its checks came before that.
    if (!review) setRunning(null);
    // The server dropped every result of the old source.
    else if (review.source !== running.source)
      setRunning(startOf(running.item, review.source, review.variations));
  }, [running, review, state]);
  function settle(key: VariationKey, isMissed: boolean) {
    setRunning(
      (before) =>
        before && {
          ...before,
          left: before.left.filter((variation) => variation.key !== key),
          missed: before.missed + Number(isMissed),
        },
    );
  }
  const sourceOf = ({ id }: ReviewItem) => state?.items[id]?.source ?? null;
  function start(item: ReviewItem, variations: readonly Variation[]) {
    if (running) return;
    setMissed(null);
    setRunning(startOf(item, sourceOf(item), variations));
  }
  /** Puts a variation back whose result could not be saved. */
  function resume(item: ReviewItem, variation: Variation) {
    setRunning((before) => {
      if (!before) return startOf(item, sourceOf(item), [variation]);
      const isKnown = before.left.some(({ key }) => key === variation.key);
      if (before.item.id !== item.id || isKnown) return before;
      const left = [...before.left, variation];
      return { ...before, left, total: Math.max(before.total, left.length) };
    });
  }
  /** A result can come back after a render with a newer state. */
  const latest = useRef(resume);
  useLayoutEffect(() => {
    latest.current = resume;
  });
  const item =
    items.find(({ id }) => id === running?.item.id) ?? running?.item ?? null;
  const lanes = new Map<string, Variation>();
  for (const variation of running?.left ?? []) {
    const lane = `${variation.device} ${variation.theme}`;
    if (!lanes.has(lane)) lanes.set(lane, variation);
  }
  return {
    start,
    missed,
    progress: running && {
      item: running.item.id,
      done: running.total - running.left.length,
      total: running.total,
    },
    // The files move during an approval. The run then loads its stories again.
    frames: item && !state?.approving && (
      <CheckFrames>
        {[...lanes].slice(0, LANES).map(([lane, variation]) => (
          <CheckLane
            key={`${item.id} ${lane}`}
            storybook={storybook}
            theme={colorSchemes.length > 1 ? variation.theme : null}
            device={devices[variation.device]}
            item={item}
            source={review?.source ?? null}
            variation={variation}
            onResult={(result) => {
              report({
                item: item.id,
                variation: variation.key,
                result,
                again: () => latest.current(item, variation),
              });
              settle(variation.key, false);
            }}
            onMiss={() => settle(variation.key, true)}
          />
        ))}
      </CheckFrames>
    ),
  };
}

function startOf(
  item: ReviewItem,
  source: string | null,
  left: readonly Variation[],
): Running {
  return { item, source, left, total: left.length, missed: 0 };
}

/** A play function can move the focus into its page. The user gets it back. */
function CheckFrames({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let last = document.activeElement;
    const remember = ({ target }: FocusEvent) => {
      if (target instanceof Element && !box.current?.contains(target))
        last = target;
    };
    const giveBack = () =>
      setTimeout(() => {
        if (!box.current?.contains(document.activeElement)) return;
        if (last instanceof HTMLElement && last !== document.body) last.focus();
        else window.focus();
      });
    document.addEventListener("focusin", remember);
    window.addEventListener("blur", giveBack);
    return () => {
      document.removeEventListener("focusin", remember);
      window.removeEventListener("blur", giveBack);
    };
  }, []);
  return (
    <div ref={box} className="checkFrames" aria-hidden="true">
      {children}
    </div>
  );
}

function CheckLane({
  item,
  variation,
  onResult,
  onMiss,
  ...frame
}: {
  storybook: string;
  theme: ColorScheme | null;
  device: DeviceSize;
  source: string | null;
  item: ReviewItem;
  variation: Variation;
  onResult: (result: StoryResult) => void;
  onMiss: () => void;
}) {
  /** A page that hangs is replaced, so the next story can still load. */
  const [page, setPage] = useState(0);
  const latest = useRef(onMiss);
  useLayoutEffect(() => {
    latest.current = onMiss;
  });
  useEffect(() => {
    const timer = setTimeout(() => {
      setPage((before) => before + 1);
      latest.current();
    }, LIMIT_MS);
    return () => clearTimeout(timer);
  }, [variation.key]);
  const story = item.stories.find(({ slug }) => slug === variation.story);
  if (!story) return null;
  return (
    <StoryFrame
      {...frame}
      key={page}
      isHidden
      needsCheck
      storyId={story.id}
      viewMode={item.kind === "docs" ? "docs" : "story"}
      title="Automated checks"
      args={NO_ARGS}
      onResult={(result) => {
        if (result.storyId === story.id) onResult(result);
      }}
    />
  );
}
