/** Runs in a preview page, and says what the page has loaded. */
import { type PageLoads, PREVIEW_FILES_PATH } from "../review/frame-messages";

/** The files of one page arrive close together. */
const GATHER_MS = 50;
/** A browser refuses more than 64 KiB for a page that closes. */
const MAX_LAST_BYTES = 60_000;

/** Storybook writes the story of now into the address of the page. */
const storyNow = () => new URLSearchParams(location.search).get("id");

export function sendPageLoads(): void {
  // Two pages can open in the same millisecond.
  const page = `${performance.timeOrigin} ${Math.random()}`;
  let story = storyNow();
  let waiting = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function post(loads: PageLoads, isClosing: boolean) {
    const body = JSON.stringify(loads);
    void fetch(PREVIEW_FILES_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      // With this option it also arrives when the page closes at this moment.
      keepalive: isClosing && body.length < MAX_LAST_BYTES,
    }).catch(() => {
      // Storybook ends. The next one asks the pages again.
    });
  }
  function send(isClosing = false) {
    clearTimeout(timer);
    timer = undefined;
    if (waiting.size === 0 || story === null) return;
    const addresses = [...waiting];
    waiting = new Set();
    post({ page, story, addresses, isGone: false }, isClosing);
  }
  new PerformanceObserver((list) => {
    const next = storyNow();
    if (next !== story) {
      send();
      story = next;
    }
    for (const { name } of list.getEntries()) {
      const { origin, pathname, search } = new URL(name, location.href);
      if (origin === location.origin && pathname !== PREVIEW_FILES_PATH)
        waiting.add(pathname + search);
    }
    timer ??= setTimeout(() => send(), GATHER_MS);
  }).observe({ type: "resource", buffered: true });
  window.addEventListener("pagehide", ({ persisted }) => {
    send(true);
    // The browser can show a page again that it keeps.
    if (!persisted && story !== null)
      post({ page, story, addresses: [], isGone: true }, true);
  });
}
