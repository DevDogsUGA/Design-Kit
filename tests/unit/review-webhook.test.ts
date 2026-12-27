import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReviewEvent } from "../../src/review/comments";
import type { ReviewState } from "../../src/review/contract";
import {
  forgetWebhook,
  readWebhook,
  sign,
  startWebhook,
  type Webhook,
  type WebhookOptions,
} from "../../src/review/webhook";

interface Delivery {
  headers: IncomingHttpHeaders;
  body: string;
}
let app: string;
let receiver: Server;
let url: string;
let received: Delivery[];
/** The next answers. After them the receiver answers 200. Null: no answer. */
let answers: (number | null)[];
let logs: string[];
let webhooks: Webhook[];
let events: ReviewEvent[];

const SECRET_TEXT = "The reviewer wrote this.";
const by = { role: "human", name: "Ada" } as const;
const event = (id: number, change: Partial<ReviewEvent> = {}): ReviewEvent => ({
  ...{ id, type: "feedback.sent", at: 1_700_000_000_000, by },
  ...{ item: "ui-button", comment: "c1" },
  ...change,
});
const state = {
  project: { items: [{ id: "ui-button", name: "Button" }] },
  comments: [{ id: "c1", number: 3, text: SECRET_TEXT }],
  decisions: [{ id: "shape", name: "Shape" }],
} as unknown as ReviewState;
/** A book that only has events. */
const book: WebhookOptions["book"] = {
  readState: () => Promise.resolve(state),
  readLastEvent: () => Promise.resolve(events.at(-1)?.id ?? 0),
  waitForEvents: async ({ after, milliseconds, signal }) => {
    const deadline = Date.now() + milliseconds;
    const last = () => events.at(-1)?.id ?? 0;
    const from = after ?? last();
    const found = () => events.filter(({ id }) => id > from);
    while (found().length === 0 && Date.now() < deadline && !signal?.aborted)
      await new Promise((done) => setTimeout(done, 5));
    return { events: found(), cursor: last(), hasMissed: false };
  },
};
const start = (change: Partial<WebhookOptions> = {}) => {
  const webhook = startWebhook({
    ...{ url, secret: "s3cret", appDir: app, book, delayMs: 10 },
    log: (message) => logs.push(message),
    ...change,
  });
  webhooks.push(webhook);
  return webhook;
};
const idsOf = () => received.map(({ body }) => idOf(body));
const idOf = (body: string) =>
  Number((JSON.parse(body) as { id: string }).id.split("-").at(-1));
async function until(check: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("It did not happen.");
    await new Promise((done) => setTimeout(done, 5));
  }
}
/** As after a run that sent every event up to this one. */
const resumeAfter = (handled: number) => {
  mkdirSync(join(app, ".design-kit"), { recursive: true });
  writeFileSync(
    join(app, ".design-kit/webhook.json"),
    JSON.stringify({ queue: "q", handled }),
  );
};
const handled = () =>
  (
    JSON.parse(readFileSync(join(app, ".design-kit/webhook.json"), "utf8")) as {
      handled: number;
    }
  ).handled;

beforeEach(async () => {
  app = mkdtempSync(join(tmpdir(), "design-kit-webhook-"));
  [received, answers, logs, webhooks, events] = [[], [], [], [], []];
  receiver = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", () => {
      received.push({ headers: request.headers, body });
      const status = answers.shift();
      if (status === null) return;
      response.writeHead(status ?? 200, { location: "http://127.0.0.1:9/" });
      response.end();
    });
  });
  await new Promise<void>((done) => receiver.listen(0, "127.0.0.1", done));
  const address = receiver.address();
  if (typeof address !== "object" || !address) throw new Error("No port.");
  url = `http://127.0.0.1:${address.port}/hook`;
});
afterEach(async () => {
  await Promise.all(webhooks.map((webhook) => webhook.close()));
  receiver.close();
  receiver.closeAllConnections();
  rmSync(app, { recursive: true, force: true, maxRetries: 5 });
});

