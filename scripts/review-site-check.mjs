/* global document, fetch, history, innerWidth, location, matchMedia */
// Runs "design-kit review" in a real app and checks its site preview in a
// browser:
//
//   node scripts/review-site-check.mjs <app directory>
//     [--screenshots <folder>] [--port <number>]
//
// The app needs a design-kit.json, an installed Storybook and this build of the
// kit. The script writes a component with a story and a few pages, and edits
// design-kit.json. It undoes all of it at the end.
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { Buffer } from "node:buffer";
import { createServer } from "node:net";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
import { refuseExisting } from "./refuse-existing.mjs";
import { startAgent } from "./review-agent.mjs";

const app = resolve(process.argv[2]);
const option = (name) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? null : process.argv[at + 1];
};
const folder = option("--screenshots");
const shots = folder && resolve(folder);
if (shots) mkdirSync(shots, { recursive: true });
const port = option("--port");

const configFile = join(app, "design-kit.json");
const configText = readFileSync(configFile, "utf8");
const config = JSON.parse(configText);
const isVinext = config.framework !== "vite";
const stateFolder = join(app, ".design-kit");
const hadState = existsSync(stateFolder);
const publicFolder = join(app, "public");
const hadPublic = existsSync(publicFolder);

/** Every file of the app that no tool may touch, with its content. */
function snapshot() {
  const files = new Map();
  const visit = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      const name = relative(app, file);
      if (/^(\.design-kit|\.git)$|(^|\/)node_modules$/.test(name)) continue;
      if (entry.isDirectory()) visit(file);
      else if (entry.isSymbolicLink()) files.set(name, readlinkSync(file));
      else files.set(name, readFileSync(file).toString("base64"));
    }
  };
  visit(app);
  return files;
}
function changesSince(before) {
  const after = snapshot();
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((name) => before.get(name) !== after.get(name));
}

const Link = isVinext ? "next/link" : "@tanstack/react-router";
const importLink = isVinext
  ? `import Link from "${Link}";`
  : `import { Link } from "${Link}";`;
const to = isVinext ? "href" : "to";
const components = config.paths.components;
const routes = config.paths.routes;
const alias = (file) =>
  relative(join(app, routes, isVinext ? "site-check" : ""), join(app, file));

const card = `"use client";
/** The component that the check looks for on the pages. */
export function SiteCard({ title }: { title: string }) {
  return (
    <article data-card style={{ border: "1px solid", padding: 16, width: 260 }}>
      <h2>{title}</h2>
      <button type="button">Save a place</button>
    </article>
  );
}
`;
const parts = `"use client";
${importLink}
import { useEffect, useState } from "react";

export function Links() {
  const [count, setCount] = useState(0);
  const [isReady, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return (
    <nav data-ready={isReady} style={{ display: "grid", gap: 8 }}>
      <Link ${to}="/site-check/about">Router link</Link>
      <a href="/site-check/7?tab=map">Plain link</a>
      <a href="/site-check/old">Old link</a>
      <a href="https://example.com/away?from=check">Other site</a>
      <a href="/site-check/about" target="_blank">New tab</a>
      <button type="button" onClick={() => setCount(count + 1)}>
        Count {count}
      </button>
      <input aria-label="Name" />
      <input
        aria-label="Search"
        onChange={({ target }) =>
          window.history.replaceState({}, "", "?q=" + target.value)
        }
      />
      <button
        type="button"
        onClick={() => {
          window.history.pushState({}, "", "/site-check/about");
          window.history.replaceState({}, "", "/site-check/7");
        }}
      >
        Two steps
      </button>
    </nav>
  );
}
/** Replaces its own address, as a filter or a redirect in the browser does. */
export function Forward() {
  useEffect(() => {
    window.location.replace("/site-check/7");
  }, []);
  return <p>One moment</p>;
}
/** Two pages for two sizes, which send each other's visitors away. */
export function Sized({ isWide }: { isWide: boolean }) {
  useEffect(() => {
    if (window.innerWidth >= 600 !== isWide)
      window.location.replace(isWide ? "/site-check/small" : "/site-check/wide");
  }, [isWide]);
  return <h1>{isWide ? "Check wide" : "Check small"}</h1>;
}
`;
const cardFile = `${components}/site-check-card.tsx`;
const partsFile = `${components}/site-check-parts.tsx`;
/** Imports a file of the check from a page, `depth` folders below the first. */
const load = (names, file, depth = 0) =>
  `import { ${names} } from "${"../".repeat(depth)}${alias(file).replace(/\.tsx$/, "")}";`;
const importCard = load("SiteCard", cardFile);

const home = `<main style={{ padding: 24 }}>
      <h1>Check home</h1>
      <Links />
      <div style={{ height: 1200 }} />
      <SiteCard title="Card on the page" />
    </main>`;
const about = `<main style={{ padding: 24 }}><h1>Check about</h1><Links /></main>`;
const old = `<Forward />`;

