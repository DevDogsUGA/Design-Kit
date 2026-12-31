import type { ChangedFile } from "./item-files";

const POLL_MS = 500;
const STUDIO_MS = 3000;
const QUIET_MS = 1000;
const MAX_QUIET_MS = 30_000;

export interface PreviewStatus {
  item: string;
  change: ChangedFile | null;
  hasReport: boolean;
}

export interface PreviewRequest {
  item: string;
  isAsked: boolean;
}

interface Options {
  inspect: (
    items: readonly PreviewRequest[],
    consider: (previews: readonly PreviewStatus[]) => void,
  ) => Promise<void>;
  restart: (change: ChangedFile) => void;
}

/** Waits for a quiet item that a reviewer needs a result from. */
export function createPreviewRestarts({ inspect, restart }: Options) {
  const studios = new Map<string, { item: string; until: number }>();
  const requested = new Set<string>();
  const waiting = new Map<string, ChangedFile>();
  const quiet = new Map<string, number>();
  const firstReport = new Map<string, number>();
  const seen = new Set<string>();
  let ready = false;
  let inspecting = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function needed() {
    const items = new Set(requested);
    for (const [client, { item, until }] of studios)
      if (Date.now() < until) items.add(item);
      else studios.delete(client);
    return items;
  }

  function schedule() {
    if (!ready || inspecting || timer || needed().size === 0) return;
    timer = setTimeout(() => void check(), POLL_MS);
  }

  function consider(previews: readonly PreviewStatus[]) {
    const neededNow = needed();
    const now = Date.now();
    for (const { item, change, hasReport } of previews) {
      if (!neededNow.has(item)) continue;
      if (hasReport && !firstReport.has(item)) firstReport.set(item, now);
      if (change === null) {
        waiting.delete(item);
        requested.delete(item);
        if (hasReport) quiet.delete(item);
        continue;
      }
      waiting.set(item, change);
      const delay = quiet.get(item) ?? QUIET_MS;
      if (!seen.has(item)) {
        seen.add(item);
        if (quiet.has(item) && change.at <= (firstReport.get(item) ?? now))
          quiet.set(item, Math.min(delay * 2, MAX_QUIET_MS));
        else quiet.set(item, QUIET_MS);
      }
    }
    const due = previews
      .map(({ item }) => item)
      .find((item) => {
        if (!neededNow.has(item)) return false;
        const change = waiting.get(item);
        return change && now - change.at >= (quiet.get(item) ?? QUIET_MS);
      });
    const change = due === undefined ? undefined : waiting.get(due);
    if (change) {
      ready = false;
      restart(change);
    }
  }

  async function check() {
    timer = undefined;
    const items = [...needed()];
    if (!ready || items.length === 0) return;
    inspecting = true;
    try {
      await inspect(
        items.map((item) => ({ item, isAsked: requested.has(item) })),
        (previews) => {
          if (ready) consider(previews);
        },
      );
    } catch {
      // Storybook can be between processes. The next look uses its new report.
    } finally {
      inspecting = false;
      schedule();
    }
  }

  return {
    watch(client: string, item: string | null) {
      if (item === null) studios.delete(client);
      else studios.set(client, { item, until: Date.now() + STUDIO_MS });
      schedule();
    },
    request(item: string) {
      requested.add(item);
      schedule();
    },
    waitingFor: (item: string) => waiting.get(item)?.file,
    started() {
      waiting.clear();
      firstReport.clear();
      seen.clear();
      ready = true;
      schedule();
    },
    starting() {
      ready = false;
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
