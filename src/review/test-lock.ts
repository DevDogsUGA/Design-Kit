/**
 * Keeps a run of the story tests apart from everything that changes files. The
 * run takes its own lock and then looks for the one of the files. A command does
 * it the other way round, and waits. So one of the two always sees the other. The
 * run stops when a command begins, and no command waits for its end.
 */
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { STATE_FOLDER } from "../core/recovery";
import { type Lock, readLock, takeLock } from "./lock";

export const TEST_LOCK_FOLDER = "story-test-lock";
/** A run looks every 100 ms, and its processes get a few seconds to end. */
const WAIT_MS = 15_000;
const POLL_MS = 50;

const pathOf = (appDir: string) => join(appDir, STATE_FOLDER, TEST_LOCK_FOLDER);

/** Null while another studio of the app runs a story test. */
export const lockStoryTests = (appDir: string): Promise<Lock | null> =>
  takeLock(pathOf(appDir));

/** False when a run does not stop. Call it with the lock of the files. */
export async function waitForStoryTests(
  appDir: string,
  milliseconds = WAIT_MS,
): Promise<boolean> {
  const deadline = Date.now() + milliseconds;
  while ((await readLock(pathOf(appDir))) !== null) {
    if (Date.now() > deadline) return false;
    await sleep(POLL_MS);
  }
  return true;
}
