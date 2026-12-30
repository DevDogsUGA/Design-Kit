/** Runs in a preview page, and says what the page has loaded. */
import { type PageLoads, PREVIEW_FILES_PATH } from "../review/frame-messages";

/** The files of one page arrive close together. */
const GATHER_MS = 50;

/** `story` is null in a page that shows none. */
export function sendPageLoads(id: string | null): void {
  if (id === null) return;
  const story = id;
  let waiting = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function send() {
    clearTimeout(timer);
    timer = undefined;
    if (waiting.size === 0) return;
    const loads: PageLoads = { story, addresses: [...waiting] };
    waiting = new Set();
    // This also arrives when the page closes at this moment.
    void fetch(PREVIEW_FILES_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(loads),
      // A browser refuses a larger body with this option.
      keepalive: document.visibilityState === "hidden",
    }).catch(() => {
      // Storybook ends. The next one asks the pages again.
    });
  }
  new PerformanceObserver((list) => {
    for (const { name } of list.getEntries()) {
      const { origin, pathname, search } = new URL(name, location.href);
      if (origin === location.origin && pathname !== PREVIEW_FILES_PATH)
        waiting.add(pathname + search);
    }
    timer ??= setTimeout(send, GATHER_MS);
  }).observe({ type: "resource", buffered: true });
  window.addEventListener("pagehide", send);
}
