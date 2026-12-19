// Builds Storybook, starts its dev server, and opens the NavLink story from both
// in Chromium. The story imports next/link and next/navigation. Their real
// modules fail only in a browser on the dev server, so a build or a fetch of the
// transformed modules cannot find that error.
//
// Chromium must be installed: playwright install --only-shell chromium
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";

const root = resolve(import.meta.dirname, "..");
const storybook = createRequire(import.meta.url).resolve(
  "storybook/internal/bin/dispatcher",
);
const storyId = "ui-navlink--default";
const storyPath = `/iframe.html?id=${storyId}&viewMode=story`;
const stubs = ["link", "navigation"];
const unwantedOutput =
  /\[telemetry\]|process is not defined|failed to resolve|could not resolve|internal server error|pre-transform error|ERR_MODULE_NOT_FOUND/i;

const deadline = 5 * 60_000;
const startTimeout = 120_000;
const storyTimeout = 60_000;

/** Every Storybook process, with the output that it has written. */
const running = new Set();
let browser;

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.once(signal, () => {
    for (const { child } of running) killGroup(child, "SIGKILL");
    process.exit(1);
  });
}

const timer = new AbortController();
try {
  await Promise.race([
    main(),
    sleep(deadline, undefined, { signal: timer.signal }).then(() => {
      throw new Error(`The smoke test took longer than ${deadline} ms.`);
    }),
  ]);
  console.log("Storybook smoke test passed.");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  timer.abort();
  const stopped = [...running].map(stop);
  // The deadline above no longer applies, so this wait needs its own.
  await Promise.race([
    Promise.all([browser?.close().catch(() => {}), ...stopped]),
    sleep(15_000),
  ]);
  for (const { child } of running) killGroup(child, "SIGKILL");
}
// A process that holds a pipe open must not keep CI waiting.
process.exit();

async function main() {
  browser = await chromium.launch();

  const build = start(["build", "--quiet"]);
  const [code] = await once(build.child, "close");
  if (code !== 0) throw new Error(`storybook build exited with ${code}.`);
  assertCleanOutput("storybook build", build);
  await openStory("storybook build", "http://storybook.invalid", serveBuild);

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const dev = start(["dev", "--ci", "--exact-port", "-p", `${port}`]);
  await waitForServer(url, dev);
  for (const path of ["/", "/iframe.html"]) await fetchOk(url + path);
  const index = await (await fetchOk(`${url}/index.json`)).json();
  if (!index.entries?.[storyId]) {
    throw new Error(`/index.json does not list ${storyId}.`);
  }
  const loaded = await openStory("storybook dev", url);
  for (const stub of stubs) {
    // Vite names a bundled dependency after the import, `next_link.js`, so only
    // the content tells the stub from the real module.
    const file = loaded.find((item) =>
      new URL(item).pathname.endsWith(`/next_${stub}.js`),
    );
    if (!file) throw new Error(`The page did not load next/${stub}.`);
    const code = await (await fetchOk(file)).text();
    if (!code.includes(`storybook-next-${stub}.js`)) {
      throw new Error(`next/${stub} is not the stub from Design-Kit.`);
    }
  }
  assertCleanOutput("storybook dev", dev);
}

/**
 * Opens the story twice and returns the URLs that loaded. Vite may find a new
 * dependency during the first visit and reload the page, which cancels requests.
 * So only the second visit must have no failed request or logged error.
 */
async function openStory(label, baseUrl, prepare) {
  const page = await browser.newPage();
  const loaded = [];
  let problems = [];
  page.on("pageerror", (error) => problems.push(`page error: ${error}`));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(`console: ${message.text()}`);
  });
  page.on("requestfailed", (request) =>
    problems.push(`${request.failure()?.errorText}: ${request.url()}`),
  );
  page.on("response", (response) => {
    if (response.status() < 400) loaded.push(response.url());
    else problems.push(`${response.status()}: ${response.url()}`);
  });
  await prepare?.(page, baseUrl);

  try {
    for (const visit of ["first", "second"]) {
      problems = [];
      await page.goto(baseUrl + storyPath);
      const story = page.locator("#storybook-root");
      await story
        .locator('a[href="/"][aria-current="page"]', { hasText: "Home" })
        .waitFor({ timeout: storyTimeout });
      await story.getByText("Path /, tab none", { exact: true }).waitFor();
      await story.getByRole("button", { name: "Refresh" }).click();
      if (visit === "second") await page.waitForLoadState("networkidle");
    }
  } catch (error) {
    throw new Error(describe(label, problems), { cause: error });
  }
  if (problems.length > 0) throw new Error(describe(label, problems));
  await page.close();
  console.log(`${label}: the story renders.`);
  return loaded;
}

function describe(label, problems) {
  return `${label}: the story did not render cleanly.\n${problems.join("\n")}`;
}

/** Answers requests for `baseUrl` with the files of the static build. */
async function serveBuild(page, baseUrl) {
  await page.route(`${baseUrl}/**`, (route) => {
    const { pathname } = new URL(route.request().url());
    const path = join(root, "storybook-static", decodeURIComponent(pathname));
    return route.fulfill(existsSync(path) ? { path } : { status: 404 });
  });
}

function start(args) {
  console.log(`\n$ storybook ${args.join(" ")}`);
  // A detached child leads its own process group, so `stop` also reaches the
  // processes that Storybook starts.
  const child = spawn(process.execPath, [storybook, ...args], {
    cwd: root,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      // Only `disableTelemetry` in .storybook/main.ts may turn telemetry off. If
      // it does not, Storybook logs each event and sends it to a closed port.
      STORYBOOK_DISABLE_TELEMETRY: undefined,
      STORYBOOK_TELEMETRY_DEBUG: "1",
      STORYBOOK_TELEMETRY_URL: "http://127.0.0.1:9/",
    },
  });
  const entry = { child, output: "" };
  for (const stream of ["stdout", "stderr"]) {
    child[stream].setEncoding("utf8").on("data", (text) => {
      entry.output += text;
      process[stream].write(text);
    });
  }
  running.add(entry);
  return entry;
}

async function stop({ child }) {
  if (!killGroup(child, "SIGTERM")) return;
  for (let waited = 0; waited < 5_000; waited += 100) {
    await sleep(100);
    if (!killGroup(child, 0)) return;
  }
  killGroup(child, "SIGKILL");
}

/** Returns false when no process of the group is left. */
function killGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch {
    return false;
  }
}

function assertCleanOutput(label, { output }) {
  const line = output.split("\n").find((text) => unwantedOutput.test(text));
  if (line) throw new Error(`${label} logged: ${line}`);
}

async function waitForServer(url, { child }) {
  const end = Date.now() + startTimeout;
  while (Date.now() < end) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error("storybook dev stopped before it answered a request.");
    }
    const response = await fetch(url, {
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
    await response?.body?.cancel();
    if (response?.ok) return;
    await sleep(250);
  }
  throw new Error(`storybook dev did not answer within ${startTimeout} ms.`);
}

async function fetchOk(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (response.status !== 200) {
    throw new Error(`${url} answered ${response.status}.`);
  }
  return response;
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}
