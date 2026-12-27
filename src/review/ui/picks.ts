/**
 * Which click of the reviewer gets the comment box. A preview reports a click at
 * once, and sends the element after it has read the source. Each preview needs
 * its own time for that, so the elements can come in another order.
 */
import type { FrameReport } from "../frame-messages";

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
   * of Inspect, which then has picked nothing.
   */
  drop: () => boolean;
}

/**
 * The studio keeps this outside the state of React. The clicks in two previews
 * can both arrive before it renders again and turns Inspect off in them.
 */
export function createPicks(): Picks {
  let mode: "once" | "many" | "done" = "done";
  let last = 0;
  let waiting: { pick: string; isOnly: boolean } | null = null;
  return {
    start(next) {
      mode = next;
      last = 0;
    },
    accept({ pick, at }) {
      if (mode === "done" || at < last) return false;
      last = at;
      waiting = { pick, isOnly: mode === "once" };
      if (mode === "once") mode = "done";
      return true;
    },
    take(pick) {
      if (pick !== waiting?.pick) return false;
      waiting = null;
      return true;
    },
    drop() {
      const isOnly = waiting?.isOnly === true;
      waiting = null;
      return isOnly;
    },
  };
}
