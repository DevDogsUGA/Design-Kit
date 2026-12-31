import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { join } from "node:path";
import { REVIEW_PROPS_PATH } from "../storybook/review-settings";
import { type DesignKitConfig, readDesignKitConfig } from "../core/config";
import { formatDesignKitCommand } from "../core/paths";
import type { RunCommand } from "../core/transaction";
import { dependsOnPreviews, parseAction } from "./actions";
import { PAGE_PATHS } from "./address";
import {
  type AppFiles,
  createReviewBook,
  OLD_PREVIEW,
  type ReviewBook,
} from "./book";
import {
  type ActionResult,
  type OldPreviewResult,
  PRIVATE_FOLDER,
} from "./contract";
import { PREVIEW_FILES_PATH } from "./frame-messages";
import { HttpError } from "./http-error";
import { type ChangedFile, createItemFiles } from "./item-files";
import { parseReport } from "./preview-report";
import { createPreparedPackages } from "./prepared-packages";
import { createPreviewRestarts } from "./preview-restarts";
import { RUN_HEADER, type StudioProject } from "./project";
import { parseSettingsRequest, readPreviews, readSettings } from "./settings";
import type { SiteState } from "./site";
import { createSiteProcess, type SiteProcess } from "./site-process";
import { readThemeSwitch } from "./site-theme";
import { createStorybookLink } from "./storybook-link";

const ASSETS: Readonly<Record<string, string>> = {
  "studio.js": "text/javascript; charset=utf-8",
  "studio.css": "text/css; charset=utf-8",
};
const MAX_BODY_BYTES = 1024 * 1024;
/** For agents. It has a token of its own, and never reads the cookie. */
export const MCP_PATH = "/mcp";
const SETTINGS_PATH = `${PRIVATE_FOLDER}/settings`;
const SITE_STATE_PATH = `${PRIVATE_FOLDER}/site`;
/** The studio changes something through these. */
const ACTION_PATHS = [
  `${PRIVATE_FOLDER}/review`,
  SETTINGS_PATH,
  SITE_STATE_PATH,
];

export interface ReviewServerOptions {
  /** 0 picks a free port. */
  port: number;
  /** Folder with the built studio.js and studio.css. */
  assets: string;
  /** Folder of the app, with design-kit.json. */
  appDir: string;
  config: DesignKitConfig;
  project: Pick<StudioProject, "name">;
  /** Replacements for the app's files and for Git in tests. */
  files?: AppFiles;
  runCommand?: RunCommand;
  /** Another program than the built one for the site, in tests. */
  siteProgram?: string;
  /**
   * A result counts only while the files behind its preview are as they were
   * when Storybook started. `beforeStart` then has to run before each start.
   */
  followPreviews?: boolean;
  onRestart?: (change: ChangedFile) => void;
}

export interface ReviewServer {
  origin: string;
  /** Private link. It signs the browser in with a cookie. */
  url: string;
  /** For agents, in an Authorization header. It gives none of the reviewer's rights. */
  agentToken: string;
  /** The review, for a server of agent tools in this process. */
  book: ReviewBook;
  /**
   * Storybook works. Until the first call, the server answers no request for the
   * project.
   */
  setStorybook: (origin: string) => void;
  /**
   * Storybook has ended and starts again on the same address. Nothing that an
   * older preview says counts after this call.
   */
  restartStorybook: () => void;
  /**
   * Remembers every file behind the previews. Start Storybook right after it.
   * The answer says whether Vite has to prepare the installed packages again.
   */
  beforeStart: () => Promise<{ forcePackages: boolean }>;
  /** Waits for a running approval, so its files are complete or restored. */
  close: () => Promise<void>;
}

