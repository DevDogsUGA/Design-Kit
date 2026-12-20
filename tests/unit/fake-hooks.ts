import type * as React from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

type Effect = () => void | (() => void);

interface EffectSlot {
  effect: Effect;
  deps?: readonly unknown[];
  isPending: boolean;
  cleanup?: void | (() => void);
}

/**
 * A server render runs no effects and keeps no state, and the tests have no DOM.
 * This stands in for `useState` and `useEffect`, for a tree in which only one
 * component calls them.
 */
export const fakeHooks = {
  /** Set by a test that runs effects. Otherwise React's own hooks run. */
  isFake: false,
  states: [] as unknown[],
  effects: [] as EffectSlot[],
  stateIndex: 0,
  effectIndex: 0,

  /** Forgets all state without a cleanup, as a page load does. */
  start(): void {
    this.isFake = true;
    this.states = [];
    this.effects = [];
  },
  stop(): void {
    this.isFake = false;
  },
  render(element: ReactElement): string {
    this.stateIndex = 0;
    this.effectIndex = 0;
    return renderToStaticMarkup(element);
  },
  /** Like React, runs every cleanup before the first effect. */
  runEffects(): void {
    const pending = this.effects.filter(({ isPending }) => isPending);
    for (const slot of pending) slot.cleanup?.();
    for (const slot of pending) {
      slot.cleanup = slot.effect();
      slot.isPending = false;
    }
  },
  unmount(): void {
    for (const slot of this.effects) slot.cleanup?.();
    this.effects = [];
  },
};

/** The replacement for the `react` module in `vi.mock`. */
export function mockReact(actual: typeof React) {
  return {
    ...actual,
    useState: (initial: unknown) => {
      if (!fakeHooks.isFake) return actual.useState(initial);
      const { states } = fakeHooks;
      const index = fakeHooks.stateIndex++;
      if (!(index in states)) {
        states[index] = typeof initial === "function" ? initial() : initial;
      }
      const setState = (next: unknown) => {
        states[index] = typeof next === "function" ? next(states[index]) : next;
      };
      return [states[index], setState];
    },
    useEffect: (effect: Effect, deps?: readonly unknown[]) => {
      if (!fakeHooks.isFake) return actual.useEffect(effect, deps);
      const index = fakeHooks.effectIndex++;
      const slot = fakeHooks.effects[index];
      const isSame =
        slot?.deps?.length === deps?.length &&
        deps?.every((dep, i) => Object.is(dep, slot?.deps?.[i]));
      if (slot && isSame) return;
      fakeHooks.effects[index] = {
        effect,
        deps,
        isPending: true,
        cleanup: slot?.cleanup,
      };
    },
  };
}

/** Node has no `localStorage` unless a flag turns it on. */
export class MemoryStorage {
  readonly #items = new Map<string, string>();
  get length(): number {
    return this.#items.size;
  }
  getItem(key: string): string | null {
    return this.#items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.#items.set(key, value);
  }
  removeItem(key: string): void {
    this.#items.delete(key);
  }
}
