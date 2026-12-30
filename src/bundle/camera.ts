/**
 * Opens stories of two built Storybooks in the Playwright of the app. Two builds
 * with the same code have to give the same image. So the page has no animations,
 * a fixed clock, a fixed order of random numbers, and no network but the files of
 * the build.
 */
import { once } from "node:events";
import { readFile, realpath } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { extname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Browser, BrowserType, Page } from "playwright";
import { isRecord } from "../review/values";
import { IMAGE_LIMITS } from "./images-file";
import { isInside } from "./output-folder";
import type { Camera, View } from "./take-images";

/** For one image, from the empty page to the file. */
const IMAGE_TIME_MS = 20_000;
/** A page that shows the same picture twice in this distance is ready. */
const STILL_MS = 150;
const MOST_TRIES = 20;
const CLOSE_TIME_MS = 5000;
const TIME = new Date("2026-01-01T12:00:00Z");

export interface OpenCamera extends Camera {
  close: () => Promise<void>;
}

/** Why there is no browser. `fix` says what a person can do. */
export class CameraError extends Error {
  override name = "CameraError";
}

const PACKAGES = ["playwright", "@playwright/test", "playwright-core"];

/** The Playwright of the app, or null. Design-Kit does not depend on it. */
export function findPlaywright(appDir: string): BrowserType | null {
  const app = createRequire(join(appDir, "package.json"));
  for (const name of PACKAGES)
    try {
      const found: unknown = app(name);
      if (hasChromium(found)) return found.chromium;
    } catch {
      // The app does not have this one.
    }
  return null;
}

const hasChromium = (value: unknown): value is { chromium: BrowserType } =>
  isRecord(value) &&
  typeof value.chromium === "object" &&
  value.chromium !== null &&
  "launch" in value.chromium;

export async function openCamera({
  chromium,
  storybooks,
  size,
  imageTime = IMAGE_TIME_MS,
  closeTime = CLOSE_TIME_MS,
}: {
  chromium: BrowserType;
  /** Folders with a built Storybook. */
  storybooks: Record<"base" | "head", string>;
  size: { width: number; height: number };
  imageTime?: number;
  closeTime?: number;
}): Promise<OpenCamera> {
  let shown = storybooks.head;
  // Both builds have the same address, because a story can show its own.
  const { server, origin } = await serve(() => shown);
  /** Nothing of the command may stop when the browser does. */
  const launch = () =>
    chromium.launch({
      // The server answers no other address, so it refuses each such request.
      proxy: { server: origin },
      ...{ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false },
    });
  let browser: Browser;
  /** It may still show a story, so nothing else can use the server. */
  let isStuck = false;
  try {
    browser = await launch();
  } catch (error) {
    server.close();
    throw new CameraError(
      `Playwright could not start Chromium. ${firstLine(error)}`,
      { cause: error },
    );
  }
  return {
    async take(side, view) {
      if (isStuck)
        throw new CameraError(
          "An earlier story blocked the browser, and it did not stop.",
        );
      if (!browser.isConnected()) browser = await launch();
      shown = storybooks[side];
      // Nothing of one image, such as its storage, reaches the next one.
      const opened = browser.newContext({
        viewport: size,
        deviceScaleFactor: 1,
        reducedMotion: "reduce",
        colorScheme: view.theme,
        locale: "en-US",
        timezoneId: "UTC",
        acceptDownloads: false,
      });
      const take = async () => {
        const context = await opened;
        await context.clock.setFixedTime(TIME);
        await context.addInitScript(makeRandomFixed);
        return photograph(await context.newPage(), origin, view);
      };
      try {
        const file = await within(imageTime, take());
        if (file) return file;
        throw new Error(
          `The story was not ready after ${imageTime / 1000} seconds.`,
        );
      } finally {
        const closing = opened.then((context) => context.close());
        const isClosed = await within(
          closeTime,
          closing.then(
            () => true,
            () => false,
          ),
        );
        // The next image then starts another browser.
        if (!isClosed) isStuck = !(await closeBrowser(browser, closeTime));
      }
    },
    async close() {
      if (!isStuck) await closeBrowser(browser, closeTime);
      server.closeAllConnections();
      server.close();
    },
  };
}

/**
 * False when it still runs. A page can block a browser for ever, and Playwright
 * then ends it with this process.
 */
async function closeBrowser(browser: Browser, time: number): Promise<boolean> {
  await within(
    time,
    browser.close().catch(() => {}),
  );
  return !browser.isConnected();
}

/** Null when the work takes longer. Its result, or its error, is then lost. */
async function within<T>(time: number, work: Promise<T>): Promise<T | null> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      work,
      sleep(time, null, { signal: timer.signal }),
    ]);
  } finally {
    timer.abort();
  }
}

const firstLine = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error))
    .replace(/^browserType\.launch: /, "")
    .split("\n")[0] ?? "";

// ---- One image

