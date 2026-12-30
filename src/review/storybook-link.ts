/**
 * What the review server knows about the Storybook of the previews. A question
 * that changes nothing waits while Storybook starts again, and shows no error.
 */
import { REVIEW_PROOF_PATH } from "../storybook/review-settings";
import { HttpError } from "./http-error";
import type { StorybookState } from "./project";

const TIMEOUT_MS = 60_000;
/** Longer than `design-kit review` needs to see that Storybook ended. */
const NOTICE_MS = 1000;
const STARTING = "Storybook is still starting.";
const INDEX = "/index.json";

export interface StorybookLink {
  /** Null until the first start. A restart keeps it. */
  origin: () => string | null;
  state: () => StorybookState | null;
  started: (origin: string) => void;
  /** Storybook has ended, and the next one starts on the same address. */
  restarting: () => void;
  ask: (path: string) => Promise<unknown>;
  /** Gives the last index during a restart, so the studio keeps working. */
  readIndex: () => Promise<unknown>;
  /** False for the number of older previews, because they can show old code. */
  isCurrent: (run: string | undefined) => boolean;
  prove: (run: string | undefined, framePage?: string) => Promise<boolean>;
}

type Answer =
  | { kind: "answer"; value: unknown }
  /** Storybook ends, or has ended. */
  | { kind: "gone" };

export function createStorybookLink({
  noticeMs = NOTICE_MS,
}: { noticeMs?: number } = {}): StorybookLink {
  let origin: string | null = null;
  let run = 0;
  let isStarting = false;
  let index: Answer = { kind: "gone" };
  /** Each one runs once, after the next change. */
  let listeners: (() => void)[] = [];

  function tellListeners() {
    const now = listeners;
    listeners = [];
    for (const listen of now) listen();
  }
  const nextChange = () =>
    new Promise<void>((resolve) => listeners.push(resolve));

  /** True when Storybook starts again now, or has done so after this run. */
  async function startsAgain(before: number): Promise<boolean> {
    if (run === before) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wait = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, noticeMs);
      });
      await Promise.race([nextChange(), wait]);
      clearTimeout(timer);
    }
    return run !== before;
  }

  async function askOnce(from: string, path: string): Promise<Answer> {
    const before = run;
    let response: Response;
    let text: string;
    try {
      response = await fetch(from + path, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      text = await response.text();
    } catch {
      return { kind: "gone" };
    }
    // A server that ends or still starts can answer with this, or with any error.
    if (response.status === 503 || (!response.ok && run !== before))
      return { kind: "gone" };
    if (!response.ok)
      throw new HttpError(
        502,
        `Storybook returned HTTP ${response.status}. ${text.slice(0, 2000)}`,
      );
    try {
      return { kind: "answer", value: JSON.parse(text) };
    } catch {
      throw new HttpError(502, `Storybook returned no JSON for ${path}.`);
    }
  }

  async function ask(path: string): Promise<unknown> {
    for (;;) {
      if (origin === null) throw new HttpError(503, STARTING);
      while (isStarting) await nextChange();
      const before = run;
      const answer = await askOnce(origin, path);
      if (answer.kind === "answer") {
        if (path === INDEX) index = answer;
        return answer.value;
      }
      // The index of before is good enough until the next Storybook answers.
      const isAgain = await startsAgain(before);
      if (!isAgain) throw new HttpError(502, "Storybook did not answer.");
      if (path === INDEX && index.kind === "answer") return index.value;
    }
  }

  const isCurrent = (given: string | undefined) =>
    !isStarting && (given === undefined || given === String(run));

  return {
    origin: () => origin,
    state: () => (origin === null ? null : { run, isStarting }),
    started(next) {
      origin = next;
      isStarting = false;
      tellListeners();
    },
    restarting() {
      run += 1;
      isStarting = true;
      tellListeners();
    },
    ask,
    readIndex: async () =>
      isStarting && index.kind === "answer" ? index.value : ask(INDEX),
    isCurrent,
    async prove(given, framePage) {
      if (!origin || !isCurrent(given)) return false;
      const before = run;
      const answer = await askOnce(origin, REVIEW_PROOF_PATH).catch(() => null);
      if (run !== before || answer?.kind !== "answer") return false;
      const data = answer.value;
      return (
        typeof data === "object" &&
        data !== null &&
        "ok" in data &&
        data.ok === true &&
        (framePage === undefined ||
          ("page" in data && String(data.page) === framePage))
      );
    },
  };
}
