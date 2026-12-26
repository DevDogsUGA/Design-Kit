/**
 * Sends each event to an address that the user chose. It is off without both
 * variables. A webhook can leave this computer, so it has ids and names, and
 * never the text of a comment.
 *
 * The saved events are the queue, and a small file remembers the last one that
 * was sent. So a slow receiver delays nothing here, and a new start goes on.
 */
import { createHmac, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { prepareStateFolder } from "../core/recovery";
import type { ReviewBook } from "./book";
import type { ReviewEvent } from "./comments";
import type { ReviewState } from "./contract";
import { readLock, readText, takeLock } from "./lock";
import { STATE_FOLDER } from "./store";
import { hasOtherStudio, writePrivate } from "./studio-file";
import { isRecord, readId } from "./values";

const URL_VARIABLE = "DESIGN_KIT_WEBHOOK_URL";
const SECRET_VARIABLE = "DESIGN_KIT_WEBHOOK_SECRET";
const FILE = "webhook.json";
const LOCK_FOLDER = "webhook-lock";

export interface WebhookConfig {
  url: string;
  secret: string;
}

/** Null when it is off. */
export function readWebhook(
  env: Readonly<Record<string, string | undefined>>,
): WebhookConfig | { error: string } | null {
  const [url, secret] = [env[URL_VARIABLE], env[SECRET_VARIABLE]];
  if (!url || !secret) return null;
  const { protocol } = URL.canParse(url) ? new URL(url) : { protocol: "" };
  return protocol === "http:" || protocol === "https:"
    ? { url, secret }
    : { error: `${URL_VARIABLE} must start with http:// or https://.` };
}

export const sign = (secret: string, timestamp: string, body: string) =>
  `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;

export interface WebhookOptions extends WebhookConfig {
  appDir: string;
  book: Pick<ReviewBook, "waitForEvents" | "readState">;
  log: (message: string) => void;
  attempts?: number;
  timeoutMs?: number;
  /** Before the second try. It doubles each time. */
  delayMs?: number;
}

export interface Webhook {
  /** Stops at once. The rest goes out after the next start. */
  close: () => Promise<void>;
}

/**
 * Turning the webhook on later must not send everything since it was off. Another
 * studio can be about to go on with the queue, so it stays while one runs.
 */
export async function forgetWebhook(appDir: string): Promise<void> {
  const folder = join(appDir, STATE_FOLDER);
  const isSending = (await readLock(join(folder, LOCK_FOLDER))) !== null;
  if (!isSending && !(await hasOtherStudio(appDir)))
    await rm(join(folder, FILE), { force: true });
}

export function startWebhook(options: WebhookOptions): Webhook {
  const { appDir, book, log, delayMs = 1000 } = options;
  const stop = new AbortController();
  const { signal } = stop;
  const pause = (milliseconds: number) =>
    sleep(milliseconds, undefined, { signal }).catch(() => {});
  const path = join(appDir, STATE_FOLDER, FILE);

  async function run(): Promise<void> {
    // Two studios of one app have the same events, so only one of them sends.
    const folder = prepareStateFolder(appDir);
    let lock = await takeLock(join(folder, LOCK_FOLDER));
    while (!lock) {
      await pause(5 * delayMs);
      if (signal.aborted) return;
      lock = await takeLock(join(folder, LOCK_FOLDER));
    }
    try {
      await sendAll();
    } finally {
      await lock.release();
    }
  }

  async function sendAll(): Promise<void> {
    const saved = readProgress(await readText(path));
    const queue = saved?.queue ?? randomUUID();
    let handled = saved?.handled ?? null;
    if (handled === null) {
      // It starts with the next event. The place is saved before the first wait,
      // so a stop during the first request sends that event again.
      const { cursor } = await book.waitForEvents({
        ...{ after: null, milliseconds: 0, signal },
      });
      handled = cursor;
      await save(queue, handled);
    }
    while (!signal.aborted) {
      const { events, cursor, hasMissed } = await book.waitForEvents({
        ...{ after: handled, milliseconds: 60_000, signal },
      });
      if (hasMissed) {
        log(
          "The webhook missed events, because the review no longer has them.",
        );
        // It goes on with the oldest one that is left. A new review counts from
        // 1 again, so the place can also go back.
        handled = events[0] ? events[0].id - 1 : cursor;
        await save(queue, handled);
      }
      if (events.length === 0) continue;
      const state = await book.readState({ role: "agent", name: "Webhook" });
      for (const event of events) {
        // A new review uses the same numbers again, but not at the same time.
        const id = `${queue}-${event.at}-${event.id}`;
        await deliver(options, id, event, state, signal);
        if (signal.aborted) return;
        handled = event.id;
        await save(queue, handled);
      }
    }
  }
  const save = (queue: string, handled: number) =>
    writePrivate(path, `${JSON.stringify({ queue, handled })}\n`);

  async function keepRunning(): Promise<void> {
    while (!signal.aborted) {
      try {
        await run();
      } catch (error) {
        if (signal.aborted) return;
        log(`The webhook stopped for a moment. ${String(error)}`);
        await pause(5 * delayMs);
      }
    }
  }
  const ended = keepRunning();
  return {
    close: () => {
      stop.abort();
      return ended;
    },
  };
}

/** Tries again only when the receiver may accept the same request later. */
async function deliver(
  {
    url,
    secret,
    log,
    attempts = 5,
    timeoutMs = 5000,
    delayMs = 1000,
  }: WebhookOptions,
  id: string,
  event: ReviewEvent,
  state: ReviewState,
  signal: AbortSignal,
): Promise<void> {
  const body = JSON.stringify({
    ...{ id, type: event.type },
    createdAt: new Date(event.at).toISOString(),
    data: describeData(state, event),
  });
  for (let attempt = 1; ; attempt++) {
    const failure = await post();
    if (failure === null || signal.aborted) return;
    if (!failure.canRetry || attempt >= attempts) {
      log(
        `The webhook gave up on ${event.type} ${id} after ${attempt} ${attempt === 1 ? "try" : "tries"}: ${failure.text}.`,
      );
      return;
    }
    await sleep(delayMs * 2 ** (attempt - 1), undefined, { signal }).catch(
      () => {},
    );
    if (signal.aborted) return;
  }

  async function post(): Promise<{ text: string; canRetry: boolean } | null> {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      const status = await sendRequest(
        url,
        {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(body)),
          "X-Review-Event": event.type,
          "X-Review-Id": id,
          "X-Review-Timestamp": timestamp,
          "X-Review-Signature": sign(secret, timestamp, body),
        },
        body,
        AbortSignal.any([signal, timeout]),
      );
      if (status >= 200 && status < 300) return null;
      const canRetry = status >= 500 || status === 408 || status === 429;
      return { text: `HTTP ${status}`, canRetry };
    } catch {
      const text = timeout.aborted ? "no answer" : "no connection";
      return { text, canRetry: true };
    }
  }
}

/**
 * Returns the status, and follows no redirect. A canceled `fetch` goes on
 * connecting for ten seconds, and the studio would wait for that when it stops.
 */
function sendRequest(
  url: string,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
): Promise<number> {
  const { request } = new URL(url).protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    request(url, { method: "POST", headers, signal, agent: false })
      .on("response", (response) => {
        resolve(response.statusCode ?? 0);
        response.destroy();
      })
      .on("error", reject)
      .end(body);
  });
}

/** Every field is named here, so a text can not get out by accident. */
function describeData(
  { project, comments, decisions }: ReviewState,
  { by, item, comment, change }: ReviewEvent,
) {
  const nameOf = (list: readonly { id: string; name: string }[], id: string) =>
    list.find((other) => other.id === id)?.name ?? null;
  const number = comments.find(({ id }) => id === comment)?.number;
  return {
    by: { role: by.role, name: by.name },
    ...(item !== undefined && {
      item: { id: item, name: nameOf(project.items, item) },
    }),
    ...(comment !== undefined && {
      comment: { id: comment, ...(number !== undefined && { number }) },
    }),
    ...(change !== undefined && {
      change: { id: change, name: nameOf(decisions, change) },
    }),
  };
}

function readProgress(
  text: string | null,
): { queue: string; handled: number } | null {
  try {
    const value: unknown = JSON.parse(text ?? "null");
    if (!isRecord(value)) return null;
    const queue = readId(value.queue);
    const { handled } = value;
    return queue !== null && typeof handled === "number"
      ? { queue, handled }
      : null;
  } catch {
    return null;
  }
}
