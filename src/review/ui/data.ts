import { useEffect, useState } from "react";
import type { ReviewProject } from "../project";

export type Loaded<T> =
  | { status: "loading" }
  | { status: "ready"; value: T }
  | { status: "failed"; error: string };

const REFRESH_MS = 4000;

async function getJson(path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(path, { signal });
  const body: unknown = await response.json();
  if (response.ok) return body;
  throw new Error(
    typeof body === "object" && body !== null && "error" in body
      ? String(body.error)
      : `The review server returned HTTP ${response.status}.`,
  );
}

function messageOf(error: unknown): string {
  // fetch reports a stopped server as a TypeError.
  if (error instanceof TypeError)
    return 'The review server does not answer. Run "design-kit review" again.';
  return error instanceof Error ? error.message : String(error);
}

/**
 * The project, which this studio's own server wrote. It is asked for again while
 * the page is visible, so new stories appear. A failed refresh keeps the old
 * list and returns its error.
 */
export function useProject(): {
  project: ReviewProject | null;
  error: string | null;
} {
  const [project, setProject] = useState<ReviewProject | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    let last = "";
    let timer = 0;
    async function refresh() {
      clearTimeout(timer);
      if (document.visibilityState === "visible") {
        try {
          const value = await getJson("/api/project", stop.signal);
          const text = JSON.stringify(value);
          // The same list keeps its identity, so nothing renders again.
          if (text !== last) setProject(value as ReviewProject);
          last = text;
          setError(null);
        } catch (failure) {
          if (stop.signal.aborted) return;
          setError(messageOf(failure));
        }
      }
      if (!stop.signal.aborted)
        timer = window.setTimeout(() => void refresh(), REFRESH_MS);
    }
    void refresh();
    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, []);
  return { project, error };
}

/** Prop types of a component, as Storybook reads them from the source. */
export function useProps(itemId: string | null): Loaded<unknown> {
  const [found, setFound] = useState<{
    itemId: string | null;
    result: Loaded<unknown>;
  }>({ itemId: null, result: { status: "loading" } });
  useEffect(() => {
    if (itemId === null) return;
    const stop = new AbortController();
    getJson(`/api/props?id=${encodeURIComponent(itemId)}`, stop.signal).then(
      (body) =>
        setFound({
          itemId,
          result: {
            status: "ready",
            value:
              typeof body === "object" && body !== null && "argTypes" in body
                ? body.argTypes
                : {},
          },
        }),
      (error: unknown) => {
        if (stop.signal.aborted) return;
        setFound({
          itemId,
          result: { status: "failed", error: messageOf(error) },
        });
      },
    );
    return () => stop.abort();
  }, [itemId]);
  // The answer for the last item must not show for this one.
  return found.itemId === itemId ? found.result : { status: "loading" };
}
