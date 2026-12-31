import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type ActionResult,
  type ApprovalPlan,
  PRIVATE_FOLDER,
  type ReviewState,
  type StudioAction,
  type WithdrawalPlan,
} from "../contract";
import {
  type ReviewProject,
  PROOF_PAGE_HEADER,
  RUN_HEADER,
  type StorybookState,
  type StudioProject,
} from "../project";

export type Loaded<T> =
  | { status: "loading" }
  | { status: "ready"; value: T }
  | { status: "failed"; error: string };

/** Until the server answers once. */
const PROJECT_MS = 2000;
const REVIEW_MS = 2000;
/** Short, because an old preview stays on the page until the answer. */
const STORYBOOK_MS = 500;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Null when the server has nothing new. */
export async function getJson(
  path: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const response = await fetch(path, signal && { signal });
  if (response.status === 204) return null;
  const body: unknown = await response.json();
  if (response.ok) return body;
  throw new Error(errorIn(body, response.status));
}

function errorIn(body: unknown, status: number): string {
  return isRecord(body) && typeof body.error === "string"
    ? body.error
    : `The review server returned HTTP ${status}.`;
}

async function sendJson(
  path: string,
  content: unknown,
  headers: Readonly<Record<string, string>> = {},
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(content),
  });
  return { status: response.status, body: await response.json() };
}

/** The answer of the server. Throws when it refuses the request. */
export async function postJson(
  path: string,
  content: unknown,
): Promise<unknown> {
  const { status, body } = await sendJson(path, content);
  if (status === 200) return body;
  throw new Error(errorIn(body, status));
}

export function messageOf(error: unknown): string {
  // fetch reports a stopped server as a TypeError.
  if (error instanceof TypeError)
    return 'The review server does not answer. Run "design-kit review" again.';
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs `refresh` now and then again and again, while the page is visible. The
 * returned function runs it at once.
 */
export function usePolling(
  refresh: (signal: AbortSignal) => Promise<unknown>,
  everyMs: number,
): () => void {
  const again = useRef<() => void>(() => {});
  useEffect(() => {
    const stop = new AbortController();
    let timer = 0;
    let isRunning = false;
    async function run() {
      clearTimeout(timer);
      if (isRunning) return;
      isRunning = true;
      if (document.visibilityState === "visible") await refresh(stop.signal);
      isRunning = false;
      if (!stop.signal.aborted)
        timer = window.setTimeout(() => void run(), everyMs);
    }
    again.current = () => void run();
    document.addEventListener("visibilitychange", again.current, {
      signal: stop.signal,
    });
    void run();
    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, [refresh, everyMs]);
  return useCallback(() => again.current(), []);
}

/** The project of the newest review, so both always belong together. */
export function useProject(state: ReviewState | null): {
  project: ReviewProject | null;
  error: string | null;
} {
  const [studio, setStudio] = useState<StudioProject | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (studio) return;
      try {
        // The studio's own server wrote it.
        setStudio(
          (await getJson(`${PRIVATE_FOLDER}/project`, signal)) as StudioProject,
        );
        setError(null);
      } catch (failure) {
        if (!signal.aborted) setError(messageOf(failure));
      }
    },
    [studio],
  );
  usePolling(load, PROJECT_MS);
  // Most reviews show the same project. It keeps its identity, so nothing that
  // only needs the project renders again.
  const text = state && JSON.stringify(state.project);
  const project = useMemo(
    () =>
      studio && text !== null
        ? { ...studio, ...(JSON.parse(text) as ReviewState["project"]) }
        : null,
    [studio, text],
  );
  return { project, error };
}

/**
 * Whether Storybook runs, and how often it started again. Null until the first
 * answer. `run` has the number shown by the studio.
 */