const files = isVinext
  ? {
      "site-check/page.tsx": `${importCard}
${load("Links", partsFile)}
export default function Page() { return (${home}); }
`,
      "site-check/about/page.tsx": `${load("Links", partsFile, 1)}
export default function Page() { return (${about}); }
`,
      "site-check/old/page.tsx": `${load("Forward", partsFile, 1)}
export default function Page() { return ${old}; }
`,
      ...Object.fromEntries(
        ["wide", "small"].map((name) => [
          `site-check/${name}/page.tsx`,
          `${load("Sized", partsFile, 1)}
export default function Page() { return <Sized isWide={${name === "wide"}} />; }
`,
        ]),
      ),
      "site-check/[id]/page.tsx": `
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <main><h1>Check item {id}</h1></main>;
}
`,
      "site-check/files/[...path]/page.tsx": `
export default function Page() { return <h1>Files</h1>; }
`,
      "site-check/api/route.ts": `
export const GET = () => Response.json({});
`,
    }
  : {
      "site-check.index.tsx": `import { createFileRoute } from "@tanstack/react-router";
${importCard}
${load("Links", partsFile)}
export const Route = createFileRoute("/site-check/")({ component: Page });
function Page() { return (${home}); }
`,
      "site-check.about.tsx": `import { createFileRoute } from "@tanstack/react-router";
${load("Links", partsFile)}
export const Route = createFileRoute("/site-check/about")({ component: Page });
function Page() { return (${about}); }
`,
      "site-check.old.tsx": `import { createFileRoute } from "@tanstack/react-router";
${load("Forward", partsFile)}
export const Route = createFileRoute("/site-check/old")({ component: Page });
function Page() { return ${old}; }
`,
      ...Object.fromEntries(
        ["wide", "small"].map((name) => [
          `site-check.${name}.tsx`,
          `import { createFileRoute } from "@tanstack/react-router";
${load("Sized", partsFile)}
export const Route = createFileRoute("/site-check/${name}")({
  component: () => <Sized isWide={${name === "wide"}} />,
});
`,
        ]),
      ),
      "site-check.$id.tsx": `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/site-check/$id")({ component: Page });
function Page() {
  const { id } = Route.useParams();
  return <main><h1>Check item {id}</h1></main>;
}
`,
      "site-check.files.$.tsx": `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/site-check/files/$")({
  component: () => <h1>Files</h1>,
});
`,
    };
const idRoute = isVinext ? "/site-check/[id]" : "/site-check/$id";
const filesRoute = isVinext
  ? "/site-check/files/[...path]"
  : "/site-check/files/$";

const before = snapshot();
const texts = Object.entries({
  [cardFile]: card,
  [partsFile]: parts,
  [`${components}/site-check-card.stories.tsx`]: `import { SiteCard } from "./site-check-card";
export default { title: "Check/Site card", component: SiteCard, tags: ["proposed"] };
export const Plain = { args: { title: "Card in a story" } };
`,
  // Vite sends this as it is, so it has no script of the studio.
  "public/site-check-plain.html": `<!doctype html><title>Plain</title><h1>Check plain</h1>
`,
  ...Object.fromEntries(
    Object.entries(files).map(([name, text]) => [`${routes}/${name}`, text]),
  ),
}).map(([name, text]) => [join(app, name), text]);
refuseExisting(texts.map(([file]) => file));
const written = texts.map(([file, text]) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
});
writeFileSync(
  configFile,
  `${JSON.stringify(
    {
      ...config,
      review: {
        ...config.review,
        pages: { ...config.review?.pages, [idRoute]: "/site-check/7" },
      },
    },
    null,
    2,
  )}\n`,
);
function restore() {
  for (const file of written) rmSync(file, { force: true });
  if (isVinext)
    rmSync(join(app, routes, "site-check"), { recursive: true, force: true });
  writeFileSync(configFile, configText);
  // The app's Storybook runs the same plugins, and those write into the app.
  for (const name of changesSince(before)) {
    const text = before.get(name);
    if (text === undefined) rmSync(join(app, name));
    else writeFileSync(join(app, name), Buffer.from(text, "base64"));
  }
  if (!hadPublic) rmSync(publicFolder, { recursive: true, force: true });
  if (!hadState) rmSync(stateFolder, { recursive: true, force: true });
}

