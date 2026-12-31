/** Collects what Storybook found, and loads the variations nobody opened. */
import {
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { ColorScheme } from "../../theme/types";
import type { ReviewState, Variation, VariationKey } from "../contract";
import type { ReviewItem } from "../items";
import type { DeviceSize, ReviewProject, StorybookState } from "../project";
import type { Act, Failure } from "./data";
import {
  type AskedCheck,
  createReportQueue,
  type Report,
  type ReportQueue,
} from "./reports";
import { findAfterMove } from "./status";
import { StoryFrame, type StoryResult } from "./story-frame";

/** Pages that load at the same time. */
const LANES = 4;
/** A story that needs longer stays without a result. */
const LIMIT_MS = 60_000;
const NO_ARGS = {};

export interface Reports {
  report: (found: Report & { result: StoryResult }) => void;
  /** Sends what waits. Returns why a result is not saved. */
  flush: () => Promise<Failure | null>;
  failure: Failure | null;
  /** True when the Storybook has no accessibility addon. */
  isAxeMissing: boolean;
}

/** Collects the results, and runs the checks that nobody opened. */
export function useChecks(
  project: ReviewProject,
  act: Act,
  state: ReviewState | null,
  storybook: StorybookState,
): { reports: Reports; checks: CheckRun; frames: ReactNode } {
  const [failure, setFailure] = useState<Failure | null>(null);
  const [isAxeMissing, setAxeMissing] = useState(false);
  /** Checks to run again when no other check and no approval runs. */
  const [asked, setAsked] = useState<readonly AskedCheck[]>([]);
  const [queue] = useState(() =>
    createReportQueue(act, {
      onFailure: setFailure,
      onUnsaved: (reports) => setAsked((before) => [...before, ...reports]),
    }),
  );
  useLayoutEffect(() => {
    if (state) queue.update(state);
  }, [queue, state]);
  const { run, isStarting } = storybook;
  useLayoutEffect(() => {
    if (!isStarting) queue.updateRun(run);
  }, [queue, run, isStarting]);
  useEffect(() => queue.stop, [queue]);
  const [actions] = useState(() => ({
    report(found: Report & { result: StoryResult }) {
      if (found.result.isAxeMissing) setAxeMissing(true);
      queue.add(found);
    },
    flush: () => queue.flush(),
  }));
  const { frames, ...checks } = useCheckRun(
    project,
    state,
    storybook,
    { ...actions, begin: queue.begin, skip: queue.skip },
    { list: asked, set: setAsked },
  );
  return {
    reports: { ...actions, failure, isAxeMissing },
    ...{ checks, frames },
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
  /** The code that the results so far are about. */
  code: string | null;
  left: readonly Variation[];
  /**
   * What the reviewer asked for. The rest runs again because its result could not
   * be saved, so it clears no failed play function.
   */
  asked: readonly VariationKey[];
  total: number;
  missed: number;
}

/**
 * Loads variations in frames that nobody sees. One page shows the stories of one
 * device and theme after each other, so a run opens few pages.
 */
function useCheckRun(
  { storybook, colorSchemes, devices, items }: ReviewProject,
  state: ReviewState | null,
  { run: storybookRun, isStarting }: StorybookState,
  {
    report,
    flush,
    begin,
    skip,
  }: Pick<Reports, "report" | "flush"> & Pick<ReportQueue, "begin" | "skip">,
  asked: {
    list: readonly AskedCheck[];
    set: Dispatch<SetStateAction<readonly AskedCheck[]>>;
  },
): CheckRun & { frames: ReactNode } {
  const [running, setRunning] = useState<Running | null>(null);
  const latest = useRef(running);
  useLayoutEffect(() => {
    latest.current = running;
  });
  const [missed, setMissed] = useState<CheckRun["missed"]>(null);
  useEffect(() => {
    if (running?.left.length !== 0) return;
    // Until the results are saved, the panel would say "not checked".
    void flush().then(() => {
      if (latest.current !== running) return;
      if (running.missed > 0)
        setMissed({ item: running.item.id, count: running.missed });
      setRunning(null);
    });
  }, [running, flush]);
  const review = running ? state?.items[running.item.id] : undefined;
  useEffect(() => {
    if (!running || !state) return;
    // An approved draft can have a new id, and its checks came before that.
    if (!review) setRunning(null);
    // The server dropped every result of the old code.
    else if (review.code !== running.code)
      setRunning({
        ...startOf(running.item, review.code, review.variations),
        asked: running.asked,
      });
  }, [running, review, state]);
  useEffect(() => {
    // All that is left has to run again, so the run starts from its beginning.
    const isAskedAgain = ({ key }: Variation) =>
      asked.list.some(
        ({ item, variation }) =>
          item.id === running?.item.id && variation === key,
      );
    if (running && running.left.length > 0 && running.left.every(isAskedAgain))
      setRunning(null);
  }, [running, asked.list]);
  useEffect(() => {
    const [first] = asked.list;
    if (running || !first || !state || state.approving) return;
    const isSame = ({ item }: AskedCheck) => item.id === first.item.id;
    asked.set((before) => before.filter((other) => !isSame(other)));
    const item = findAfterMove(first.item, items);
    const now = item && state.items[item.id];
    if (!now) return;
    const again = asked.list.filter(isSame);
    const keysOf = (list: readonly AskedCheck[]) =>
      list.map(({ variation }) => variation);
    const keys = keysOf(again);
    run(
      item,
      now.variations.filter(({ key }) => keys.includes(key)),
      keysOf(again.filter(({ isAsked }) => isAsked)),
    );
  });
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
  function run(
    item: ReviewItem,
    variations: readonly Variation[],
    asked: readonly VariationKey[],
  ) {
    if (running) return;
    setMissed(null);
    const code = state?.items[item.id]?.code ?? null;
    setRunning({ ...startOf(item, code, variations), asked });
  }
  const item =
    items.find(({ id }) => id === running?.item.id) ?? running?.item ?? null;
  const lanes = new Map<string, Variation>();
  for (const variation of running?.left ?? []) {
    const lane = `${variation.device} ${variation.theme}`;
    if (!lanes.has(lane)) lanes.set(lane, variation);
  }
  return {
    start(item, variations) {
      if (running) return;
      const keys = variations.map(({ key }) => key);
      begin(item, keys);
      run(item, variations, keys);
    },
    missed,
    progress: running && {
      item: running.item.id,
      done: running.total - running.left.length,
      total: running.total,
    },
    // The files move during an approval, and Storybook can start again. The run
    // then loads its stories again.
    frames: item && !state?.approving && !isStarting && (
      <CheckFrames>
        {[...lanes].slice(0, LANES).map(([lane, variation]) => (
          <CheckLane
            key={`${storybookRun} ${item.id} ${lane}`}
            storybook={storybook}
            theme={variation.theme}
            hasThemes={colorSchemes.length > 1}
            device={devices[variation.device]}
            item={item}
            code={review?.code ?? null}
            variation={variation}
            onResult={(result) => {
              report({
                ...{ item, variation: variation.key, result, run: result.run },
                isAsked: running?.asked.includes(variation.key),
              });
              settle(variation.key, false);
            }}
            onMiss={() => {
              skip(item, variation.key);
              settle(variation.key, true);
            }}
          />
        ))}
      </CheckFrames>
    ),
  };
}

function startOf(
  item: ReviewItem,
  code: string | null,
  left: readonly Variation[],
): Omit<Running, "asked"> {
  return { item, code, left, total: left.length, missed: 0 };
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
  theme: ColorScheme;
  hasThemes: boolean;
  device: DeviceSize;
  code: string | null;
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
