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
  /** What the frames say about their errors. An event of the page has no frame. */
  const notes = [];
  /** Why the last requests for the list of stories failed. */
  const lost = [];
  await page.exposeBinding(BINDING, ({ frame }, message, openedAt) => {
    notes.push({
      ...{ message, at: Date.now(), openedAt },
      isPreview: frame !== page.mainFrame(),
    });
  });
  page.on("requestfailed", (request) => {
    if (new URL(request.url()).pathname.endsWith("/index.json"))
      lost.push({ at: Date.now(), why: request.failure()?.errorText });
  });
  /* global performance, window */
  await page.addInitScript((name) => {
    // Storybook changes the address of a page that is open, so only the document
    // itself knows when it opened.
    const note = (error) =>
      window[name]?.(
        String(error?.message ?? error),
        performance.timeOrigin,
      ).catch(() => {});
    window.addEventListener("error", ({ error }) => note(error));
    window.addEventListener("unhandledrejection", ({ reason }) => note(reason));
  }, BINDING);
  page.on("pageerror", (error) => {
    errors.push({ at: Date.now(), error });
    // Its place between the steps of the check says what happened then.
    console.log(`      A page has an error: ${error.message}`);
  });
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
  function describe({ at, error }) {
    const line = error.stack?.split("\n").find((one) => /^\s*at /.test(one));
    const [nearest] = startingAt
      .map((time) => at - time)
      .sort((a, b) => Math.abs(a) - Math.abs(b));
    const facts = [
      nearest === undefined
        ? "no restart"
        : `${Math.abs(nearest)} ms ${nearest < 0 ? "before" : "after"} a start of Storybook`,
      ...notes
        .filter(
          (note) =>
            note.message === error.message && Math.abs(note.at - at) < 100,
        )
        .map(
          (note) =>
            `${note.isPreview ? "a preview" : "the studio"} opened ${Math.round(at - note.openedAt)} ms before it`,
        ),
      ...lost
        .filter((entry) => Math.abs(entry.at - at) < 100)
        .map(({ why }) => `the list of stories was lost: ${why}`),
    ];
    return `${error.message} ${line?.trim() ?? "without a stack"} (${[...new Set(facts)].join(", ")})`;
  }
  // The studio can hear of the restart after the error.
  return () => {
    const fine = errors.filter(isFromOldPreview);
    for (const entry of fine)
      console.log(`      An old preview had an error: ${describe(entry)}`);
    return errors.filter((entry) => !fine.includes(entry)).map(describe);
  };
}