async function photograph(
  page: Page,
  origin: string,
  { id, viewMode, theme }: View,
): Promise<Buffer> {
  const url = new URL("/iframe.html", origin);
  url.searchParams.set("viewMode", viewMode);
  url.searchParams.set("id", id);
  // An app with one theme does not know this global, and ignores it.
  url.searchParams.set("globals", `theme:${theme}`);
  await page.goto(url.href, { waitUntil: "load", timeout: 0 });
  const handle = await page.waitForFunction(readEnd, undefined, { timeout: 0 });
  const problem = await handle.jsonValue();
  if (problem !== "ready")
    throw new Error(problem ?? "The story did not render.");
  await page.evaluate(waitForFiles);
  const { width, height } = await page.evaluate(measurePage);
  if (width > IMAGE_LIMITS.width || height > IMAGE_LIMITS.height)
    throw new Error(
      `The page is larger than ${IMAGE_LIMITS.width.toLocaleString("en")} by ${IMAGE_LIMITS.height.toLocaleString("en")} pixels.`,
    );
  const shoot = () =>
    page.screenshot({
      ...{ fullPage: true, animations: "disabled", caret: "hide" },
      ...{ type: "png", timeout: 0 },
    });
  let last = await shoot();
  for (let tries = 0; tries < MOST_TRIES; tries++) {
    await sleep(STILL_MS);
    const next = await shoot();
    if (next.equals(last)) return next;
    last = next;
  }
  throw new Error("The story did not stop moving.");
}

// The functions below run in the page. Playwright sends their text, so they use
// nothing from this file.

/** Numbers that look random, but are the same in each page. */
function makeRandomFixed(): void {
  let seed = 1;
  Math.random = () => {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed / 2_147_483_647;
  };
}

/** "ready", what went wrong, or null while the story still renders. */
function readEnd(): string | null {
  const channel: unknown = Reflect.get(window, "__STORYBOOK_ADDONS_CHANNEL__");
  if (typeof channel !== "object" || channel === null) return null;
  // Storybook's channel keeps the last arguments of every event.
  const data: unknown = Reflect.get(channel, "data");
  if (typeof data !== "object" || data === null) return null;
  for (const name of [
    ...["storyErrored", "storyThrewException", "playFunctionThrewException"],
    ...["unhandledErrorsWhilePlaying", "storyMissing", "configError"],
  ]) {
    const said: unknown = Reflect.get(data, name);
    if (!Array.isArray(said)) continue;
    const first: unknown = [said[0]].flat()[0];
    const text: unknown =
      typeof first === "object" && first !== null
        ? (Reflect.get(first, "message") ?? Reflect.get(first, "title"))
        : null;
    return typeof text === "string" && text !== ""
      ? `The story reported an error: ${text}`
      : "Storybook could not show the story.";
  }
  return "storyFinished" in data || "docsRendered" in data ? "ready" : null;
}

/** An image with `loading="lazy"` below the window never loads. */
async function waitForFiles(): Promise<void> {
  const images = [...document.images].filter(
    (image) => !image.complete && image.loading !== "lazy",
  );
  await Promise.all(
    images.map(
      (image) =>
        new Promise((done) => {
          image.addEventListener("load", done);
          image.addEventListener("error", done);
        }),
    ),
  );
  await document.fonts.ready;
}

function measurePage(): { width: number; height: number } {
  const { scrollWidth, scrollHeight } = document.documentElement;
  return { width: scrollWidth, height: scrollHeight };
}

// ---- The files

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
};

/**
 * Serves only this computer. It is also the proxy of the browser, which asks it
 * for every address, also from a service worker. It answers only for its own.
 */
async function serve(
  root: () => string,
): Promise<{ server: Server; origin: string }> {
  let origin = "";
  const server = createServer((request, response) => {
    void answer(request.url ?? "", origin, resolve(root())).then(
      ({ type, content }) => {
        response.setHeader("content-type", type);
        response.end(content);
      },
      () => {
        response.statusCode = 404;
        response.end();
      },
    );
  });
  // A proxy gets this for an address with https.
  server.on("connect", (_request, socket) => socket.destroy());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (typeof address !== "object" || address === null)
    throw new CameraError("The system gave no free port.");
  origin = `http://127.0.0.1:${address.port}`;
  return { server, origin };
}

async function answer(
  asked: string,
  origin: string,
  root: string,
): Promise<{ type: string; content: Buffer }> {
  // A request to a proxy has a whole address here.
  const { pathname, origin: wanted } = new URL(asked, origin);
  if (wanted !== origin) throw new Error("It is for another server.");
  // A link in a build could lead to any file of this computer.
  const [folder, file] = await Promise.all([
    realpath(root),
    realpath(join(root, decodeURIComponent(pathname))),
  ]);
  if (!isInside(file, folder)) throw new Error("It is outside of the folder.");
  return {
    type: TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
    content: await readFile(file),
  };
}