describe("readWebhook", () => {
  const read = (address?: string, secret?: string) =>
    readWebhook({
      DESIGN_KIT_WEBHOOK_URL: address,
      DESIGN_KIT_WEBHOOK_SECRET: secret,
    });
  it("needs both variables, and http or https", () => {
    expect(read()).toBeNull();
    expect(read("https://x.example")).toBeNull();
    expect(read(undefined, "s")).toBeNull();
    expect(read("https://x.example", "s")).toEqual({
      url: "https://x.example",
      secret: "s",
    });
    for (const wrong of ["file:///etc/passwd", "ftp://x.example", "x"])
      expect(read(wrong, "s")).toMatchObject({
        error: expect.stringContaining("http://"),
      });
  });
});

describe("the webhook", () => {
  it("signs an event with names and ids, and without its text", async () => {
    resumeAfter(0);
    start();
    events = [
      event(1),
      event(2, { type: "change.confirmed", item: undefined, change: "shape" }),
    ];
    await until(() => received.length === 2);
    const [first, second] = received;
    const timestamp = String(first?.headers["x-review-timestamp"]);
    expect(first?.headers["x-review-signature"]).toBe(
      sign("s3cret", timestamp, first?.body ?? ""),
    );
    // From openssl, so a change to the format fails here.
    expect(sign("key", "1", "{}")).toBe(
      "sha256=1ba6b8171186efc613e8bcc0cbdab2748f24984d7c5a84faa2637afa0e40d224",
    );
    expect(Math.abs(Number(timestamp) - Date.now() / 1000)).toBeLessThan(5);
    expect(JSON.parse(first?.body ?? "")).toEqual({
      id: "q-1700000000000-1",
      type: "feedback.sent",
      createdAt: "2023-11-14T22:13:20.000Z",
      data: {
        by,
        item: { id: "ui-button", name: "Button" },
        comment: { id: "c1", number: 3 },
      },
    });
    expect(JSON.parse(second?.body ?? "")).toMatchObject({
      data: { change: { id: "shape", name: "Shape" } },
    });
    expect(received.map(({ body }) => body).join()).not.toContain(SECRET_TEXT);
  });
  it("tries again and keeps the order", async () => {
    resumeAfter(0);
    answers = [500, 429, 408, 200];
    start();
    events = [event(1), event(2)];
    await until(() => received.length === 5);
    expect(idsOf()).toEqual([1, 1, 1, 1, 2]);
    expect(logs).toEqual([]);
  });
  it("gives up after five tries, or at once when a try cannot help", async () => {
    resumeAfter(0);
    answers = [500, 500, 500, 500, 500, 400, 302, 200];
    start();
    events = [event(1), event(2), event(3), event(4)];
    await until(() => received.length === 8);
    expect(idsOf()).toEqual([1, 1, 1, 1, 1, 2, 3, 4]);
    await until(() => handled() === 4);
    expect(logs).toEqual([
      expect.stringContaining("after 5 tries: HTTP 500"),
      expect.stringContaining("after 1 try: HTTP 400"),
      expect.stringContaining("after 1 try: HTTP 302"),
    ]);
  });
  it("does not wait for a receiver that sends no answer", async () => {
    resumeAfter(0);
    answers = [null];
    start({ timeoutMs: 50 });
    events = [event(1)];
    await until(() => received.length === 2);
    expect(idsOf()).toEqual([1, 1]);
  });
  it("closes at once, and goes on after the next start", async () => {
    resumeAfter(0);
    answers = [200, null];
    const webhook = start();
    events = [event(1), event(2), event(3)];
    await until(() => received.length === 2);
    const began = performance.now();
    await webhook.close();
    expect(performance.now() - began).toBeLessThan(500);
    start();
    await until(() => received.length === 4);
    expect(idsOf()).toEqual([1, 2, 2, 3]);
  });
  it("leaves no connection open that would hold up the end", async () => {
    const connections = () =>
      process
        .getActiveResourcesInfo()
        .filter((name) => name === "ConnectWrap" || name === "TLSWrap").length;
    const before = connections();
    // Nobody has this address, so a connection to it stays without an answer.
    // Without a network, it fails at once and the test shows nothing.
    for (const address of ["http://192.0.2.1/", "https://192.0.2.1/"]) {
      resumeAfter(0);
      events = [event(1)];
      const webhook = start({ url: address });
      await new Promise((done) => setTimeout(done, 200));
      await webhook.close();
      await new Promise((done) => setTimeout(done, 50));
      expect(connections()).toBe(before);
    }
  });

  it("sends nothing from before it was on", async () => {
    events = [event(1), event(2)];
    start();
    await until(() => existsSync(join(app, ".design-kit/webhook-lock")));
    await new Promise((done) => setTimeout(done, 50));
    events = [...events, event(3)];
    await until(() => received.length === 1);
    expect(idsOf()).toEqual([3]);
    await webhooks[0]?.close();
    // A run without the webhook.
    await forgetWebhook(app);
    expect(existsSync(join(app, ".design-kit/webhook.json"))).toBe(false);
  });
  it("sends its first event again when it stopped before an answer", async () => {
    answers = [null];
    const webhook = start();
    await until(() => existsSync(join(app, ".design-kit/webhook.json")));
    events = [event(1)];
    await until(() => received.length === 1);
    await webhook.close();
    start();
    await until(() => received.length === 2);
    expect(idsOf()).toEqual([1, 1]);
  });
  it("sends an event from between a failed first wait and the next", async () => {
    let isFirst = true;
    start({
      book: {
        ...book,
        waitForEvents: (options) => {
          if (!isFirst) return book.waitForEvents(options);
          isFirst = false;
          events = [event(1)];
          return Promise.reject(new Error("Storybook returned HTTP 500."));
        },
      },
    });
    await until(() => received.length === 1 && handled() === 1);
    expect(idsOf()).toEqual([1]);
    expect(logs).toEqual([expect.stringContaining("stopped for a moment")]);
  });
  it("sends what is left when the review no longer has every event", async () => {
    resumeAfter(0);
    const kept = [event(2), event(3)];
    start({
      book: {
        ...book,
        waitForEvents: (options) =>
          options.after === 0
            ? Promise.resolve({ events: kept, cursor: 3, hasMissed: true })
            : book.waitForEvents(options),
      },
    });
    events = kept;
    await until(() => received.length === 2 && handled() === 3);
    expect(idsOf()).toEqual([2, 3]);
    expect(logs).toEqual([expect.stringContaining("missed events")]);
  });
  it("gives an event of a new review another id", async () => {
    resumeAfter(0);
    start();
    events = [event(1)];
    await until(() => received.length === 1 && handled() === 1);
    await webhooks[0]?.close();
    // As after a damaged review file.
    resumeAfter(0);
    events = [event(1, { at: 1_800_000_000_000 })];
    start();
    await until(() => received.length === 2);
    const [first, second] = received.map(
      ({ headers }) => headers["x-review-id"],
    );
    expect(second).not.toBe(first);
  });
  it("keeps its place while another studio runs", async () => {
    resumeAfter(1);
    const other = join(app, `.design-kit/studio-${process.ppid}.json`);
    writeFileSync(other, "{}");
    await forgetWebhook(app);
    expect(handled()).toBe(1);
    rmSync(other);
    await forgetWebhook(app);
    expect(existsSync(join(app, ".design-kit/webhook.json"))).toBe(false);
  });
  it("sends each event once when two studios run", async () => {
    resumeAfter(0);
    const [first] = [start(), start()];
    events = [event(1), event(2)];
    await until(() => received.length === 2);
    // A stop before this is saved sends the last event again.
    await until(() => handled() === 2);
    // The other one takes over.
    await first.close();
    events = [...events, event(3)];
    await until(() => received.length === 3);
    expect(idsOf()).toEqual([1, 2, 3]);
  });
});
