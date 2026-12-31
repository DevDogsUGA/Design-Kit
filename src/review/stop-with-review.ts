import { REVIEW_PROCESS_VARIABLE } from "../storybook/review-settings";

const PROCESS_CHECK_MS = 2000;

/**
 * The command cannot stop Storybook, or the server of the site preview, when
 * something kills the command itself. Returns a function that ends the watch.
 */
export function stopWithReview(
  stop: () => void = () => process.kill(process.pid, "SIGTERM"),
): () => void {
  const review = Number(process.env[REVIEW_PROCESS_VARIABLE]);
  if (!Number.isInteger(review) || review <= 0) return () => {};
  const timer = setInterval(() => {
    try {
      // Signal 0 only asks whether the process exists.
      process.kill(review, 0);
    } catch {
      stop();
    }
  }, PROCESS_CHECK_MS).unref();
  return () => clearInterval(timer);
}
