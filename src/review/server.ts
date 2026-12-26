import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { join } from "node:path";
import { REVIEW_PROPS_PATH } from "../storybook/review-plugin";
import { PAGE_PATHS } from "./address";
import { listItems } from "./items";
import { DEVICES, type ReviewProject } from "./project";

const ASSETS: Readonly<Record<string, string>> = {
  "studio.js": "text/javascript; charset=utf-8",
  "studio.css": "text/css; charset=utf-8",
};
const STORYBOOK_TIMEOUT_MS = 60_000;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ReviewServerOptions {
  /** 0 picks a free port. */
  port: number;
  /** Folder with the built studio.js and studio.css. */
  assets: string;
  project: Pick<ReviewProject, "name" | "colorSchemes">;
  paths: Parameters<typeof listItems>[1];
}

export interface ReviewServer {
  origin: string;
  /** Private link. It signs the browser in with a cookie. */
  url: string;
  /** Until this call, the server answers no request for the project. */
  setStorybook: (origin: string) => void;
  close: () => Promise<void>;
}

/** Serves the studio on the loopback interface. Rejects when the port is busy. */
export async function startReviewServer(
  options: ReviewServerOptions,
): Promise<ReviewServer> {
  const token = randomBytes(24).toString("hex");
  let storybook: string | null = null;
  let host = "";
  let origin = "";

  async function ask(path: string): Promise<unknown> {
    if (!storybook) throw new HttpError(503, "Storybook is still starting.");
    let response: Response;
    try {
      response = await fetch(storybook + path, {
        signal: AbortSignal.timeout(STORYBOOK_TIMEOUT_MS),
      });
    } catch {
      throw new HttpError(502, "Storybook did not answer.");
    }
    const text = await response.text();
    if (!response.ok)
      throw new HttpError(
        502,
        `Storybook returned HTTP ${response.status}. ${text.slice(0, 2000)}`,
      );
    try {
      return JSON.parse(text);
    } catch {
      throw new HttpError(502, `Storybook returned no JSON for ${path}.`);
    }
  }

  async function route(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    // Another site can point its own name at this address.
    if (request.headers.host !== host)
      throw new HttpError(403, "Unknown host.");
    if (request.method !== "GET")
      throw new HttpError(405, "Only GET is allowed.");
    const url = new URL(request.url ?? "/", origin);
    const { pathname } = url;
    const cookie = `design_kit_review_${new URL(origin).port}`;

    if (pathname.startsWith("/open/")) {
      const rest = pathname.slice("/open/".length);
      const end = rest.indexOf("/");
      if (!isSame(end === -1 ? rest : rest.slice(0, end), token))
        throw new HttpError(401, "This link is not valid.");
      const path = end === -1 ? "/" : rest.slice(end);
      // Any other path could send the browser to another site.
      const target = isPagePath(path) ? path + url.search : "/";
      response.writeHead(303, {
        Location: target,
        "Set-Cookie": `${cookie}=${token}; HttpOnly; SameSite=Lax; Path=/`,
      });
      response.end();
      return;
    }

    const signedIn = (request.headers.cookie ?? "")
      .split("; ")
      .some(
        (part) =>
          part.startsWith(`${cookie}=`) &&
          isSame(part.slice(cookie.length + 1), token),
      );
    const isPage = pathname === "/" || isPagePath(pathname);
    if (!signedIn) {
      if (!isPage) throw new HttpError(401, "Open the private link first.");
      send(response, 401, "text/html; charset=utf-8", CLOSED_PAGE);
      return;
    }
    if (isPage) {
      response.setHeader(
        "Content-Security-Policy",
        `default-src 'self'; img-src 'self' data:; frame-src ${storybook ?? "'none'"}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
      );
      send(response, 200, "text/html; charset=utf-8", STUDIO_PAGE);
      return;
    }
    const asset = pathname.startsWith("/assets/")
      ? pathname.slice("/assets/".length)
      : "";
    const type = Object.hasOwn(ASSETS, asset) ? ASSETS[asset] : undefined;
    if (type) {
      send(response, 200, type, await readFile(join(options.assets, asset)));
      return;
    }
    if (pathname === "/api/project") {
      const index = await ask("/index.json");
      sendJson(response, 200, {
        ...options.project,
        storybook: storybook ?? "",
        devices: DEVICES,
        items: listItems(index, options.paths),
      } satisfies ReviewProject);
      return;
    }
    if (pathname === "/api/props") {
      const id = encodeURIComponent(url.searchParams.get("id") ?? "");
      sendJson(response, 200, await ask(`${REVIEW_PROPS_PATH}?id=${id}`));
      return;
    }
    throw new HttpError(404, "Not found.");
  }

  const server = createServer((request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    route(request, response).catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const status = error instanceof HttpError ? error.status : 500;
      sendJson(response, status, {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (typeof address !== "object" || address === null)
    throw new Error("The review server has no port.");
  host = `127.0.0.1:${address.port}`;
  origin = `http://${host}`;

  return {
    origin,
    url: `${origin}/open/${token}`,
    setStorybook: (next) => {
      storybook = next;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function isPagePath(path: string): boolean {
  return PAGE_PATHS.some((start) => path.startsWith(start));
}

function isSame(given: string, expected: string): boolean {
  const [a, b] = [Buffer.from(given), Buffer.from(expected)];
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(
  response: ServerResponse,
  status: number,
  type: string,
  body: string | Buffer,
): void {
  response.writeHead(status, { "Content-Type": type });
  response.end(body);
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  send(
    response,
    status,
    "application/json; charset=utf-8",
    JSON.stringify(body),
  );
}

const STUDIO_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Design-Kit review</title>
    <link rel="icon" href="data:," />
    <link rel="stylesheet" href="/assets/studio.css" />
    <script type="module" src="/assets/studio.js"></script>
  </head>
  <body><div id="studio"></div></body>
</html>
`;

const CLOSED_PAGE = `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>Design-Kit review</title></head>
  <body>
    <h1>Open the private link first</h1>
    <p>The terminal that runs "design-kit review" shows the link. Each run has a new one.</p>
  </body>
</html>
`;