const results = [];
function check(name, ok, detail = "") {
  results.push(Boolean(ok));
  console.log(`${ok ? "pass" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}
/** Processes of this app's site server, with what it started. */
function siteProcesses() {
  try {
    return execFileSync("pgrep", ["-f", `review-site-server.js.*${app}`], {
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .map(Number);
  } catch {
    return [];
  }
}
/**
 * The site's servers so far. Each one leads a group with the id of its process,
 * and a program that it started, such as workerd, stays in that group.
 */
const groups = new Set();
function groupProcesses() {
  for (const pid of siteProcesses()) groups.add(pid);
  if (groups.size === 0) return [];
  try {
    return execFileSync("pgrep", ["-g", [...groups].join(",")], {
      encoding: "utf8",
    })
      .trim()
      .split("\n");
  } catch {
    return [];
  }
}
const answers = (origin) =>
  fetch(origin).then(
    () => true,
    () => false,
  );

const kit = join(app, "node_modules/@devdogsuga/design-kit/dist/cli.js");
const args = ["review", "--no-open", ...(port ? ["--port", port] : [])];
const studio = spawn(process.execPath, [kit, ...args], {
  cwd: app,
  env: { ...process.env, STORYBOOK_DISABLE_TELEMETRY: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
studio.stdout.on("data", (text) => (output += text));
studio.stderr.on("data", (text) => (output += text));
const exited = new Promise((done) => studio.once("exit", done));
for (const name of ["SIGINT", "SIGTERM"])
  process.once(name, () => studio.kill("SIGTERM"));
async function link() {
  while (studio.exitCode === null) {
    const found = /Review studio: (\S+)/.exec(output)?.[1];
    if (found) return found;
    await sleep(100);
  }
  throw new Error(`The command stopped.\n${output}`);
}

/**
 * The app's Storybook writes the same generated files as the site's server. So
 * the server runs alone here, with a page that is new to the app.
 */
async function checkWrites() {
  const dist = join(app, "node_modules/@devdogsuga/design-kit/dist");
  const free = createServer().listen(0, "127.0.0.1");
  await new Promise((done) => free.once("listening", done));
  const { port: sitePort } = free.address();
  await new Promise((done) => free.close(done));
  const start = snapshot();
  const server = spawn(
    process.execPath,
    [
      join(dist, "review-site-server.js"),
      JSON.stringify({
        appDir: app,
        port: sitePort,
        folder: join(app, "node_modules/.cache/design-kit-site"),
        script: join(dist, "review/site-frame.js"),
        frame: { origin: "http://127.0.0.1:1", theme: null },
      }),
    ],
    {
      cwd: app,
      detached: true,
      stdio: "ignore",
      env: { ...process.env, DESIGN_KIT_REVIEW_PROCESS: String(process.pid) },
    },
  );
  const ended = new Promise((done) => server.once("exit", done));
  try {
    const origin = `http://127.0.0.1:${sitePort}`;
    for (let i = 0; i < 150 && !(await answers(origin)); i += 1)
      await sleep(200);
    const visitor = await browser.newPage();
    await visitor.goto(`${origin}/site-check`);
    await visitor.getByRole("heading", { name: "Check home" }).waitFor();
    const name = isVinext
      ? `${routes}/site-check/late/page.tsx`
      : `${routes}/site-check.late.tsx`;
    const file = join(app, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      isVinext
        ? `export default function Page() { return <h1>Late page</h1>; }\n`
        : `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/site-check/late")({
  component: () => <h1>Late page</h1>,
});
`,
    );
    written.push(file);
    let hasLate = false;
    for (let i = 0; i < 20 && !hasLate; i += 1) {
      await visitor.goto(`${origin}/site-check/late`);
      hasLate = await visitor
        .getByRole("heading", { name: "Late page" })
        .waitFor({ timeout: 800 })
        .then(
          () => true,
          () => false,
        );
    }
    check("A page that is new to the app opens", hasLate);
    await visitor.close();
    const changed = changesSince(start).filter((other) => other !== name);
    check(
      "The site's server changes no file of the app",
      changed.length === 0,
      changed.join(", "),
    );
  } finally {
    server.kill("SIGTERM");
    await ended;
  }
}

