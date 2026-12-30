import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createStorybookLink,
  type StorybookLink,
} from "../../src/review/storybook-link";
import {
  createRestartGuard,
  restartDetailsIn,
  restartReasonIn,
  restartStateOf,
} from "../../src/review/storybook";

let server: Server | null = null;
let port = 0;
let link: StorybookLink;

/** Each answer names the Storybook that gave it. */
async function open(name: string, status = 200): Promise<void> {
  const next = createServer((_, response) => {
    response.statusCode = status;
    response.end(JSON.stringify({ name }));
  });
  await new Promise<void>((done) => next.listen(port, "127.0.0.1", done));
  const address = next.address();
  if (typeof address !== "object" || !address) throw new Error("No port");
  port = address.port;
  server = next;
}
async function close(): Promise<void> {
  const old = server;
  server = null;
  if (!old) return;
  await new Promise((done) => {
    old.close(done);
    old.closeAllConnections();
  });
  // The client must see that its open connection has ended.
  await new Promise((done) => setTimeout(done, 20));
}
const origin = () => `http://127.0.0.1:${port}`;

beforeEach(async () => {
  port = 0;
  link = createStorybookLink({ noticeMs: 200 });
  await open("first");
});
afterEach(close);

describe("the link to Storybook", () => {
  it("answers nothing before the first start", async () => {
    expect(link.state()).toBeNull();
    await expect(link.ask("/x")).rejects.toMatchObject({ status: 503 });
    await expect(link.readIndex()).rejects.toMatchObject({ status: 503 });
  });
  it("counts the restarts, and keeps the address during one", () => {
    link.started(origin());
    expect(link.state()).toEqual({ run: 0, isStarting: false });
    link.restarting();
    expect(link.state()).toEqual({ run: 1, isStarting: true });
    expect(link.origin()).toBe(origin());
    link.started(origin());
    expect(link.state()).toEqual({ run: 1, isStarting: false });
  });
  it("lets a question wait for the next Storybook", async () => {
    link.started(origin());
    link.restarting();
    await close();
    const answer = link.ask("/props");
    await open("second");
    link.started(origin());
    expect(await answer).toEqual({ name: "second" });
  });
  it("asks again when Storybook ended before its notice came", async () => {
    link.started(origin());
    await close();
    const answer = link.ask("/props");
    setTimeout(() => {
      link.restarting();
      void open("second").then(() => link.started(origin()));
    }, 50);
    expect(await answer).toEqual({ name: "second" });
  });
  it("asks again after the last answer of a Storybook that ends", async () => {
    await close();
    await open("ending", 503);
    link.started(origin());
    const answer = link.ask("/props");
    setTimeout(() => {
      link.restarting();
      void close()
        .then(() => open("second"))
        .then(() => link.started(origin()));
    }, 50);
    expect(await answer).toEqual({ name: "second" });
  });
  it("asks again when Storybook answers with an error while it ends", async () => {
    await close();
    const slow = createServer((_, response) => {
      link.restarting();
      response.statusCode = 500;
      response.end("The server closes.");
      void close()
        .then(() => open("second"))
        .then(() => link.started(origin()));
    });
    await new Promise<void>((done) => slow.listen(port, "127.0.0.1", done));
    server = slow;
    link.started(origin());
    expect(await link.ask("/props")).toEqual({ name: "second" });
  });
  it("gives the last index during a restart", async () => {
    link.started(origin());
    expect(await link.readIndex()).toEqual({ name: "first" });
    await close();
    // Nobody has said yet that Storybook starts again.
    const early = link.readIndex();
    setTimeout(() => link.restarting(), 50);
    expect(await early).toEqual({ name: "first" });
    expect(await link.readIndex()).toEqual({ name: "first" });
    await open("second");
    link.started(origin());
    expect(await link.readIndex()).toEqual({ name: "second" });
  });
  it("says that a Storybook without a restart does not answer", async () => {
    link.started(origin());
    await link.readIndex();
    await close();
    const failure = { status: 502, message: "Storybook did not answer." };
    await expect(link.ask("/props")).rejects.toMatchObject(failure);
    await expect(link.readIndex()).rejects.toMatchObject(failure);
  });
  it("shows the error of a Storybook that runs", async () => {
    await close();
    await open("broken", 500);
    link.started(origin());
    await expect(link.ask("/props")).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining("HTTP 500"),
    });
  });
  it("takes what a page says only from the newest previews", () => {
    link.started(origin());
    expect(link.isCurrent("0")).toBe(true);
    link.restarting();
    expect(link.isCurrent("0")).toBe(false);
    expect(link.isCurrent("1")).toBe(false);
    expect(link.isCurrent(undefined)).toBe(false);
    link.started(origin());
    expect(link.isCurrent("0")).toBe(false);
    expect(link.isCurrent("1")).toBe(true);
    // Without the number, nobody knows which previews the page has shown.
    expect(link.isCurrent(undefined)).toBe(false);
  });
});