/** Serves the studio on the loopback interface. Rejects when the port is busy. */
export async function startReviewServer(
  options: ReviewServerOptions,
): Promise<ReviewServer> {
  const token = randomBytes(24).toString("hex");
  const agentToken = randomBytes(24).toString("hex");
  const storybook = createStorybookLink();
  let host = "";
  let origin = "";

  const files = options.followPreviews
    ? createItemFiles({
        appDir: options.appDir,
        ...(options.runCommand && { run: options.runCommand }),
      })
    : null;
  const packages = createPreparedPackages(options.appDir);
  const book = createReviewBook({
    appDir: options.appDir,
    config: options.config,
    readIndex: storybook.readIndex,
    ...(files && {
      previews: {
        files,
        requestRestart: (item) => restarts?.request(item),
        async refresh() {
          const report = parseReport(await storybook.peek(PREVIEW_FILES_PATH));
          if (report) files.report(report);
          return report !== null;
        },
      },
    }),
    ...(options.files && { files: options.files }),
    ...(options.runCommand && { runCommand: options.runCommand }),
  });

  const restarts =
    files &&
    options.onRestart &&
    createPreviewRestarts({
      inspect: book.inspectPreviews,
      restart(change) {
        storybook.restarting();
        options.onRestart?.(change);
      },
    });

  let site: SiteProcess | null = null;
  async function readSite(): Promise<SiteState> {
    if (!site) throw new HttpError(503, "The studio is still starting.");
    const pages = await book.readSitePages();
    return { ...site.state(), pages };
  }

  async function readPropTypes(component: string): Promise<unknown> {
    try {
      return await storybook.ask(
        `${REVIEW_PROPS_PATH}?id=${encodeURIComponent(component)}`,
      );
    } catch (error) {
      // An item can leave the app while its question waits for the next start.
      const index = await storybook.readIndex().catch(() => null);
      if (index === null || hasComponent(index, component)) throw error;
      return { argTypes: {} };
    }
  }

  async function answerAgent(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    // A program sends no origin. A web page always does.
    const { origin: from, authorization = "" } = request.headers;
    if (from !== undefined && from !== origin)
      throw new HttpError(403, "Only a program on this computer can use this.");
    if (!isSame(authorization, `Bearer ${agentToken}`)) {
      response.setHeader("WWW-Authenticate", "Bearer");
      throw new HttpError(
        401,
        'This token is not valid. Connect with "design-kit mcp", which finds the current one.',
      );
    }
    if (request.method !== "POST") {
      response.setHeader("Allow", "POST");
      throw new HttpError(405, "Only POST is allowed.");
    }
    const body = await readJson(request, response);
    book.noteAgent();
    // An agent that leaves must not keep a wait open.
    const left = new AbortController();
    response.on("close", () => left.abort());
    // Most reviews have no agent, so the SDK loads only here.
    const { answerMcp } = await import("./mcp");
    const headers = Object.entries(request.headersDistinct).flatMap(
      ([name, values = []]) =>
        values.map((value): [string, string] => [name, value]),
    );
    const answer = await answerMcp(
      { book, origin },
      new Request(origin + MCP_PATH, {
        ...{ method: "POST", headers, signal: left.signal },
      }),
      body,
    );
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    response.end(await answer.text());
  }

  async function route(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    // Another site can point its own name at this address.
    if (request.headers.host !== host)
      throw new HttpError(403, "Unknown host.");
    const url = new URL(request.url ?? "/", origin);
    const { pathname } = url;
    if (pathname === MCP_PATH) return answerAgent(request, response);
    const isAction =
      request.method === "POST" && ACTION_PATHS.includes(pathname);
    if (request.method !== "GET" && !isAction)
      throw new HttpError(405, "Only GET is allowed.");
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
        "Set-Cookie": `${cookie}=${token}; HttpOnly; SameSite=Lax; Path=${PRIVATE_FOLDER}/`,
      });
      response.end();
      return;
    }

    // The page and its two files hold nothing private. The page shows the 401
    // of its first request.
    if (pathname === "/" || isPagePath(pathname)) {
      response.setHeader(
        "Content-Security-Policy",
        `default-src 'self'; img-src 'self' data:; frame-src ${[storybook.origin(), site?.origin].filter(Boolean).join(" ") || "'none'"}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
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
    const signedIn = (request.headers.cookie ?? "")
      .split("; ")
      .some(
        (part) =>
          part.startsWith(`${cookie}=`) &&
          isSame(part.slice(cookie.length + 1), token),
      );
    if (!pathname.startsWith(`${PRIVATE_FOLDER}/`))
      throw new HttpError(404, "Not found.");
    if (!signedIn)
      throw new HttpError(
        401,
        'Open the private link first. The terminal that runs "design-kit review" shows it. Each run has a new one.',
      );
    if (isAction) {
      // A cookie has no port, so a page on another port of this computer also
      // sends it. The browser adds this header, and no page can change it.
      if (request.headers.origin !== origin)
        throw new HttpError(403, "Only the studio can send an action.");
      const body = await readJson(request, response);
      if (pathname === SETTINGS_PATH) {
        const settings = parseSettingsRequest(body);
        if (!settings.ok) throw new HttpError(400, settings.error);
        sendJson(response, 200, await book.saveSettings(settings.request));
        return;
      }
      if (pathname === SITE_STATE_PATH) {
        const type =
          typeof body === "object" && body !== null && "type" in body
            ? body.type
            : null;
        if (type === "start") site?.start();
        else if (type === "stop") await site?.stop();
        else throw new HttpError(400, '"type" must be "start" or "stop".');
        sendJson(response, 200, await readSite());
        return;
      }
      const action = parseAction(body);
      if (!action.ok) throw new HttpError(400, action.error);
      const run = request.headersDistinct[RUN_HEADER]?.[0];
      const isOld =
        dependsOnPreviews(action.action) && !storybook.isCurrent(run);
      const result = isOld
        ? null
        : await book.act(action.action, { role: "reviewer" }, () =>
            storybook.isCurrent(run),
          );
      // The page runs a check again when an answer has no state. So Storybook
      // can also end while the action waits.
      const answer: ActionResult | OldPreviewResult =
        result === null || (!result.ok && result.isFromOldPreview)
          ? { ok: false, error: OLD_PREVIEW, isFromOldPreview: true }
          : result;
      sendJson(response, 200, answer);
      return;
    }
    if (pathname === `${PRIVATE_FOLDER}/project`) {
      const from = storybook.origin();
      if (!from) throw new HttpError(503, "Storybook is still starting.");
      sendJson(response, 200, {
        ...options.project,
        storybook: from,
        mcpCommand: formatDesignKitCommand(options.appDir, "mcp"),
      } satisfies StudioProject);
      return;
    }
    if (pathname === `${PRIVATE_FOLDER}/storybook`) {
      const state = storybook.state();
      const { searchParams } = url;
      const item = searchParams.get("item");
      const client = searchParams.get("studio");
      if (client && client.length <= 64)
        restarts?.watch(client, item && item.length <= 512 ? item : null);
      const file = item && restarts?.waitingFor(item);
      sendJson(
        response,
        200,
        state && file ? { ...state, waitingFor: { item, file } } : state,
      );
      return;
    }
    if (pathname === `${PRIVATE_FOLDER}/review`) {
      const state = await book.readState();
      if (url.searchParams.get("revision") === String(state.revision)) {
        response.writeHead(204);
        response.end();
      } else sendJson(response, 200, state);
      return;
    }
    if (pathname === `${PRIVATE_FOLDER}/review/approval`) {
      const plan = await book.planApproval(url.searchParams.get("item") ?? "");
      if (!plan) throw new HttpError(404, "There is no such item.");
      sendJson(response, 200, plan);
      return;
    }
    if (pathname === `${PRIVATE_FOLDER}/review/withdrawal`) {
      const plan = await book.planWithdrawal(
        url.searchParams.get("item") ?? "",
      );
      if (!plan) throw new HttpError(404, "There is no such item.");
      sendJson(response, 200, plan);
      return;
    }
    if (pathname === SETTINGS_PATH) {
      sendJson(response, 200, readSettings(options.appDir));
      return;
    }
    if (pathname === SITE_STATE_PATH) {
      sendJson(response, 200, await readSite());
      return;
    }
    if (pathname === `${SETTINGS_PATH}/reopened`) {
      const previews = readPreviews(options.config, url.searchParams);
      sendJson(response, 200, {
        reopened: previews && (await book.countReopened(previews)),
      });
      return;
    }
    if (pathname === `${PRIVATE_FOLDER}/props`) {
      const id = url.searchParams.get("id") ?? "";
      sendJson(response, 200, await readPropTypes(id));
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
  site = await createSiteProcess({
    ...{ appDir: options.appDir, studioOrigin: origin },
    program:
      options.siteProgram ?? join(options.assets, "../review-site-server.js"),
    script: join(options.assets, "site-frame.js"),
    readTheme: () => readThemeSwitch(options.appDir),
    allowsRemoteBindings: () =>
      readDesignKitConfig(options.appDir).review?.remoteBindings === true,
  });

  return {
    origin,
    url: `${origin}/open/${token}`,
    agentToken,
    book,
    setStorybook(next) {
      packages.save();
      storybook.started(next);
      restarts?.started();
    },
    restartStorybook() {
      restarts?.starting();
      storybook.restarting();
    },
    async beforeStart() {
      if (!files) return { forcePackages: false };
      const forcePackages = packages.mustPrepare(await files.takeSnapshot());
      files.start();
      return { forcePackages };
    },
    close: async () => {
      restarts?.starting();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await Promise.all([book.close(), site?.close()]);
    },
  };
}

const hasComponent = (index: unknown, component: string): boolean =>
  typeof index === "object" &&
  index !== null &&
  "entries" in index &&
  typeof index.entries === "object" &&
  index.entries !== null &&
  Object.keys(index.entries).some((id) => id.startsWith(`${component}--`));

/** Reads a JSON body and stops as soon as it is too large. */
async function readJson(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<unknown> {
  const type = request.headers["content-type"] ?? "";
  if (type.split(";")[0]?.trim().toLowerCase() !== "application/json")
    throw new HttpError(415, "Send the action as application/json.");
  const chunks: Buffer[] = [];
  let length = 0;
  // Without this option, an error closes the connection before the answer.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length >= MAX_BODY_BYTES) {
      response.setHeader("Connection", "close");
      throw new HttpError(413, "The action must be smaller than 1 MB.");
    }
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "The action is not valid JSON.");
  }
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
