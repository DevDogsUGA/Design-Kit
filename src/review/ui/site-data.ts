/** The app's site, as the studio's server knows it. */
import { useCallback, useEffect, useRef, useState } from "react";
import { PRIVATE_FOLDER } from "../contract";
import type { SitePage, SiteState } from "../site";
import { getJson, isRecord, messageOf, postJson, usePolling } from "./data";

export interface Site {
  /** Null until the server's first answer. */
  state: SiteState | null;
  pages: readonly SitePage[];
  /** Set when the studio's own server does not answer. */
  error: string | null;
  start: () => void;
}

const PATH = `${PRIVATE_FOLDER}/site`;
const STARTING_MS = 500;
const OPEN_MS = 2000;
/** The other views need only the pages, which change with the files. */
const CLOSED_MS = 60_000;
const NO_PAGES: readonly SitePage[] = [];

const isSiteState = (value: unknown): value is SiteState =>
  isRecord(value) &&
  typeof value.status === "string" &&
  Array.isArray(value.pages);

/** Starts the app's server the first time that `isOpen` is true. */
export function useSite(
  isOpen: boolean,
  /** `ReviewState.revision`, which changes with the app's files. */
  revision: number | null,
): Site {
  const [state, setState] = useState<SiteState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const take = useCallback((next: unknown) => {
    if (!isSiteState(next)) return;
    // An equal answer keeps its identity, so nothing renders again.
    setState((before) =>
      JSON.stringify(before) === JSON.stringify(next) ? before : next,
    );
    setError(null);
  }, []);
  const load = useCallback(
    async (signal: AbortSignal) => {
      try {
        take(await getJson(PATH, signal));
      } catch (failure) {
        if (!signal.aborted) setError(messageOf(failure));
      }
    },
    [take],
  );
  const status = state?.status;
  const refresh = usePolling(
    load,
    !isOpen ? CLOSED_MS : status === "starting" ? STARTING_MS : OPEN_MS,
  );
  useEffect(refresh, [refresh, revision]);

  const isAsking = useRef(false);
  const start = useCallback(() => {
    if (isAsking.current) return;
    isAsking.current = true;
    postJson(PATH, { type: "start" })
      .then(take, (failure: unknown) => setError(messageOf(failure)))
      .finally(() => {
        isAsking.current = false;
      });
  }, [take]);
  useEffect(() => {
    if (isOpen && status === "off") start();
  }, [isOpen, status, start]);
  return { state, pages: state?.pages ?? NO_PAGES, error, start };
}