describe("the restart loop guard", () => {
  it("extracts the last restart reason from Storybook output", () => {
    expect(
      restartReasonIn(
        "line 1\nStorybook has to start again. The watcher did not see src/a.ts.\n",
      ),
    ).toBe("The watcher did not see src/a.ts.");
    expect(restartReasonIn("no restart message")).toBe("");
  });
  it("allows thirty rapid restarts for different contents of one file", () => {
    let time = 1000;
    const guard = createRestartGuard({ now: () => time });
    for (let i = 0; i < 40; i += 1) {
      guard.started();
      time += 9000;
      expect(guard.record("package.json changed.", String(i))).toBeNull();
    }
  });
  it("stops at four identical restarts even when each run lasts minutes", () => {
    let time = 1000;
    const guard = createRestartGuard({ now: () => time });
    const restart = () => {
      guard.started();
      time += 600_000;
      return guard.record("package.json changed.", "one");
    };
    expect([restart(), restart(), restart()]).toEqual([null, null, null]);
    expect(restart()).toContain("4 times in a row");
  });
  it("increases the delay up to thirty seconds and resets it after a quiet run", () => {
    let time = 1000;
    const guard = createRestartGuard({ now: () => time });
    const delays: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      guard.started();
      time += 9000;
      guard.record("package.json changed.", String(i));
      delays.push(guard.delayMs());
    }
    expect(delays).toEqual([
      0, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000,
    ]);
    guard.started();
    time += 30_000;
    guard.record("package.json changed.", "final");
    expect(guard.delayMs()).toBe(0);
  });
  it("stops after repeated restarts for the same reason and file contents", () => {
    let time = 1000;
    const guard = createRestartGuard({
      now: () => time,
    });
    expect(guard.record("The watcher did not see src/a.ts.", "one")).toBeNull();
    time += 10_000;
    expect(guard.record("The watcher did not see src/a.ts.", "one")).toBeNull();
    time += 10_000;
    expect(guard.record("The watcher did not see src/a.ts.", "one")).toBeNull();
    time += 10_000;
    expect(guard.record("The watcher did not see src/a.ts.", "one")).toContain(
      "4 times in a row",
    );
  });
  it("backs off when the reasons alternate", () => {
    let time = 1000;
    const guard = createRestartGuard({ now: () => time });
    for (let i = 0; i < 29; i += 1) {
      time += 12_000;
      expect(guard.record(i % 2 === 0 ? "A" : "B", "same")).toBeNull();
    }
    time += 12_000;
    expect(guard.record("B", "same")).toBeNull();
    expect(guard.delayMs()).toBe(30_000);
  });
  it("does not end the review of somebody who edits for an hour", () => {
    let time = 1000;
    const guard = createRestartGuard({ now: () => time });
    const editAfter = (ms: number, reason: string, state: string) => {
      guard.started();
      time += ms;
      return guard.record(reason, state);
    };
    // One file again and again, as fast as Storybook starts.
    for (let i = 0; i < 20; i += 1)
      expect(editAfter(9000, "package.json changed.", String(i))).toBeNull();
    // Many files, each one once.
    for (let i = 0; i < 200; i += 1)
      expect(
        editAfter(9000, `src/c${i}.tsx can take over an import.`, "same"),
      ).toBeNull();
    // Edits after long pauses can change the contents too.
    for (let i = 0; i < 40; i += 1)
      expect(editAfter(90_000, "package.json changed.", String(i))).toBeNull();
  });
  it("counts from the start of Storybook, however long the start takes", () => {
    let time = 1000;
    const guard = createRestartGuard({ now: () => time });
    const loop = () => {
      time += 50_000;
      guard.started();
      time += 15_000;
      return guard.record("src/a.ts is gone.", "missing");
    };
    expect([loop(), loop(), loop()]).toEqual([null, null, null]);
    expect(loop()).toMatch(/Last reason: src\/a\.ts is gone\.$/);
  });
  it("knows from the file whether somebody edited it", () => {
    const app = mkdtempSync(join(tmpdir(), "design-kit-guard-"));
    try {
      const read = () => restartStateOf(app, "package.json changed.");
      expect(read()).toBe("missing");
      writeFileSync(join(app, "package.json"), "{}");
      const first = read();
      expect(restartStateOf(app, "The watcher did not see package.json.")).toBe(
        first,
      );
      writeFileSync(join(app, "package.json"), "{ }");
      expect(read()).not.toBe(first);
      expect(
        restartStateOf(app, "The package a changed from 1.0.0 to 2.0.0."),
      ).toBe("");
    } finally {
      rmSync(app, { recursive: true });
    }
  });
  it("resets the repeat count when the reason or contents change", () => {
    const guard = createRestartGuard();
    for (let i = 0; i < 10; i += 1) {
      expect(guard.record("A.", "first")).toBeNull();
      expect(guard.record("A.", "second")).toBeNull();
      expect(guard.record("B.", "second")).toBeNull();
    }
    expect(guard.record("B.", "")).toBeNull();
    expect(guard.record("B.", "second")).toBeNull();
    expect(guard.record("B.", "second")).toBeNull();
    expect(guard.record("B.", "second")).toBeNull();
    expect(guard.record("B.", "second")).toContain("4 times in a row");
  });
  it("reads the installed file state captured by the addon", () => {
    expect(
      restartDetailsIn(
        'Design-Kit restart: {"kind":"package","file":"node_modules/dep/p.js","state":"abc"}',
      ),
    ).toEqual({ cause: { kind: "package" }, state: "abc" });
  });
});
