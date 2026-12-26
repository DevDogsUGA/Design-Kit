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
import { type Act, changedItem, type Failure } from "./data";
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

/** What a preview found in one variation. */
interface Report {
  item: string;
  variation: VariationKey;
  result: StoryResult;
  /** Loads the variation again when its result could not be saved. */
  again: () => void;
}

export interface Reports {
  report: (report: Report) => void;
  failure: Failure | null;
  /** True when a story that axe should check came without its result. */
  isAxeMissing: boolean;
}

/** Results about one source of one item. The server takes them together. */
interface Batch {
  item: string;
  source: string;
  found: Map<VariationKey, Report>;
}

/** Sends the results that the server does not have yet. */
export function useReports(act: Act, state: ReviewState | null): Reports {
  const [failure, setFailure] = useState<Failure | null>(null);
  const [isAxeMissing, setAxeMissing] = useState(false);
  const waiting = useRef(new Map<string, Batch>());
  /**
   * Reports from the time of an approval. The files move, so a result can be
   * wrong. Their previews load again when it ends.
   */
  const paused = useRef<Report[]>([]);
  const timer = useRef(0);
  const latest = useRef(state);
  const resume = useCallback(() => {
    const now = latest.current;
    if (!now || now.approving) return;
    const reports = paused.current;
    paused.current = [];
    // A draft can have a new id now. Its previews are new too.
    for (const { item, again } of reports) if (now.items[item]) again();
  }, []);
  useLayoutEffect(() => {
    latest.current = state;
    resume();
  }, [state, resume]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const flush = useCallback(async () => {
    timer.current = 0;
    const batches = [...waiting.current.values()];
    waiting.current = new Map();
    for (const { item, source, found } of batches) {
      const reports = [...found.values()];
      if (latest.current?.approving) {
        paused.current.push(...reports);
        continue;
      }
      const review = latest.current?.items[item];
      // The code changed since, and its previews render again.
      if (review?.source !== source) continue;
      const fresh = reports.filter(({ variation, result }) => {
        const old = review.variations.find(({ key }) => key === variation);
        return old && !isSame(old.issues, result.issues);
      });
      if (fresh.length === 0) continue;
      const action = {
        type: "report-checks",
        ...{ item, source },
        results: fresh.map(({ variation, result: { issues } }) => ({
          variation,
          issues,
        })),
      } as const;
      const outcome = await act(action);
      if (outcome.ok) setFailure(null);
      else if (outcome.state?.approving) {
        paused.current.push(...fresh);
        // The approval can end before this answer comes.
        if ((latest.current?.revision ?? 0) > outcome.state.revision) resume();
      } else if (changedItem(action, outcome) !== null)
        for (const { again } of fresh) again();
      else setFailure(outcome);
    }
  }, [act, resume]);
  const report = useCallback<Reports["report"]>(
    (found) => {
      const { item, variation, result } = found;
      if (!result.hasAxe) setAxeMissing(true);
      const key = `${item} ${result.source}`;
      const batch = waiting.current.get(key) ?? {
        ...{ item, source: result.source },
        found: new Map(),
      };
      batch.found.set(variation, found);
      waiting.current.set(key, batch);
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
