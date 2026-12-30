import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { startChildServer } from "../../src/review/child-server";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

describe("startChildServer", () => {
  it("does not accept a foreign HTTP server on the same port", async () => {
    const thief = createHttpServer((_, res) => {
      res.statusCode = 404;
      res.end("not storybook");
    });
    await new Promise<void>((done) => thief.listen(0, "127.0.0.1", done));
    const addr = thief.address();
    if (typeof addr !== "object" || !addr) throw new Error("no port");
    stops.push(
      () =>
        new Promise<void>((done) => {
          thief.close(() => done());
          thief.closeAllConnections();
        }),
    );

    await expect(
      startChildServer({
        name: "Storybook",
        args: ["-e", "setTimeout(() => process.exit(1), 100)"],
        cwd: tmpdir(),
        env: {},
        port: addr.port,
        path: "/index.json",
        signal: new AbortController().signal,
        fail: (message) => new Error(message),
      }),
    ).rejects.toThrow("Storybook did not start.");
  });

  it("fails immediately when the child exits while a silent TCP listener holds the port", async () => {
    const sockets = new Set<Socket>();
    const tcp = createNetServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    await new Promise<void>((done) => tcp.listen(0, "127.0.0.1", done));
    const addr = tcp.address();
    if (typeof addr !== "object" || !addr) throw new Error("no port");
    stops.push(
      () =>
        new Promise<void>((done) => {
          for (const socket of sockets) socket.destroy();
          tcp.close(() => done());
        }),
    );

    const start = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 3000);
    try {
      await expect(
        startChildServer({
          name: "Storybook",
          args: ["-e", "setTimeout(() => process.exit(1), 50)"],
          cwd: tmpdir(),
          env: {},
          port: addr.port,
          path: "/index.json",
          signal: ac.signal,
          fail: (message) => new Error(message),
        }),
      ).rejects.toThrow("Storybook did not start.");
      expect(Date.now() - start).toBeLessThan(1500);
    } finally {
      clearTimeout(timer);
    }
  });

  it("fails when the child exits while the readiness check is still waiting", async () => {
    const http = createHttpServer((_, res) => res.end("{}"));
    await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
    const address = http.address();
    if (typeof address !== "object" || !address) throw new Error("no port");
    stops.push(
      () =>
        new Promise<void>((done) => {
          http.close(() => done());
          http.closeAllConnections();
        }),
    );

    const start = Date.now();
    let checked = false;
    await expect(
      startChildServer({
        name: "Storybook",
        args: ["-e", "setTimeout(() => process.exit(1), 300)"],
        cwd: tmpdir(),
        env: {},
        port: address.port,
        path: "/index.json",
        signal: new AbortController().signal,
        check: async () => {
          checked = true;
          await new Promise((done) => setTimeout(done, 2000).unref());
          return true;
        },
        fail: (message) => new Error(message),
      }),
    ).rejects.toThrow("Storybook did not start.");
    expect(checked).toBe(true);
    expect(Date.now() - start).toBeLessThan(1500);
  });

  it("verifies the response with check before accepting a running server", async () => {
    const other = createHttpServer((_, res) => {
      res.statusCode = 200;
      res.end("{}");
    });
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    const addr = other.address();
    if (typeof addr !== "object" || !addr) throw new Error("no port");
    stops.push(
      () =>
        new Promise<void>((done) => {
          other.close(() => done());
          other.closeAllConnections();
        }),
    );

    await expect(
      startChildServer({
        name: "Storybook",
        args: ["-e", "setTimeout(() => process.exit(1), 100)"],
        cwd: tmpdir(),
        env: {},
        port: addr.port,
        path: "/index.json",
        signal: new AbortController().signal,
        check: (response) =>
          response.headers.get("x-design-kit-token") === "secret",
        fail: (message) => new Error(message),
      }),
    ).rejects.toThrow("Storybook did not start.");
  });
});
