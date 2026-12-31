import { describe, expect, it, vi } from "vitest";
import { EDIT_EVENT } from "../../src/review/frame-messages";
import {
  startReviewFrame,
  type EditSource,
} from "../../src/storybook/review-frame";

/** Runs startReviewFrame against a minimal browser stub so watchEdits runs in Node. */
function runWatchEdits({
  page = 0,
  entries = [],
  missed = async () => ({ edits: [] }),
}: {
  page?: number;
  entries?: { name: string; startTime: number }[];
  missed?: () => Promise<unknown>;
} = {}) {
  const listeners = new Map<string, ((data: unknown) => void)[]>();
  const windowListeners = new Map<string, (() => void)[]>();
  const posted: unknown[] = [];
  let observeCallback:
    | ((list: {
        getEntries: () => { name: string; startTime: number }[];
      }) => void)
    | null = null;
  let now = 100;
  let openCallback: (() => void) | undefined;

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  const prevHistory = globalThis.history;
  const prevPerformance = globalThis.performance;
  const prevObserver = globalThis.PerformanceObserver;

  const fakeWindow = {
    parent: {
      postMessage: (message: unknown) => posted.push(message),
    },
    addEventListener: (type: string, fn: () => void) => {
      const list = windowListeners.get(type) ?? [];
      list.push(fn);
      windowListeners.set(type, list);
    },
  };
  const fakeDocument = {
    referrer: "http://127.0.0.1:4400/",
    documentElement: {
      dataset: {} as Record<string, string>,
      addEventListener: () => {},
    },
    addEventListener: () => {},
  };
  const fakeLocation = {
    href: "http://127.0.0.1:6006/iframe.html",
    origin: "http://127.0.0.1:6006",
    replace: () => {},
  };
  const fakeHistory = {
    pushState: () => {},
    replaceState: () => {},
    back: () => {},
    forward: () => {},
    go: () => {},
  };
  const fakePerformance = {
    now: () => now,
    getEntriesByType: () => entries,
  };
  class FakePerformanceObserver {
    constructor(
      callback: (list: {
        getEntries: () => { name: string; startTime: number }[];
      }) => void,
    ) {
      observeCallback = callback;
    }
    observe() {}
  }

  Object.defineProperty(globalThis, "window", {
    value: fakeWindow,
    configurable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: fakeDocument,
    configurable: true,
  });
  Object.defineProperty(globalThis, "location", {
    value: fakeLocation,
    configurable: true,
  });
  Object.defineProperty(globalThis, "history", {
    value: fakeHistory,
    configurable: true,
  });
  Object.defineProperty(globalThis, "performance", {
    value: fakePerformance,
    configurable: true,
  });
  Object.defineProperty(globalThis, "PerformanceObserver", {
    value: FakePerformanceObserver,
    configurable: true,
  });

  const source: EditSource = {
    page,
    listen(event, listener, onOpen) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      openCallback = onOpen;
    },
    missed,
  };
  startReviewFrame("http://127.0.0.1:4400", source);

  return {
    posted,
    setNow: (value: number) => {
      now = value;
    },
    emitEdit: (edit: unknown) => {
      for (const fn of listeners.get(EDIT_EVENT) ?? []) fn(edit);
    },
    fireLoad: () => {
      for (const fn of windowListeners.get("load") ?? []) fn();
    },
    fireSocketOpen: () => openCallback?.(),
    finishResource: (name: string, startTime: number) => {
      observeCallback?.({ getEntries: () => [{ name, startTime }] });
    },
    restore() {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
      });
      Object.defineProperty(globalThis, "document", {
        value: prevDocument,
        configurable: true,
      });
      Object.defineProperty(globalThis, "location", {
        value: prevLocation,
        configurable: true,
      });
      Object.defineProperty(globalThis, "history", {
        value: prevHistory,
        configurable: true,
      });
      Object.defineProperty(globalThis, "performance", {
        value: prevPerformance,
        configurable: true,
      });
      Object.defineProperty(globalThis, "PerformanceObserver", {
        value: prevObserver,
        configurable: true,
      });
    },
  };
}

