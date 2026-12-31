// Collects the errors of a page of the studio and of the previews in it.
//
// The studio starts Storybook again after an edit. A preview of the Storybook
// before can lose its server while it still loads. Three errors come from that,
// and they are fine only within two seconds of a restart. Each other error
// counts, also one with the same words at another time.

const NEAR_MS = 2000;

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
 * Watches a page from now on. The function that this returns gives the errors
 * that count, each with the first line of its stack.
 */
export function watchPreviewErrors(page, origin) {
  const errors = [];
  /** When the studio heard that Storybook starts. */
  const startingAt = [];
  page.on("pageerror", (error) => errors.push({ at: Date.now(), error }));
  page.on("response", async (response) => {
    const { origin: from, pathname } = new URL(response.url());
    if (from !== origin || pathname !== "/_design-kit/storybook") return;
    const storybook = await response.json().catch(() => null);
    if (storybook?.isStarting) startingAt.push(Date.now());
  });
  // The studio can hear of the restart after the error.
  return () =>
    errors
      .filter(
        ({ at, error }) =>
          !OLD_PREVIEW.some((isFrom) => isFrom(error)) ||
          !startingAt.some((time) => Math.abs(time - at) < NEAR_MS),
      )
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
