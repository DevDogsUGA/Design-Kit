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
  CheckIssue,
  ReviewState,
  Variation,
  VariationKey,
} from "../contract";
import type { ReviewItem } from "../items";
import type { DeviceSize, ReviewProject } from "../project";
import type { Act, Failure } from "./data";
import { StoryFrame, type StoryResult } from "./story-frame";

/** Pages that load at the same time. */
const LANES = 4;
/** A story that needs longer stays without a result. */
const LIMIT_MS = 60_000;
/** Frames of one group finish together, so their results travel together. */
const GATHER_MS = 250;
const NO_ARGS = {};

const plain = ({ rule, text, target }: CheckIssue) => [rule, text, target];
function isSame(before: Variation["issues"], next: readonly CheckIssue[]) {
  return (
    before !== null &&
    JSON.stringify(before.map(plain)) === JSON.stringify(next.map(plain))
  );
}

export interface Reports {
  report: (item: string, variation: VariationKey, result: StoryResult) => void;
  failure: Failure | null;
  /** True when a story that axe should check came without its result. */
  isAxeMissing: boolean;
}

/** Sends the results that the server does not have yet. */
export function useReports(act: Act, state: ReviewState | null): Reports {
  const [failure, setFailure] = useState<Failure | null>(null);
  const [isAxeMissing, setAxeMissing] = useState(false);
  const waiting = useRef(new Map<string, Map<VariationKey, CheckIssue[]>>());
  const timer = useRef(0);
  const latest = useRef(state);
  useLayoutEffect(() => {
    latest.current = state;
  }, [state]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const flush = useCallback(async () => {
    timer.current = 0;
    const batches = [...waiting.current];
    waiting.current = new Map();
    for (const [item, found] of batches) {
      // During an approval the files move, so no result says anything. The
      // previews render again when it ends.
      if (latest.current?.approving) return;
      const known = latest.current?.items[item]?.variations ?? [];
      const results = [...found].flatMap(([variation, issues]) => {
        const old = known.find(({ key }) => key === variation);
        return old && !isSame(old.issues, issues)
          ? [{ variation, issues }]
          : [];
      });
      if (results.length === 0) continue;
      const outcome = await act({ type: "report-checks", item, results });
      // The review can change on the way. The server then refuses the results
      // and sends the new state, which says what is still unchecked.
      const isStale =
        !outcome.ok &&
        outcome.state !== undefined &&
        (outcome.state.approving !== null ||
          !results.every(({ variation }) =>
            outcome.state?.items[item]?.variations.some(
              ({ key }) => key === variation,
            ),
          ));
      setFailure(outcome.ok || isStale ? null : outcome);
    }
  }, [act]);
  const report = useCallback<Reports["report"]>(
    (item, variation, { issues, hasAxe }) => {
      if (!hasAxe) setAxeMissing(true);
      const found = waiting.current.get(item) ?? new Map();
      waiting.current.set(item, found.set(variation, issues));
      timer.current ||= window.setTimeout(() => void flush(), GATHER_MS);
    },
    [flush],
  );
  return { report, failure, isAxeMissing };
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
  left: readonly Variation[];
  total: number;
  missed: number;
}

/**
 * Loads variations in frames that nobody sees. One page shows the stories of one
 * device and theme after each other, so a run opens few pages.
 */
export function useCheckRun(
  { storybook, colorSchemes, devices }: ReviewProject,
  report: Reports["report"],
  isPaused: boolean,
): CheckRun & { frames: ReactNode } {
  const [running, setRunning] = useState<Running | null>(null);
  const [missed, setMissed] = useState<CheckRun["missed"]>(null);
  useEffect(() => {
    if (running?.left.length !== 0) return;
    if (running.missed > 0)
      setMissed({ item: running.item.id, count: running.missed });
    setRunning(null);
  }, [running]);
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
  function start(item: ReviewItem, variations: readonly Variation[]) {
    if (running) return;
    setMissed(null);
    const left = variations.filter(({ story }) =>
      item.stories.some(({ slug }) => slug === story),
    );
    setRunning({ item, left, total: left.length, missed: 0 });
  }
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
    // A paused run loads its current stories again.
    frames: running && !isPaused && (
      <CheckFrames>
        {[...lanes].slice(0, LANES).map(([lane, variation]) => (
          <CheckLane
            key={`${running.item.id} ${lane}`}
            storybook={storybook}
            theme={colorSchemes.length > 1 ? variation.theme : null}
            device={devices[variation.device]}
            item={running.item}
            variation={variation}
            onResult={(result) => {
              report(running.item.id, variation.key, result);
              settle(variation.key, false);
            }}
            onMiss={() => settle(variation.key, true)}
          />
        ))}
      </CheckFrames>
    ),
  };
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