function isUpdated(message: unknown): boolean {
  return (
    typeof message === "object" &&
    message !== null &&
    "type" in message &&
    message.type === "updated"
  );
}

describe("watchEdits", () => {
  it("keeps earlier edited paths when a second edit arrives while a file still loads", () => {
    const env = runWatchEdits();
    try {
      // Edit 1 arrives for /src/card.tsx while /src/card.tsx is still in flight (started at t=50).
      env.setNow(100);
      env.emitEdit({ page: 1, urls: ["/src/card.tsx"] });
      // Edit 2 arrives for an unrelated file before /src/card.tsx finishes loading.
      env.setNow(120);
      env.emitEdit({ page: 2, urls: ["/src/other.tsx"] });
      expect(env.posted.filter(isUpdated)).toHaveLength(0);
      // Now /src/card.tsx finishes loading with startTime 50 (< 100).
      env.finishResource("http://127.0.0.1:6006/src/card.tsx", 50);
      expect(env.posted.filter(isUpdated)).toHaveLength(1);
    } finally {
      env.restore();
    }
  });

  it("marks a late load of an edited file in an older preview", () => {
    const env = runWatchEdits();
    try {
      env.setNow(100);
      env.emitEdit({ page: 1, urls: ["/src/card.tsx"] });
      env.finishResource("http://127.0.0.1:6006/src/card.tsx", 150);
      expect(env.posted.filter(isUpdated)).toHaveLength(1);
    } finally {
      env.restore();
    }
  });

  it("reports each edit once when Vite requests the edited file again", () => {
    const card = "http://127.0.0.1:6006/src/card.tsx";
    const env = runWatchEdits({ entries: [{ name: card, startTime: 20 }] });
    try {
      env.emitEdit({ page: 1, urls: ["/src/card.tsx"] });
      env.finishResource(card + "?t=200", 200);
      expect(env.posted.filter(isUpdated)).toHaveLength(1);
    } finally {
      env.restore();
    }
  });

  it("reports every edit of its files, because the studio can miss one", () => {
    const names = ["card", "badge"].map((name) => `/src/${name}.tsx`);
    const env = runWatchEdits({
      entries: names.map((name) => ({
        ...{ name: `http://127.0.0.1:6006${name}`, startTime: 20 },
      })),
    });
    try {
      env.emitEdit({ page: 1, urls: [names[0]] });
      env.emitEdit({ page: 2, urls: [names[1]] });
      env.emitEdit({ page: 3, urls: [names[0]] });
      expect(env.posted.filter(isUpdated)).toHaveLength(3);
    } finally {
      env.restore();
    }
  });

  it("does not report an edit of an unrelated file after an earlier edit of a loaded file", () => {
    const env = runWatchEdits({
      entries: [{ name: "http://127.0.0.1:6006/src/card.tsx", startTime: 20 }],
    });
    try {
      env.setNow(100);
      env.emitEdit({ page: 1, urls: ["/src/card.tsx"] });
      expect(env.posted.filter(isUpdated)).toHaveLength(1);
      // A later edit to a file this page never loaded must not re-fire for /src/card.tsx.
      env.setNow(150);
      env.emitEdit({ page: 2, urls: ["/src/other.tsx"] });
      expect(env.posted.filter(isUpdated)).toHaveLength(1);
    } finally {
      env.restore();
    }
  });

  it("asks for missed edits again once the channel socket opens after window load", async () => {
    let calls = 0;
    const missed = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return { edits: [] };
      return { edits: [{ page: 1, urls: ["/src/card.tsx"] }] };
    });
    const env = runWatchEdits({
      entries: [{ name: "http://127.0.0.1:6006/src/card.tsx", startTime: 20 }],
      missed,
    });
    try {
      env.fireLoad();
      await Promise.resolve();
      expect(missed).toHaveBeenCalledTimes(1);
      expect(env.posted.filter(isUpdated)).toHaveLength(0);
      env.fireSocketOpen();
      await Promise.resolve();
      await Promise.resolve();
      expect(missed).toHaveBeenCalledTimes(2);
      expect(env.posted.filter(isUpdated)).toHaveLength(1);
    } finally {
      env.restore();
    }
  });
});
