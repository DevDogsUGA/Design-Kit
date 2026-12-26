import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ActionResult,
  ApprovalPlan,
  ReviewAction,
  ReviewState,
} from "../contract";
import type { ReviewProject } from "../project";

export type Loaded<T> =
  | { status: "loading" }
  | { status: "ready"; value: T }
  | { status: "failed"; error: string };

const PROJECT_MS = 4000;
const REVIEW_MS = 2000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Null when the server has nothing new. */
async function getJson(path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(path, { signal });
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

function messageOf(error: unknown): string {
  // fetch reports a stopped server as a TypeError.
  if (error instanceof TypeError)
    return 'The review server does not answer. Run "design-kit review" again.';
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs `refresh` now and then again and again, while the page is visible. The
 * returned function runs it at once.
 */
function usePolling(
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

/**
 * The project, which this studio's own server wrote. New stories appear by
 * themselves. A failed refresh keeps the old list and returns its error.
 */
export function useProject(): {
  project: ReviewProject | null;
  error: string | null;
  /** Resolves with the new list, or with null after an error. */
  refresh: () => Promise<ReviewProject | null>;
} {
  const [project, setProject] = useState<ReviewProject | null>(null);
  const [error, setError] = useState<string | null>(null);
  const last = useRef("");
  /** Numbers of the newest request, and of the one whose answer shows. */
  const started = useRef(0);
  const taken = useRef(0);
  const load = useCallback(async (signal: AbortSignal) => {
    // The studio's own server wrote it.
    let found: ReviewProject | null = null;
    started.current += 1;
    const number = started.current;
    try {
      const value = await getJson("/api/project", signal);
      found = value as ReviewProject;
      if (number < taken.current) return found;
      taken.current = number;
      const text = JSON.stringify(value);
      // The same list keeps its identity, so nothing renders again.
      if (text !== last.current) setProject(found);
      last.current = text;
      setError(null);
    } catch (failure) {
      if (!signal.aborted) setError(messageOf(failure));
    }
    return found;
  }, []);
  usePolling(load, PROJECT_MS);
  const refresh = useCallback(() => load(new AbortController().signal), [load]);
  return { project, error, refresh };
}

export interface Failure {
  error: string;
  /** Output of a failed command. */
  details?: string;
}

export type Outcome =
  | Extract<ActionResult, { ok: true }>
  /** No state when the server did not answer. */
  | ({ ok: false; state?: ReviewState } & Failure);

export type Act = (action: ReviewAction) => Promise<Outcome>;

function isState(value: unknown): value is ReviewState {
  return (
    isRecord(value) &&
    typeof value.revision === "number" &&
    isRecord(value.items) &&
    Array.isArray(value.decisions)
  );
}

async function post(action: ReviewAction): Promise<{
  outcome: Outcome;
  state: ReviewState | null;
}> {
  let body: unknown;
  let status: number;
  try {
    const response = await fetch("/api/review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(action),
    });
    ({ status } = response);
    body = await response.json();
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
      ...(state && { state }),
    },
    state,
  };
}

/** The item of a refused action that has changed since the action's source. */
export function changedItem(
  action: ReviewAction,
  outcome: Outcome,
): string | null {
  if (outcome.ok || !("source" in action)) return null;
  const now = outcome.state?.items[action.item];
  return now && now.source !== action.source ? action.item : null;
}

/**
 * The server's review. The page keeps no other copy. An action returns the new
 * state, and the page takes it at once.
 */
export function useReview(): {
  state: ReviewState | null;
  error: string | null;
  act: Act;
  reloads: Readonly<Record<string, number>>;
  reload: (item: string) => void;
} {
  const [state, setState] = useState<ReviewState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloads, setReloads] = useState<Readonly<Record<string, number>>>({});
  const reload = useCallback(
    (item: string) =>
      setReloads((before) => ({ ...before, [item]: (before[item] ?? 0) + 1 })),
    [],
  );
  const revision = useRef<number | null>(null);
  /** Counts finished actions. */
  const finished = useRef(0);
  /** Two quick actions must reach the server in their order. */
  const last = useRef<Promise<unknown>>(Promise.resolve());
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
        const next = await getJson(`/api/review${query}`, signal);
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
    async (action) => {
      // An approval can take a minute, so nothing waits for it.
      const answer =
        action.type === "approve"
          ? post(action)
          : last.current.then(() => post(action));
      if (action.type !== "approve") last.current = answer;
      const { outcome, state: next } = await answer;
      finished.current += 1;
      // Of two actions at once, the older state can arrive last.
      if (next && next.revision >= (revision.current ?? 0)) take(next);
      else refresh();
      // The reviewer acted on something that has changed. The previews must
      // show the new code before the next click. `useReports` loads the
      // previews behind its own actions.
      const changed = changedItem(action, outcome);
      if (action.type !== "report-checks" && changed !== null) reload(changed);
      return outcome;
    },
    [take, refresh, reload],
  );
  return { state, error, act, reloads, reload };
}

/** Prop types of a component, as Storybook reads them from the source. */
export function useProps(componentId: string | null): Loaded<unknown> {
  const { result } = useAnswer(
    componentId === null
      ? null
      : `/api/props?id=${encodeURIComponent(componentId)}`,
  );
  return result.status === "ready"
    ? {
        status: "ready",
        value: isRecord(result.value) ? (result.value.argTypes ?? {}) : {},
      }
    : result;
}

/** What Approve would do to the app's files. */
export function useApprovalPlan(itemId: string): Loaded<ApprovalPlan> {
  const { result } = useAnswer(
    `/api/review/approval?item=${encodeURIComponent(itemId)}`,
  );
  return result.status === "ready"
    ? // The studio's own server wrote it.
      { status: "ready", value: result.value as ApprovalPlan }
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
