// Collects the errors of a page of the studio and of the previews in it.
//
// The studio starts Storybook again after an edit. A preview of the Storybook
// before can lose its server while it still loads. Three errors come from that.
// They are fine only within two seconds of a restart, and only in a frame that
// was opened before that restart. Each other error counts, also one with the same
// words in a new preview or in the studio itself.

const NEAR_MS = 2000;
const BINDING = "designKitNoteError";

/** What an old preview was doing when its Storybook ended. */
const OLD_PREVIEW = [
  // It read the list of stories.
  ({ message, stack = "" }) =>
    message === "Failed to fetch" && stack.includes("getStoryIndexFromServer"),
  // Its Vite client connected.
  ({ message, stack = "" }) =>
    message.startsWith("WebSocket closed without opened") &&
    stack.includes("/@vite/client"),
  // It loaded a module.
  ({ message }) =>
    message.startsWith("Failed to fetch dynamically imported module"),
];

/**
 * Watches a page from now on. Call it before the page opens an address. The
 * function that this resolves to gives the errors that count, each with the first
 * line of its stack.
 */
export async function watchPreviewErrors(page, origin) {
  const errors = [];
  /** When the studio heard that Storybook starts. */
  const startingAt = [];
  /** When each frame opened the document that it has now. */
  const openedAt = new Map();
  /** What the frames say about their errors. An event of the page has no frame. */
  const notes = [];
  page.on("framenavigated", (frame) => openedAt.set(frame, Date.now()));
  await page.exposeBinding(BINDING, ({ frame }, message) => {
    notes.push({
      ...{ message, at: Date.now(), openedAt: openedAt.get(frame) },
      isPreview: frame !== page.mainFrame(),
    });
  });
  /* global window */
  await page.addInitScript((name) => {
    const note = (error) =>
      window[name]?.(String(error?.message ?? error)).catch(() => {});
    window.addEventListener("error", ({ error }) => note(error));
    window.addEventListener("unhandledrejection", ({ reason }) => note(reason));
  }, BINDING);
  page.on("pageerror", (error) => errors.push({ at: Date.now(), error }));
  page.on("response", async (response) => {
    const { origin: from, pathname } = new URL(response.url());
    if (from !== origin || pathname !== "/_design-kit/storybook") return;
    const storybook = await response.json().catch(() => null);
    if (storybook?.isStarting) startingAt.push(Date.now());
  });

  /** The restart that took the server away from the frame of this error. */
  function isFromOldPreview({ at, error }) {
    if (!OLD_PREVIEW.some((isFrom) => isFrom(error))) return false;
    const near = startingAt.filter((time) => Math.abs(time - at) < NEAR_MS);
    const from = notes.filter(
      (note) =>
        note.message === error.message && Math.abs(note.at - at) < NEAR_MS,
    );
    // Two frames can have the same error, and then each of them has to be old.
    return (
      from.length > 0 &&
      from.every(
        (note) => note.isPreview && near.some((time) => note.openedAt < time),
      )
    );
  }
  // The studio can hear of the restart after the error.
  return () =>
    errors
      .filter((entry) => !isFromOldPreview(entry))
      .map(({ at, error }) => {
        const nearest = Math.min(
          ...startingAt.map((time) => Math.abs(time - at)),
        );
        const line = error.stack
          ?.split("\n")
          .find((one) => /^\s*at /.test(one));
        return `${error.message} ${line?.trim() ?? "without a stack"} (${nearest === Infinity ? "no restart" : `${nearest} ms from a restart`})`;
      });
}
