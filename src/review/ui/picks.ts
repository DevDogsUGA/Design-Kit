/**
 * Which click of the reviewer gets the comment box. A preview reports a click at
 * once, and sends the element after it has read the source. Each preview needs
 * its own time for that, so the elements can come in another order.
 */
import type { FrameReport } from "../frame-messages";

/** Later than this, a preview sends no element. Its page may be gone. */
export const ANSWER_MS = 10_000;

type Click = Pick<FrameReport & { type: "click" }, "pick" | "at">;

export interface Picks {
  /** Inspect goes on, for one click or until the reviewer releases the key. */
  start: (mode: "once" | "many") => void;
  /** True when this click picks. Then no element of an earlier one counts. */
  accept: (click: Click) => boolean;
  /** True for the element of the last click that picks. */
  take: (pick: string) => boolean;
  /**
   * The element of the last click comes too late. True when it was the one click
   * of Inspect, which then has picked nothing. An old click does not count.
   */
  drop: () => boolean;
  /** True while this is the last click, and its element has not come. */
  isWaitingFor: (pick: string) => boolean;
}

/**
 * The studio keeps this outside the state of React. The clicks in two previews
 * can both arrive before it renders again and turns Inspect off in them.
 */
export function createPicks(): Picks {
  let mode: "once" | "many" | "done" = "done";
  let last = 0;
  let waiting: { pick: string; at: number; isOnly: boolean } | null = null;
  function drop() {
    const isOnly =
      waiting?.isOnly === true && Date.now() - waiting.at < ANSWER_MS;
    waiting = null;
    return isOnly;
  }
  return {
    start(next) {
      mode = next;
      last = 0;
      // The reviewer has used Inspect again, so nothing turns it on for them.
      if (waiting) waiting.isOnly = false;
    },
    accept({ pick, at }) {
      if (mode === "done" || at < last) return false;
      last = at;
      waiting = { pick, at, isOnly: mode === "once" };
      if (mode === "once") mode = "done";
      return true;
    },
    take(pick) {
      if (pick !== waiting?.pick) return false;
      waiting = null;
      return true;
    },
    drop,
    isWaitingFor: (pick) => pick === waiting?.pick,
  };
}
