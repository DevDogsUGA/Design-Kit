/**
 * The Vite plugin of the site preview. It adds the review script to the app's
 * pages, and lets the studio show them in frames.
 */
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import type { Plugin } from "vite";
import { REVIEW_FILES } from "../storybook/review-plugin";
import type { CloudflareTools } from "./site-cloudflare";
import type { SiteFrameOptions } from "./site-frame";
import type { KeptWrites } from "./site-writes";

/** Answers when the server is up. No route of an app starts like this. */
export const SITE_READY_PATH = "/__design-kit/ready";

const START = "virtual:design-kit-site";
const SCRIPT = "virtual:design-kit-site-script";

export function sitePlugin({
  script,
  cacheDir,
  writes,
  frame,
  check,
}: {
  /** Path of the built script for pages. */
  script: string;
  cacheDir: string;
  writes: Pick<KeptWrites, "find">;
  frame: SiteFrameOptions;
  /** Stops the start by throwing, before a plugin of the app starts anything. */
  check: CloudflareTools["check"];
}): Plugin {
  return {
    name: "design-kit:site",
    apply: "serve",
    enforce: "pre",
    config(config) {
      // The browser that the reviewer uses knows no certificate of the app, and
      // a fixed port belongs to the app's own server.
      const { server } = config;
      delete server?.https;
      if (typeof server?.hmr === "object") delete server.hmr;
      if (server?.ws && typeof server.ws === "object") delete server.ws;
      return {
        cacheDir,
        server: { open: false, watch: { ignored: REVIEW_FILES } },
      };
    },
    configResolved({ plugins, server }) {
      // A plugin of the app can set another host, and then other computers
      // could open the preview.
      server.host = "127.0.0.1";
      check(plugins);
    },
    configureServer({ middlewares }) {
      middlewares.use((request, response, next) => {
        if (request.url === SITE_READY_PATH) {
          response.writeHead(204).end();
          return;
        }
        letStudioFrame(response, {
          studio: frame.origin,
          own: `http://${request.headers.host}`,
          isPage: request.headers["sec-fetch-dest"] === "iframe",
        });
        next();
      });
    },
    resolveId(id, importer) {
      if (id === START || id === SCRIPT) return `\0${id}`;
      return importer ? writes.find(id, importer.replace(/\?.*$/, "")) : null;
    },
    load(id) {
      if (id === `\0${SCRIPT}`) return readFileSync(script, "utf8");
      if (id === `\0${START}`)
        return `import { startSiteFrame } from "${SCRIPT}";\nstartSiteFrame(${JSON.stringify(frame)});`;
      return null;
    },
    // Every page loads Vite's client first, also one that a server renders.
    transform(code, id) {
      const isClient = this.environment.config.consumer === "client";
      return isClient && /\/vite\/dist\/client\/client\.mjs/.test(id)
        ? { code: `import "${START}";\n${code}`, map: null }
        : null;
    },
  };
}

/**
 * An app can forbid frames, and a page can lead to another site before any
 * script runs. The studio's own policy blocks that site, so the frame would show
 * only an error of the browser.
 */
export function letStudioFrame(
  response: ServerResponse,
  { studio, own, isPage }: { studio: string; own: string; isPage: boolean },
) {
  const { writeHead, end } = response;
  let outside: string | null = null;
  function send(status: number, ...rest: unknown[]): ServerResponse {
    const headers = rest.at(-1);
    if (Array.isArray(headers)) {
      const pairs: unknown[] = headers.every(Array.isArray)
        ? headers.flat()
        : headers;
      for (let index = 0; index < pairs.length; index += 2)
        response.appendHeader(String(pairs[index]), String(pairs[index + 1]));
    } else if (typeof headers === "object" && headers !== null)
      for (const [name, value] of Object.entries(headers))
        if (value !== undefined) response.setHeader(name, value);
    response.removeHeader("X-Frame-Options");
    const policy = response.getHeader("Content-Security-Policy");
    response.setHeader(
      "Content-Security-Policy",
      framePolicy(policy, `frame-ancestors 'self' ${studio}`),
    );
    const location = response.getHeader("Location");
    if (isPage && status >= 300 && status < 400 && location) {
      const target = String(location);
      const url = URL.canParse(target, own) ? new URL(target, own) : null;
      if (url && url.origin !== own) {
        outside = outsidePage(url.href, studio);
        for (const name of ["Location", "Content-Length", "Content-Encoding"])
          response.removeHeader(name);
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.setHeader(
          "Content-Security-Policy",
          `frame-ancestors ${studio}`,
        );
        return writeHead.call(response, 200);
      }
    }
    if (typeof rest[0] === "string") response.statusMessage = rest[0];
    return writeHead.call(response, status);
  }
  response.writeHead = send;
  response.end = (...body: unknown[]) => {
    if (!response.headersSent) response.writeHead(response.statusCode);
    return Reflect.apply(end, response, outside === null ? body : [outside]);
  };
}

/** Each policy of a list applies, so every one gets the same rule for frames. */
function framePolicy(
  policy: ReturnType<ServerResponse["getHeader"]>,
  frames: string,
): string | string[] {
  if (policy === undefined || policy === "") return frames;
  const change = (text: string) =>
    [
      ...text
        .split(";")
        .map((rule) => rule.trim())
        .filter((rule) => rule && !/^frame-ancestors(\s|$)/i.test(rule)),
      frames,
    ].join("; ");
  return Array.isArray(policy) ? policy.map(change) : change(String(policy));
}

const ENTITIES: Readonly<Record<string, string>> = {
  ...{ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" },
};

function outsidePage(url: string, studio: string): string {
  const text = url.replace(/[&<>"]/g, (sign) => ENTITIES[sign] ?? sign);
  const message = { channel: "design-kit-review", type: "outside", url };
  // "<" could end the script.
  const values = [message, studio].map((value) =>
    JSON.stringify(value).replaceAll("<", "\\u003c"),
  );
  return `<!doctype html>
<meta charset="utf-8">
<title>Another site</title>
<body style="font: 16px/1.5 system-ui, sans-serif; margin: 40px; overflow-wrap: anywhere">
<p>This page leads to another site: ${text}</p>
<script>parent.postMessage(${values.join(", ")})</script>
`;
}