export function useStorybook(item: RefObject<string | null>): {
  storybook: StorybookState | null;
  run: RefObject<number | null>;
} {
  const [storybook, setStorybook] = useState<StorybookState | null>(null);
  const run = useRef<number | null>(null);
  const [studio] = useState(() => crypto.randomUUID());
  useLayoutEffect(() => {
    run.current = storybook?.run ?? null;
  }, [storybook]);
  const load = useCallback(
    async (signal: AbortSignal) => {
      try {
        const query = new URLSearchParams({ studio });
        if (item.current && document.visibilityState === "visible")
          query.set("item", item.current);
        const next = await getJson(
          `${PRIVATE_FOLDER}/storybook?${query}`,
          signal,
        );
        if (!isStorybook(next)) return;
        setStorybook((before) =>
          before?.run === next.run &&
          before.isStarting === next.isStarting &&
          before.waitingFor?.item === next.waitingFor?.item &&
          before.waitingFor?.file === next.waitingFor?.file
            ? before
            : next,
        );
      } catch {
        // The other requests of the page show why the server does not answer.
      }
    },
    [item, studio],
  );
  usePolling(load, STORYBOOK_MS);
  return { storybook, run };
}

const isStorybook = (value: unknown): value is StorybookState =>
  isRecord(value) &&
  typeof value.run === "number" &&
  typeof value.isStarting === "boolean" &&
  (value.waitingFor === undefined ||
    (isRecord(value.waitingFor) &&
      typeof value.waitingFor.item === "string" &&
      typeof value.waitingFor.file === "string"));

export interface Failure {
  error: string;
  /** Output of a failed command. */
  details?: string;
}

export type Outcome =
  | Extract<ActionResult, { ok: true }>
  /** No state when the server did not answer. */
  | ({
      ok: false;
      state?: ReviewState;
      /** As in `ActionResult`. */
      hasOtherPlan?: boolean;
      /** As in `OldPreviewResult`. */
      isFromOldPreview?: boolean;
      isStale?: boolean;
    } & Failure);

export type Act = (
  action: StudioAction,
  previewRun?: number,
  framePage?: number,
) => Promise<Outcome>;

function isState(value: unknown): value is ReviewState {
  return (
    isRecord(value) &&
    typeof value.revision === "number" &&
    isRecord(value.items) &&
    isRecord(value.project) &&
    Array.isArray(value.decisions)
  );
}

async function post(
  action: StudioAction,
  run: number | null,
  framePage?: number,
): Promise<{
  outcome: Outcome;
  state: ReviewState | null;
}> {
  let body: unknown;
  let status: number;
  try {
    ({ status, body } = await sendJson(`${PRIVATE_FOLDER}/review`, action, {
      ...(run === null ? {} : { [RUN_HEADER]: String(run) }),
      ...(framePage === undefined
        ? {}
        : { [PROOF_PAGE_HEADER]: String(framePage) }),
    }));
  } catch (error) {
    return { outcome: { ok: false, error: messageOf(error) }, state: null };
  }
  const state = isRecord(body) && isState(body.state) ? body.state : null;
  if (isRecord(body) && body.ok === true && state) {
    const item = typeof body.item === "string" ? { item: body.item } : {};
    return { outcome: { ok: true, state, ...item }, state };
  }
  const details =
    isRecord(body) && typeof body.details === "string"
      ? { details: body.details }
      : {};
  return {
    outcome: {
      ok: false,
      error: errorIn(body, status),
      ...details,
      ...(isRecord(body) &&
        body.hasOtherPlan === true && {
          hasOtherPlan: true,
        }),
      ...(isRecord(body) &&
        body.isFromOldPreview === true && { isFromOldPreview: true }),
      ...(isRecord(body) && body.isStale === true && { isStale: true }),
      ...(state && { state }),
    },
    state,
  };
}

/** Runs actions in order, stamping each with the Storybook run at call time. */
export function createActionQueue<T>(
  readRun: () => number | null,
  send: (
    action: StudioAction,
    run: number | null,
    framePage?: number,
  ) => Promise<T>,
): (
  action: StudioAction,
  previewRun?: number,
  framePage?: number,
) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (action, previewRun, framePage) => {
    const atRun = previewRun ?? readRun();
    const answer = last.then(() =>
      framePage === undefined
        ? send(action, atRun)
        : send(action, atRun, framePage),
    );
    // An approval can take a minute, so nothing waits for it.
    if (action.type !== "approve") last = answer;
    return answer;
  };
}

