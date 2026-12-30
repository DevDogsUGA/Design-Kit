import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import {
  createServer,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createViteServer } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listenOnlyHere } from "../../src/review/site-host";
import { letStudioFrame, sitePlugin } from "../../src/review/site-plugin";

const STUDIO = "http://127.0.0.1:4400";
function portOf(one: Server): number {
  const address = one.address();
  if (typeof address !== "object" || !address) throw new Error("No port.");
  return address.port;
}
let server: HttpServer | null = null;
afterEach(() => server?.close());

/** Asks for a page of an app that answers with `answer`. */
async function open(answer: (response: ServerResponse) => void, isPage = true) {
  server = createServer((request, response) => {
    letStudioFrame(response, {
      ...{ studio: STUDIO, own: `http://${request.headers.host}`, isPage },
    });
    answer(response);
  });
  await new Promise<void>((done) => server?.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("No port.");
  const response = await fetch(`http://127.0.0.1:${address.port}/`, {
    redirect: "manual",
  });
  const { headers, status } = response;
  return {
    status,
    policy: headers.get("content-security-policy"),
    get: (name: string) => headers.get(name),
    text: await response.text(),
  };
}

it("checks the app's plugins before one of them starts anything", async () => {
  let names: string[] = [];
  let hasStarted = false;
  const start = createViteServer({
    ...{ configFile: false, envFile: false, logLevel: "silent" },
    root: import.meta.dirname,
    server: { middlewareMode: true, ws: false },
    plugins: [
      {
        name: "app",
        enforce: "pre",
        configureServer() {
          hasStarted = true;
        },
      },
      sitePlugin({
        ...{ script: "", cacheDir: join(tmpdir(), "design-kit-vite") },
        writes: { find: () => null },
        frame: { origin: STUDIO, theme: null },
        check(plugins) {
          names = plugins.map(({ name }) => name);
          throw new Error("Not allowed.");
        },
      }),
    ],
  });
  await expect(start).rejects.toThrow("Not allowed.");
  expect(names).toContain("app");
  expect(hasStarted).toBe(false);
});

describe("a server of the preview", () => {
  let allow = () => {};
  beforeEach(() => {
    allow = listenOnlyHere();
  });
  afterEach(() => allow());

  it("stays on this computer, whatever a plugin of the app sets last", async () => {
    const listen = vi.spyOn(Server.prototype, "listen");
    const free = createServer().listen(0);
    await once(free, "listening");
    const port = portOf(free);
    await new Promise((done) => free.close(done));
    listen.mockClear();
    const vite = await createViteServer({
      ...{ configFile: false, envFile: false, logLevel: "silent" },
      root: import.meta.dirname,
      server: { host: "127.0.0.1", port: 0, watch: null },
      plugins: [
        sitePlugin({
          ...{ script: "", cacheDir: join(tmpdir(), "design-kit-vite") },
          writes: { find: () => null },
          frame: { origin: STUDIO, theme: null },
          check: () => {},
        }),
        {
          name: "app",
          enforce: "post",
          config: () => ({ server: { host: "0.0.0.0" } }),
          configResolved({ server }) {
            server.host = true;
            // Vite then starts a server of its own for its WebSocket.
            server.ws = { port, host: "0.0.0.0" };
          },
        },
      ],
    });
    /** The addresses of every server that listens now. */
    const addresses = () => {
      const servers = new Set(listen.mock.contexts);
      return [...servers].flatMap((one) => {
        const address = one instanceof Server ? one.address() : null;
        return typeof address === "object" && address ? [address] : [];
      });
    };
    const isHere = () => {
      const own = vite.httpServer?.address();
      expect(own).toMatchObject({ address: "127.0.0.1" });
      expect(addresses()).toContainEqual(own);
      expect(addresses().map((one) => one.port)).toContain(port);
      for (const { address } of addresses()) expect(address).toBe("127.0.0.1");
    };
    try {
      await vite.listen();
      await vi.waitFor(isHere);
      await vite.restart();
      await vi.waitFor(isHere);
    } finally {
      await vite.close();
      listen.mockRestore();
    }
  });

  it.each<[string, (server: Server) => void, string]>([
    ["a port", (one) => one.listen(0), "127.0.0.1"],
    ["a port as text", (one) => one.listen("0"), "127.0.0.1"],
    ["nothing", (one) => one.listen(), "127.0.0.1"],
    ["a public host", (one) => one.listen(0, "0.0.0.0", 5), "127.0.0.1"],
    ["a public host of IPv6", (one) => one.listen(0, "::"), "127.0.0.1"],
    ["a port and a backlog", (one) => one.listen(0, 5), "127.0.0.1"],
    ["options", (one) => one.listen({ port: 0 }), "127.0.0.1"],
    [
      "options with a host",
      (one) => one.listen({ port: 0, host: "0.0.0.0", exclusive: true }),
      "127.0.0.1",
    ],
  ])("that gets %s listens on this computer", async (_, start, wanted) => {
    const one = createServer();
    start(one);
    await once(one, "listening");
    expect(one.address()).toMatchObject({ address: wanted });
    one.close();
  });

  it("still calls the function that waits for it", async () => {
    for (const start of [
      (one: Server, done: () => void) => one.listen(done),
      (one: Server, done: () => void) => one.listen(0, done),
      (one: Server, done: () => void) => one.listen({ port: 0 }, done),
    ]) {
      const one = createServer();
      await new Promise<void>((done) => start(one, done));
      expect(one.address()).toMatchObject({ address: "127.0.0.1" });
      one.close();
    }
  });

  it.skipIf(process.platform === "win32")(
    "that listens on a file keeps it",
    async () => {
      const folder = mkdtempSync(join(tmpdir(), "design-kit-socket-"));
      const file = join(folder, "a.sock");
      for (const target of [file, { path: file }]) {
        const one = createServer().listen(target);
        await once(one, "listening");
        expect(one.address()).toBe(file);
        await new Promise((done) => one.close(done));
      }
      rmSync(folder, { recursive: true });
    },
  );
});

describe("the headers of a page", () => {
  it("let only the studio and the app itself frame it", async () => {
    const page = await open((response) => {
      response.setHeader("X-Frame-Options", "DENY");
      response.end("page");
    });
    expect(page.policy).toBe(`frame-ancestors 'self' ${STUDIO}`);
    expect(page.get("x-frame-options")).toBeNull();
    expect(page.text).toBe("page");
  });

  it("keep the other rules of the app, however it writes them", async () => {
    const policy = "default-src 'self'; frame-ancestors 'none'";
    const wanted = `default-src 'self'; frame-ancestors 'self' ${STUDIO}`;
    const answers: ((response: ServerResponse) => void)[] = [
      (response) =>
        response
          .writeHead(201, { "content-security-policy": policy, "X-A": "b" })
          .end(),
      (response) =>
        response
          .writeHead(201, "Made", [
            "Content-Security-Policy",
            policy,
            "X-A",
            "b",
          ])
          .end(),
    ];
    for (const answer of answers) {
      const page = await open(answer);
      expect(page).toMatchObject({ status: 201, policy: wanted });
      expect(page.get("x-a")).toBe("b");
      server?.close();
    }
  });
});

describe("a redirect", () => {
  it("inside the site goes on", async () => {
    const page = await open((response) =>
      response.writeHead(307, { Location: "/login?next=/a" }).end(),
    );
    expect(page.status).toBe(307);
    expect(page.get("location")).toBe("/login?next=/a");
  });

  it("to another site says where it leads", async () => {
    const url = 'https://example.com/a?b=<script>&c="d"';
    const redirect = (response: ServerResponse) =>
      response.writeHead(302, { Location: url, "Content-Length": 2 }).end("ok");
    const page = await open(redirect);
    expect(page.status).toBe(200);
    expect(page.get("location")).toBeNull();
    expect(page.text).toContain("https://example.com/a?b=");
    expect(page.text.match(/<script>/g)).toHaveLength(1);
    expect(page.text).toContain('"type":"outside"');
    server?.close();
    // Only the page of a frame gets this. The app's own requests do not.
    expect((await open(redirect, false)).status).toBe(302);
  });
});
