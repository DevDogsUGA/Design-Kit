import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createViteServer } from "vite";
import { afterEach, describe, expect, it } from "vitest";
import { letStudioFrame, sitePlugin } from "../../src/review/site-plugin";

const STUDIO = "http://127.0.0.1:4400";
let server: Server | null = null;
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

it("stays on this computer when a plugin of the app sets a public host", async () => {
  const vite = await createViteServer({
    ...{ configFile: false, envFile: false, logLevel: "silent" },
    root: import.meta.dirname,
    server: { host: "127.0.0.1", port: 0, ws: false, watch: null },
    plugins: [
      {
        name: "app",
        config: () => ({ server: { host: "0.0.0.0" } }),
      },
      sitePlugin({
        ...{ script: "", cacheDir: join(tmpdir(), "design-kit-vite") },
        writes: { find: () => null },
        frame: { origin: STUDIO, theme: null },
        check: () => {},
      }),
    ],
  });
  try {
    await vite.listen();
    expect(vite.httpServer?.address()).toMatchObject({ address: "127.0.0.1" });
  } finally {
    await vite.close();
  }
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