/**
 * The server's review. The page keeps no other copy. An action returns the new
 * state, and the page takes it at once.
 */
export function useReview(run: RefObject<number | null>): {
  state: ReviewState | null;
  error: string | null;
  act: Act;
} {
  const [state, setState] = useState<ReviewState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const revision = useRef<number | null>(null);
  /** Counts finished actions. */
  const finished = useRef(0);
  /** Two quick actions must reach the server in their order. */
  const enqueue = useMemo(
    () => createActionQueue(() => run.current, post),
    [run],
  );
  const take = useCallback((next: ReviewState) => {
    revision.current = next.revision;
    setState(next);
  }, []);
  const load = useCallback(
    async (signal: AbortSignal) => {
      const before = finished.current;
      const query =
        revision.current === null ? "" : `?revision=${revision.current}`;
      try {
        const next = await getJson(`${PRIVATE_FOLDER}/review${query}`, signal);
        // An action has finished since, and its state is newer.
        if (before === finished.current && isState(next)) take(next);
        setError(null);
      } catch (failure) {
        if (!signal.aborted) setError(messageOf(failure));
      }
    },
    [take],
  );
  const refresh = usePolling(load, REVIEW_MS);
  const act = useCallback<Act>(
    async (action, previewRun, framePage) => {
      const { outcome, state: next } = await enqueue(
        action,
        previewRun,
        framePage,
      );
      finished.current += 1;
      // Of two actions at once, the older state can arrive last.
      if (next && next.revision >= (revision.current ?? 0)) take(next);
      else refresh();
      return outcome;
    },
    [take, refresh, enqueue],
  );
  return { state, error, act };
}

/**
 * Prop types of a component, as Storybook reads them from the source. The server
 * answers after a restart that runs. A new run asks again, because another file
 * can have the component now.
 */
export function useProps(
  componentId: string | null,
  run: number,
): Loaded<unknown> {
  const { result } = useAnswer(
    componentId === null
      ? null
      : `${PRIVATE_FOLDER}/props?id=${encodeURIComponent(componentId)}&run=${run}`,
  );
  return result.status === "ready"
    ? {
        status: "ready",
        value: isRecord(result.value) ? (result.value.argTypes ?? {}) : {},
      }
    : result;
}

/** What Approve would do to the app's files. */
export const useApprovalPlan = (itemId: string) =>
  usePlan<ApprovalPlan>("approval", itemId);

/** What Withdraw would do to the app's files. */
export const useWithdrawalPlan = (itemId: string) =>
  usePlan<WithdrawalPlan>("withdrawal", itemId);

function usePlan<T extends WithdrawalPlan>(
  name: "approval" | "withdrawal",
  itemId: string,
): Loaded<T> {
  const { result } = useAnswer(
    `${PRIVATE_FOLDER}/review/${name}?item=${encodeURIComponent(itemId)}`,
  );
  return result.status === "ready"
    ? // The studio's own server wrote it.
      { status: "ready", value: result.value as T }
    : result;
}

function useAnswer(path: string | null): { result: Loaded<unknown> } {
  const [found, setFound] = useState<{
    path: string | null;
    result: Loaded<unknown>;
  }>({ path: null, result: { status: "loading" } });
  useEffect(() => {
    if (path === null) return;
    const stop = new AbortController();
    getJson(path, stop.signal).then(
      (value) => setFound({ path, result: { status: "ready", value } }),
      (error: unknown) => {
        if (stop.signal.aborted) return;
        setFound({
          path,
          result: { status: "failed", error: messageOf(error) },
        });
      },
    );
    return () => stop.abort();
  }, [path]);
  // The answer for the last item must not show for this one.
  return found.path === path ? found : { result: { status: "loading" } };
}