let agent;
let browser;
let page;
let site;
let storybook;
try {
  const url = await link();
  const { origin } = new URL(url);
  browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1500, height: 900 },
    // The page inside a frame follows the frame, and not the test.
    colorScheme: null,
  });
  page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  const mismatches = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    const isStudio = message.location().url.startsWith(origin);
    if (message.type() === "error" && isStudio) errors.push(message.text());
    if (/hydrat/i.test(message.text())) mismatches.push(message.text());
  });
  const shot = (name) =>
    shots && page.screenshot({ path: join(shots, `${name}.png`) });
  const path = () => page.evaluate(() => location.pathname + location.search);
  const entries = () => page.evaluate(() => history.length);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const frame = (index = 0) =>
    page.locator(".sitePage iframe").nth(index).contentFrame();
  const shows = (text, index = 0) =>
    frame(index).getByRole("heading", { name: text }).waitFor();
  /** The links work after React has the page. */
  const ready = (index = 0) =>
    frame(index).locator("[data-ready=true]").waitFor();
  const arrives = (address) =>
    page.waitForFunction(
      (address) => location.pathname + location.search === address,
      address,
    );
  const readSite = () =>
    page.evaluate(async () => (await fetch("/_design-kit/site")).json());

  // The start.
  await page.goto(`${url}/library/check-site-card`);
  await page.getByRole("link", { name: "Site preview" }).waitFor();
  const off = await readSite();
  check(
    "The app's server waits until the view opens",
    off.status === "off" && siteProcesses().length === 0,
  );
  const listed = off.pages.map(({ route }) => route);
  check(
    "The pages come from the app's files, without API routes",
    ["/", "/site-check", "/site-check/about", idRoute, filesRoute].every(
      (route) => listed.includes(route),
    ) && !listed.includes("/site-check/api"),
    listed.join(", "),
  );
  await page.getByRole("link", { name: "Site preview" }).click();
  await arrives("/site/");
  await page.getByText("Starting the app's own Vite server.").waitFor();
  const started = Date.now();
  await page.locator(".sitePage iframe").waitFor({ timeout: 45_000 });
  check("The app's server starts", true, `${Date.now() - started} ms`);
  site = (await readSite()).origin;
  storybook = await page.evaluate(
    async () => (await (await fetch("/_design-kit/project")).json()).storybook,
  );
  check(
    "The panels are closed and Inspect is off",
    (await page.locator(".library, .details").count()) === 0 &&
      (await button("Inspect").getAttribute("aria-pressed")) === "false",
  );

  // The page selector.
  const field = page.getByRole("combobox", { name: "Page" });
  await field.click();
  await shot("selector");
  await field.fill("about");
  const rows = await page.getByRole("treeitem").allInnerTexts();
  await page.keyboard.press("Enter");
  await arrives("/site/site-check/about");
  await shows("Check about");
  check(
    "The page selector finds a page and keeps the ones above it",
    rows.length === 2 && rows[1].startsWith("About"),
    rows.join(" | ").replaceAll("\n", " "),
  );
  await field.click();
  await field.fill(filesRoute);
  await page.getByRole("treeitem").last().click();
  const note = await page.locator(".siteNote").innerText();
  check(
    "A page without an example path shows the line to add",
    note.includes(`"${filesRoute}": "/site-check/files/1"`),
  );

  // Links, on two devices.
  await page.goto(`${url}/site/site-check?screen=desktop,phone`);
  await Promise.all([ready(0), ready(1)]);
  await shot("devices");
  const start = await entries();
  await frame(0).getByRole("link", { name: "Router link" }).click();
  await arrives("/site/site-check/about?screen=desktop,phone");
  await Promise.all([shows("Check about", 0), shows("Check about", 1)]);
  await ready(1);
  await sleep(400);
  check(
    "A link of the router moves every device, with one history entry",
    (await entries()) === start + 1,
    `${(await entries()) - start}`,
  );
  await frame(1).getByRole("link", { name: "Plain link" }).click();
  await arrives("/site/site-check/7?query=%3Ftab%3Dmap&screen=desktop,phone");
  await Promise.all([shows("Check item 7", 0), shows("Check item 7", 1)]);
  await sleep(400);
  check(
    "A page load does the same, from the other device",
    (await entries()) === start + 2,
    `${(await entries()) - start}`,
  );
  await page.goBack();
  await Promise.all([shows("Check about", 0), shows("Check about", 1)]);
  await page.goBack();
  await Promise.all([shows("Check home", 0), shows("Check home", 1)]);
  await page.goForward();
  await Promise.all([shows("Check about", 0), shows("Check about", 1)]);
  await sleep(400);
  check(
    "Back and Forward move the pages",
    (await path()) === "/site/site-check/about?screen=desktop,phone" &&
      (await entries()) === start + 2,
    await path(),
  );
  await ready(0);
  await frame(0).getByRole("link", { name: "Old link" }).click();
  await arrives("/site/site-check/7?screen=desktop,phone");
  await Promise.all([shows("Check item 7", 0), shows("Check item 7", 1)]);
  await sleep(400);
  const afterRedirect = await entries();
  await page.goBack();
  await Promise.all([shows("Check about", 0), shows("Check about", 1)]);
  check(
    "A redirect takes one entry, and Back passes it",
    afterRedirect === start + 2 &&
      (await path()) === "/site/site-check/about?screen=desktop,phone",
    `${afterRedirect - start}, ${await path()}`,
  );
  await ready(0);
  await frame(0).getByRole("link", { name: "Other site" }).click();
  await page.getByText("https://example.com/away?from=check").waitFor();
  await shows("Check about", 0);
  check(
    "A link to another site opens nothing, and the studio names it",
    context.pages().length === 1,
  );
  await frame(0).getByRole("link", { name: "Plain link" }).click();
  await shows("Check item 7", 1);
  await page.goBack();
  await ready(0);

  // Pages that do not follow as the others do.
  await page.goto(`${url}/site/site-check-plain.html?screen=desktop,phone`);
  await Promise.all([shows("Check plain", 0), shows("Check plain", 1)]);
  await field.click();
  await field.fill("about");
  await page.keyboard.press("Enter");
  await Promise.all([shows("Check about", 0), shows("Check about", 1)]);
  check(
    "A page without the script shows, and another one opens after it",
    true,
  );
  await page.goto(`${url}/site/site-check/wide?screen=desktop,phone`);
  await page.getByText("they stopped following each other").waitFor();
  await Promise.all([shows("Check wide", 0), shows("Check small", 1)]);
  const [calmPath, calmEntries] = [await path(), await entries()];
  await sleep(1500);
  await Promise.all([shows("Check wide", 0), shows("Check small", 1)]);
  check(
    "Two devices that send each other away come to rest",
    (await path()) === calmPath && (await entries()) === calmEntries,
    calmPath,
  );
  await page.goto(`${url}/site/site-check?screen=desktop,phone`);
  await Promise.all([ready(0), ready(1)]);

  // The page changes its own address, faster than the other device can load it.
  await page.goto(`${url}/site/site-check?screen=desktop,phone`);
  await Promise.all([ready(0), ready(1)]);
  // The page is open by then, and hears nothing before its script starts.
  const scripts = /design-kit-site-script/;
  await page.route(scripts, async (route) => {
    await sleep(500);
    // The next letter can replace this page.
    await route.continue().catch(() => {});
  });
  await frame(0).getByLabel("Search").pressSequentially("dogs", { delay: 200 });
  await arrives("/site/site-check?query=%3Fq%3Ddogs&screen=desktop,phone");
  const addressOf = (index) =>
    frame(index)
      .locator("html")
      .evaluate(() => location.pathname + location.search);
  await sleep(1000);
  check(
    "Every letter of a search reaches the other device",
    (await addressOf(0)) === "/site-check?q=dogs" &&
      (await addressOf(1)) === "/site-check?q=dogs",
    `${await addressOf(0)}, ${await addressOf(1)}`,
  );
  await page.unroute(scripts);

  // A link to a place on the same page loads nothing.
  await page.goto(`${url}/site/site-check?screen=desktop,phone`);
  await Promise.all([ready(0), ready(1)]);
  await frame(0)
    .locator("html")
    .evaluate(() => {
      location.hash = "part";
    });
  await sleep(500);
  await frame(0).getByLabel("Search").pressSequentially("cat", { delay: 200 });
  await sleep(2000);
  check(
    "A search after a link on the same page reaches the other device",
    (await addressOf(0)) === "/site-check?q=cat" &&
      (await addressOf(1)) === "/site-check?q=cat",
    `${await addressOf(0)}, ${await addressOf(1)}`,
  );

  /** Holds the script of the next page on one device, until the answer runs. */
  async function holdScript(index) {
    const element = await page
      .locator(".sitePage iframe")
      .nth(index)
      .elementHandle();
    const held = await element.contentFrame();
    let release;
    const gate = new Promise((done) => (release = done));
    let isHeld = false;
    await page.route(scripts, async (route) => {
      if (!isHeld && route.request().frame() === held) {
        isHeld = true;
        await gate;
      }
      await route.continue().catch(() => {});
    });
    return {
      wait: async () => {
        for (let i = 0; i < 200 && !isHeld; i += 1) await sleep(50);
        return isHeld;
      },
      release: async () => {
        release();
        await sleep(2000);
        await page.unroute(scripts);
      },
    };
  }
  await page.goto(`${url}/site/site-check?screen=desktop,phone`);
  await Promise.all([ready(0), ready(1)]);
  const slowScript = await holdScript(1);
  await frame(0).getByLabel("Search").pressSequentially("dogs", { delay: 200 });
  const isScriptHeld = await slowScript.wait();
  // The studio sends the newest address by then, and nothing hears it.
  await sleep(4000);
  await slowScript.release();
  check(
    "A script that needs seconds takes no letter of a search away",
    isScriptHeld &&
      (await addressOf(0)) === "/site-check?q=dogs" &&
      (await addressOf(1)) === "/site-check?q=dogs",
    `${isScriptHeld}, ${await addressOf(0)}, ${await addressOf(1)}`,
  );
  // The answer of the server takes long, and the open page still works.
  await page.goto(`${url}/site/site-check?screen=desktop,phone`);
  await Promise.all([ready(0), ready(1)]);
  const slowPage = /\/site-check\/7/;
  await page.route(slowPage, async (route) => {
    await sleep(1500);
    await route.continue().catch(() => {});
  });
  await frame(0).getByRole("link", { name: "Plain link" }).click();
  await sleep(300);
  await frame(0)
    .locator("html")
    .evaluate(() => {
      location.hash = "part";
    });
  await sleep(5000);
  check(
    "A slow page does not undo a later link on the same page",
    (await addressOf(0)) === "/site-check" &&
      (await addressOf(1)) === "/site-check" &&
      (await path()).startsWith("/site/site-check?"),
    `${await addressOf(0)}, ${await addressOf(1)}, ${await path()}`,
  );
  await page.unroute(slowPage);
  await page.goto(`${url}/site/site-check?screen=desktop,phone`);
  await Promise.all([ready(0), ready(1)]);
  const slowLink = await holdScript(0);
  await frame(0).getByRole("link", { name: "New tab" }).click();
  const isLinkHeld = await slowLink.wait();
  await shows("Check about", 1);
  await ready(1);
  await frame(1).getByRole("link", { name: "Plain link" }).click();
  await shows("Check item 7", 1);
  // The studio sends that address by then, and nothing hears it.
  await sleep(500);
  await slowLink.release();
  check(
    "A page that opens late does not undo a link on the other device",
    isLinkHeld &&
      (await addressOf(0)) === "/site-check/7?tab=map" &&
      (await addressOf(1)) === "/site-check/7?tab=map",
    `${isLinkHeld}, ${await addressOf(0)}, ${await addressOf(1)}`,
  );
  await page.goto(`${url}/site/site-check?screen=desktop,phone`);
  await Promise.all([ready(0), ready(1)]);
  await frame(0).getByRole("button", { name: "Two steps" }).click();
  await arrives("/site/site-check/7?screen=desktop,phone");
  await shows("Check item 7", 1);
  await sleep(1000);
  check(
    "Two steps in one click end on the second page",
    (await addressOf(0)) === "/site-check/7" &&
      (await addressOf(1)) === "/site-check/7" &&
      (await path()) === "/site/site-check/7?screen=desktop,phone",
    `${await addressOf(0)}, ${await path()}`,
  );
  await page.goto(`${url}/site/site-check?screen=desktop,phone`);
  await Promise.all([ready(0), ready(1)]);

  // Several pages.
  await button("Compare").click();
  await field.click();
  await field.fill("site-check/7");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await button("Compare").click();
  await page.waitForFunction(
    () => document.querySelectorAll(".sitePage").length === 4,
  );
  await shows("Check item 7", 2);
  await shot("compare");
  await ready(0);
  await frame(0).getByRole("link", { name: "New tab" }).click();
  await sleep(300);
  await page.goto(`${url}/site/site-check?with=/site-check/7&screen=phone`);
  await ready(0);
  await frame(0).getByRole("link", { name: "Router link" }).click();
  await arrives("/site/site-check/about?with=/site-check/7&screen=phone");
  await shows("Check about", 0);
  await shows("Check item 7", 1);
  check("A link changes only its own page", context.pages().length === 1);

  // The theme.
  const themes = config.colorSchemes;
  await page.goto(`${url}/site/site-check?theme=${themes.join(",")}`);
  await ready(themes.length - 1);
  await sleep(300);
  const seen = [];
  for (const index of themes.keys())
    seen.push(
      await frame(index)
        .locator("html")
        .evaluate((html) => [
          matchMedia("(prefers-color-scheme: dark)").matches,
          html.classList.contains("dark"),
        ]),
    );
  check(
    "The pages get the theme of their frame",
    themes.every((theme, index) => seen[index][0] === (theme === "dark")) &&
      (themes.length < 2 || seen.some(([, hasClass]) => hasClass)),
    JSON.stringify(seen),
  );
  await shot("themes");

  // From a component to the site.
  await page.goto(`${url}/library/check-site-card`);
  const details = page.getByRole("complementary", { name: "Details" });
  await details.getByRole("button", { name: "See it on the site" }).waitFor();
  await shot("details");
  await details.getByRole("link", { name: "Site check" }).click();
  await arrives("/site/site-check?item=check-site-card");
  const outline = page.locator(".pickOutline.scope");
  await outline.waitFor();
  await sleep(300);
  const outlined = await outline.allInnerTexts();
  const scrolled = await frame()
    .locator("html")
    .evaluate((html) => html.scrollTop);
  check(
    "The page scrolls to the component and outlines it",
    outlined.join() === "Site card" && scrolled > 100,
    `${outlined.join()}, ${scrolled} px`,
  );
  await shot("outline");

  // Inspect and comments.
  await button("Inspect").click();
  await frame().getByRole("button", { name: "Save a place" }).click();
  const box = page.getByRole("form", { name: /^Comment on/ });
  await box.waitFor();
  await shot("comment");
  await box.getByRole("textbox", { name: "Comment" }).fill("Say which place.");
  await box.getByRole("button", { name: "Add" }).click();
  await box.waitFor({ state: "detached" });
  const pin = page.locator(".pin");
  await pin.waitFor();
  const saved = await page.evaluate(async () => {
    const state = await (await fetch("/_design-kit/review")).json();
    return state.comments.at(-1);
  });
  check(
    "A comment belongs to the outlined component and has a pin",
    saved.item === "check-site-card" &&
      saved.place.view === "site" &&
      saved.place.path === "/site-check" &&
      (await pin.innerText()) === String(saved.number),
    `${saved.item}, ${saved.element?.sources[0]?.file}`,
  );
  await shot("pin");
  await page.goto(`${url}/library/check-site-card`);
  await details.locator("button.locate").click();
  await arrives("/site/site-check");
  await page.locator(".pin.focused").waitFor();
  check("A click on the place opens the page again", true);

  // Comments on a page.
  const readReview = () =>
    page.evaluate(async () => (await fetch("/_design-kit/review")).json());
  /** What every item still needs, and what counts as approved. */
  const approvalsOf = ({ items }) =>
    JSON.stringify(
      Object.entries(items).map(([id, { status, missing, variations }]) => [
        ...[id, status, missing],
        variations.map(({ key, isApproved }) => [key, isApproved]),
      ]),
    );
  const thread = (number) =>
    page.getByRole("article", { name: `Comment ${number}`, exact: true });
  /** The list of the panel that has this heading. */
  const listOf = (title) =>
    details.locator(".notes").filter({
      has: page.getByRole("heading", { name: title }),
    });
  await page.goto(`${url}/site/site-check/7`);
  await shows("Check item 7");
  await sleep(300);
  const quiet = approvalsOf(await readReview());
  await button("Inspect").click();
  await frame().getByRole("heading").click();
  await box.waitFor();
  const aboutPage = await box.innerText();
  await shot("page-comment");
  check(
    "A comment goes to the page by default, and the box says so",
    aboutPage.includes("About the page /site-check/7.") &&
      aboutPage.includes("holds up no approval"),
    aboutPage.replaceAll("\n", " "),
  );
  await box.getByRole("textbox", { name: "Comment" }).fill("Say which item.");
  await box.getByRole("button", { name: "Add" }).click();
  await box.waitFor({ state: "detached" });
  await page.locator(".pin").waitFor();
  const remark = (await readReview()).comments.at(-1);
  await listOf("On this page")
    .getByRole("article", { name: `Comment ${remark.number}` })
    .waitFor();
  await shot("page-panel");
  check(
    "A page without a component of the library takes a comment",
    remark.item === null &&
      remark.place.path === "/site-check/7" &&
      remark.severity === "blocking",
    `${remark.item}, ${remark.place.path}`,
  );
  check(
    "No approval waits for a comment on a page",
    approvalsOf(await readReview()) === quiet,
  );
  await page.goto(`${url}/site/site-check/about`);
  await ready();
  if ((await details.count()) === 0) await button("Details").click();
  const others = listOf("On other pages");
  await others
    .getByRole("article", { name: `Comment ${remark.number}` })
    .waitFor();
  const isElsewhere =
    (await listOf("On this page").getByRole("article").count()) === 0;
  await shot("other-pages");
  await others.locator("button.locate").click();
  await arrives("/site/site-check/7");
  await page.locator(".pin.focused").waitFor();
  check(
    "The panel lists it while another page shows, and opens its page",
    isElsewhere,
  );

  await page.goto(`${url}/site/site-check?item=check-site-card`);
  await ready();
  if ((await details.count()) === 0) await button("Details").click();
  await details.getByRole("button", { name: /^Stories/ }).waitFor();
  await others
    .getByRole("article", { name: `Comment ${remark.number}` })
    .waitFor();
  await shot("page-comments-of-item");
  check("The panel of an outlined component lists it too", true);

  // An agent.
  agent = await startAgent(app);
  const listOthers = async () =>
    JSON.parse(await agent.call("list_work", {})).otherComments;
  const isPrivate = (await listOthers()).length === 0;
  // The comments of the component have a button of their own.
  await details
    .locator(".section")
    .filter({ has: page.getByRole("heading", { name: "Comments on pages" }) })
    .getByRole("button", { name: /^Send feedback/ })
    .click();
  await page
    .getByRole("dialog", { name: "Connect an agent" })
    .or(page.getByText("Agents now see 1 comment from you."))
    .waitFor();
  await page.keyboard.press("Escape");
  const [heard] = await listOthers();
  const idFile = isVinext
    ? join(routes, "site-check/[id]/page.tsx")
    : join(routes, "site-check.$id.tsx");
  check(
    "An agent sees it after a send, with the route and the file",
    isPrivate &&
      heard?.id === remark.id &&
      heard.item === null &&
      heard.place.page === "/site-check/7" &&
      heard.place.route === idRoute &&
      heard.place.file === idFile &&
      // An absolute path for a server component of vinext.
      /^(?!Server)[^:]*:\d+$/.test(heard.element.source) &&
      heard.element.source.includes(`${idFile}:`),
    `${JSON.stringify(heard?.place)}, ${heard?.element?.source}`,
  );
  await agent.call("reply_to_comment", {
    comment: remark.id,
    text: "The number or the name?",
  });
  await thread(remark.number).getByText("The number or the name?").waitFor();
  await page.goto(`${url}/library/check-site-card`);
  await details.waitFor();
  await agent.call("mark_addressed", {
    comment: heard.id,
    version: (await listOthers())[0].version,
    summary: "The heading has the name.",
  });
  await button("Open comment").click();
  await arrives("/site/site-check/7");
  await thread(remark.number).getByText("Claude addressed this.").waitFor();
  check("The message about its fix opens the thread and the page", true);
  await thread(remark.number)
    .getByRole("button", { name: "Resolve", exact: true })
    .click();
  await details.getByText("1 resolved").waitFor();
  check(
    "A resolved one leaves the work of the agent",
    (await listOthers()).length === 0,
  );

  // A component on the page, and a path that no route has.
  await page.goto(`${url}/site/site-check`);
  await ready();
  await sleep(300);
  await button("Inspect").click();
  await frame().getByRole("button", { name: "Save a place" }).click();
  await box.waitFor();
  const first = await box.innerText();
  const choices = box.getByRole("group", { name: "Comment on" });
  await choices.getByRole("button", { name: "Site card" }).click();
  const second = await box.innerText();
  await shot("choose-component");
  check(
    "The reviewer can choose a component, and the box says what waits",
    first.includes("About the page ") &&
      second.includes("About Site card.") &&
      second.includes("approval waits"),
    second.replaceAll("\n", " "),
  );
  await page.keyboard.press("Escape");
  await box.waitFor({ state: "detached" });
  await page.evaluate(async () => {
    await fetch("/_design-kit/review", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "add-comment",
        item: null,
        place: {
          view: "site",
          path: "/site-check-gone/here",
          device: "desktop",
          theme: "light",
        },
        element: null,
        text: "From a page that is gone.",
        severity: "suggestion",
        source: null,
        earlierMoves: [],
      }),
    });
  });
  if ((await details.count()) === 0) await button("Details").click();
  await listOf("On paths outside the page list")
    .getByText("From a page that is gone.")
    .waitFor();
  await shot("page-gone");
  await page.goto(`${url}/library/check-site-card`);
  await details.waitFor();
  check(
    "A comment on a page that is gone stays in the panel, and no item is missing",
    (await page
      .getByRole("button", { name: /^Comments on missing/ })
      .count()) === 0,
  );
  await page.getByRole("button", { name: /^Comments on pages/ }).click();
  await listOf("On paths outside the page list").waitFor();
  check("The item list leads to the comments on pages", true);

  // The keys.
  await page.goto(`${url}/site/site-check`);
  await ready();
  await frame()
    .getByRole("button", { name: /^Count/ })
    .click();
  await page.keyboard.press("a");
  await page.keyboard.press("f");
  await page.locator(".head").waitFor({ state: "detached" });
  await page.keyboard.press("f");
  await page.locator(".head").waitFor();
  await frame().getByLabel("Name").fill("");
  await page.keyboard.type("fm");
  check(
    "The studio's keys work in a page, except in its fields",
    (await page.locator(".head").count()) === 1 &&
      (await frame().getByLabel("Name").inputValue()) === "fm",
  );

  // The search.
  await page.locator(".head .brand").click();
  await page.keyboard.press("Control+k");
  await page.keyboard.type("/about");
  await page.getByRole("option", { name: /About/ }).first().waitFor();
  await shot("palette");
  await page.keyboard.press("Enter");
  await arrives("/site/site-check/about");
  check("The search opens a page", true);

  // A narrow window, in both studio themes.
  await page.goto(`${url}/site/site-check?screen=phone`);
  await ready();
  for (const [width, height] of [
    [1500, 900],
    [900, 800],
    [375, 800],
  ])
    for (const colorScheme of ["light", "dark"]) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme });
      await sleep(250);
      await shot(`site-${width}-${colorScheme}`);
    }
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - innerWidth,
  );
  check("The view fits a narrow window", overflow <= 0, `${overflow} px`);
  await page.setViewportSize({ width: 1500, height: 900 });
  await page.emulateMedia({ colorScheme: null });

  // A failure.
  const [server] = siteProcesses();
  groupProcesses();
  process.kill(server, "SIGKILL");
  await button("Try again").waitFor();
  await sleep(300);
  const orphans = groupProcesses();
  check(
    "A server that crashed leaves no process",
    orphans.length === 0,
    orphans.join(", "),
  );
  await shot("failure");
  await button("Try again").click();
  await page.locator(".sitePage iframe").waitFor({ timeout: 45_000 });
  await ready();
  check("After a failure, Try again starts the server again", true);
  check(
    "React finds the pages as the server sent them",
    mismatches.length === 0,
    mismatches[0]?.slice(0, 600),
  );
  check("No errors in the studio", errors.length === 0, errors.join(" | "));
} catch (error) {
  check("The check ran to the end", false, error.stack);
  if (shots) await page?.screenshot({ path: join(shots, "stopped.png") });
  console.log(output);
} finally {
  await page?.close();
  await agent?.stop();
  // The hardest end. Nothing in the command can clean up after itself.
  groupProcesses();
  studio.kill("SIGKILL");
  await exited;
  if (site) {
    let isLeft = true;
    for (let i = 0; i < 40 && isLeft; i += 1) {
      await sleep(250);
      isLeft =
        groupProcesses().length > 0 ||
        (await answers(site)) ||
        (await answers(storybook));
    }
    check(
      "The app's server and Storybook end after SIGKILL of the command",
      !isLeft,
    );
  }
  await checkWrites().catch((error) =>
    check("The site's server runs alone", false, error.stack),
  );
  restore();
  await browser?.close();
}
process.exit(results.length > 0 && results.every(Boolean) ? 0 : 1);
