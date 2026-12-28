/* global crypto, document, fetch, getComputedStyle, TextEncoder, window */
// Checks which approvals a theme edit reopens, against a browser:
//
//   node scripts/review-theme-check.mjs <app directory> <edits file> [--out <file>] [--pages <count>] [--only <part of a story id>]
//
// The app needs a design-kit.json and an installed Storybook. The edits file has
// a list as its default export: { name, file, change }. `file` is relative to
// the app, and `change` gets its text and returns the new text. The script
// writes each edit to the app for a moment, and puts the file back.
//
// It opens every story, puts the style sheet of each edit in, and compares the
// computed styles of all elements with the ones before. It does so once more
// with every rule for hover, focus and active elements switched on. It fails
// when a story changed and its item kept the approval.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { runnerImport } from "vite";

const kit = dirname(dirname(fileURLToPath(import.meta.url)));
const app = realpathSync(process.argv[2]);
const option = (name) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? undefined : process.argv[at + 1];
};
const PAGES = Number(option("--pages") ?? 6);
/** How often a story that moves by itself is looked at again. */
const TRIES = 3;

const load = async (path) => (await runnerImport(join(kit, path))).module;
const { createSourceReader } = await load("src/review/sources.ts");
const { listItems } = await load("src/review/items.ts");
const { readDesignKitConfig } = await load("src/core/config.ts");
const { default: edits } = await import(
  pathToFileURL(resolve(process.argv[3])).href
);
const config = readDesignKitConfig(app);
const theme = join(app, config.paths.theme);

// ---- Storybook

const port = await new Promise((done) => {
  const server = createServer();
  server.listen(0, "127.0.0.1", () => {
    const { port: free } = server.address();
    server.close(() => done(free));
  });
});
const base = `http://127.0.0.1:${port}`;
const storybook = spawn(
  process.execPath,
  [
    join(app, "node_modules/storybook/dist/bin/dispatcher.js"),
    ...["dev", "--ci", "--exact-port", "--host", "127.0.0.1"],
    ...["--port", String(port)],
  ],
  {
    cwd: app,
    detached: true,
    env: { ...process.env, STORYBOOK_DISABLE_TELEMETRY: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let output = "";
for (const stream of [storybook.stdout, storybook.stderr])
  stream.on("data", (text) => (output += text));

const originals = new Map();
/** Runs also when someone stops the script. */
function cleanUp() {
  for (const [file, content] of originals) writeFileSync(file, content);
  try {
    process.kill(-storybook.pid, "SIGTERM");
  } catch {
    // It stopped by itself.
  }
}
for (const name of ["SIGINT", "SIGTERM"])
  process.once(name, () => {
    cleanUp();
    process.exit(1);
  });

async function readIndex() {
  for (let attempt = 0; attempt < 240; attempt += 1) {
    const response = await fetch(`${base}/index.json`).catch(() => null);
    if (response?.ok) return response.json();
    if (storybook.exitCode !== null) break;
    await sleep(500);
  }
  throw new Error(`Storybook did not start.\n${output.slice(-2000)}`);
}

// ---- What runs in the page

/** Takes what a story shows. It runs in the browser. */
async function snapshot({ css, isActive, id }) {
  const own = window.themeCheck;
  const noMotion = document.createElement("style");
  // With it, no change of a style sheet starts a transition.
  noMotion.textContent =
    "*, *::before, *::after { transition: none !important; }";
  document.head.append(noMotion);
  let found = false;
  for (const style of document.querySelectorAll("style")) {
    if (style === noMotion) continue;
    if (!own.styles.has(style)) own.styles.set(style, style.textContent);
    const isTheme = style.dataset.viteDevId === id;
    found ||= isTheme;
    const text = isTheme ? css : own.styles.get(style);
    // Another pseudo class with the same weight that is always true.
    const next = isActive
      ? text.replace(
          /:(hover|active|focus-visible|focus-within|focus)(?![\w-])/g,
          ":not(.theme-check-never)",
        )
      : text;
    if (style.textContent !== next) style.textContent = next;
  }
  if (!found) throw new Error("The page has no style sheet of the theme.");
  // A popover finds its place again a moment after its size changed.
  for (let frame = 0; frame < 3; frame += 1) await own.nextFrame();
  await document.fonts.ready;
  noMotion.remove();

  const lines = [];
  // Each animation stands at the same moment.
  for (const animation of document.getAnimations()) {
    animation.pause();
    animation.currentTime = 100;
    lines.push(
      `${animation.animationName ?? ""} ${JSON.stringify(animation.effect?.getKeyframes() ?? [])}`,
    );
  }
  lines.sort();
  const elements = document.querySelectorAll("html, body, body *");
  for (const element of elements) {
    if (/^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT)$/.test(element.tagName)) continue;
    // Storybook keeps its own messages in the page.
    if (element.closest(".sb-wrapper, .sb-preparing-story, .sb-preparing-docs"))
      continue;
    for (const pseudo of [null, "::before", "::after", "::placeholder"]) {
      if (pseudo === "::placeholder" && !("placeholder" in element)) continue;
      const style = getComputedStyle(element, pseudo);
      if (
        (pseudo === "::before" || pseudo === "::after") &&
        style.content === "none"
      )
        continue;
      let text = `${element.tagName}${pseudo ?? ""} `;
      for (const name of style)
        // A custom property shows only where another property reads it.
        if (!name.startsWith("--"))
          text += `${name}:${style.getPropertyValue(name)};`;
      lines.push(text);
    }
  }
  const first = (own.first[isActive] ??= lines);
  const bytes = new TextEncoder().encode(lines.join("\n"));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let difference = "";
  const at = lines.findIndex((line, index) => line !== first[index]);
  if (at !== -1) {
    const old = new Set((first[at] ?? "").split(";"));
    const parts = lines[at].split(";").filter((part) => !old.has(part));
    difference = `${lines[at].split(" ", 1)[0]} ${parts.slice(0, 3).join("; ")}`;
  }
  return { hash: [...hash].join(), count: elements.length, difference };
}

/** Runs before the story, because a library keeps the functions that it finds. */
function prepare() {
  const own = (window.themeCheck = {
    styles: new Map(),
    first: {},
    /** Stops a story that moves by itself. */
    isFrozen: false,
    nextFrame: () => new Promise((done) => request(done)),
  });
  const request = window.requestAnimationFrame.bind(window);
  const unlessFrozen = (run) =>
    typeof run === "function"
      ? (...values) => {
          if (!own.isFrozen) run(...values);
        }
      : run;
  window.requestAnimationFrame = (run) => request(unlessFrozen(run));
  for (const name of ["setTimeout", "setInterval"]) {
    const start = window[name].bind(window);
    window[name] = (run, ...rest) => start(unlessFrozen(run), ...rest);
  }
}

const isRendered = () => {
  const phase = window.__STORYBOOK_PREVIEW__?.currentRender?.phase;
  return (
    /^(completed|finished|played|errored|aborted)$/.test(phase ?? "") ||
    document.body.classList.contains("sb-show-errordisplay") ||
    // A page of documentation has no phase after the first one.
    (document.querySelector("#storybook-docs")?.childElementCount ?? 0) > 0
  );
};

// ---- The check

/**
 * What Vite makes of the theme. A new query makes it a new file for Vite, so this
 * does not wait until Vite notices the last write.
 */
async function readCss(number) {
  const path =
    "/" + config.paths.theme.replace(/^\.\//, "") + "?direct&edit=" + number;
  const response = await fetch(base + path, {
    headers: { accept: "text/css" },
  });
  const text = await response.text();
  if (!response.ok || !text.includes("{"))
    throw new Error("Storybook gave no style sheet for " + path + ".");
  return text;
}

async function prepareEdits() {
  const items = listItems(await readIndex(), config.paths);
  const reader = createSourceReader({ appDir: app, config });
  const before = await reader.read(items);
  const css = await readCss(0);
  const prepared = [];
  for (const [index, { name, file, change }] of edits.entries()) {
    const path = join(app, file);
    const content = readFileSync(path, "utf8");
    const next = change(content);
    if (next === content) throw new Error('"' + name + '" changes nothing.');
    originals.set(path, content);
    writeFileSync(path, next);
    const after = await reader.read(items);
    const css = await readCss(index + 1);
    writeFileSync(path, content);
    const reopened = items
      .map(({ id }) => id)
      .filter(
        (id) =>
          JSON.stringify(before[id].files) !== JSON.stringify(after[id].files),
      );
    prepared.push({ name, css, reopened: new Set(reopened) });
  }
  if ((await readCss(edits.length + 1)) !== css)
    throw new Error("The style sheet differs although every edit is undone.");
  return { items, prepared, css };
}

async function main() {
  const { items, prepared, css: original } = await prepareEdits();
  const all = items.flatMap((item) =>
    item.stories.map((story) => ({
      item: item.id,
      kind: item.kind,
      id: story.id,
    })),
  );
  const only = option("--only") ?? "";
  const stories = all.filter(({ id }) => id.includes(only));
  const results = prepared.map(({ name, css, reopened }) => ({
    name,
    css,
    reopened,
    changed: new Map(),
  }));
  /** Stories that differ although no style sheet changed. */
  const unstable = new Map();
  const failed = [];
  let elements = 0;

  const browser = await chromium.launch();
  const queue = [...stories];
  await Promise.all(
    Array.from({ length: PAGES }, async () => {
      for (let story = queue.shift(); story; story = queue.shift())
        await checkStory(story).catch((error) =>
          failed.push(`${story.id}: ${String(error).split("\n", 1)[0]}`),
        );
    }),
  );
  await browser.close();
  return report();

  async function checkStory(story) {
    const open = results.map((result) => ({ result, isDone: false }));
    for (let attempt = 0; attempt < TRIES; attempt += 1) {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 800 },
        // Storybook would reload the page for an edit of another story.
        reducedMotion: "no-preference",
      });
      try {
        await page.addInitScript(prepare);
        const view = story.kind === "docs" ? "docs" : "story";
        await page.goto(`${base}/iframe.html?id=${story.id}&viewMode=${view}`);
        await page
          .waitForFunction(isRendered, null, { timeout: 30_000 })
          .catch(async () => {
            const state = await page.evaluate(() => [
              window.__STORYBOOK_PREVIEW__?.currentRender?.phase,
              document.body.className,
              document.body.innerText.slice(0, 200),
            ]);
            throw new Error(`It did not render. ${JSON.stringify(state)}`);
          });
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(200);
        await page.evaluate((isFrozen) => {
          window.themeCheck.isFrozen = isFrozen;
        }, attempt > 0);
        const take = async (css) => {
          const calm = await page.evaluate(snapshot, {
            css,
            id: theme,
            isActive: false,
          });
          const active = await page.evaluate(snapshot, {
            css,
            id: theme,
            isActive: true,
          });
          elements = Math.max(elements, calm.count);
          return {
            hash: `${calm.hash} ${active.hash}`,
            difference: calm.difference || active.difference,
          };
        };
        let before = await take(original);
        for (const entry of open.filter(({ isDone }) => !isDone)) {
          const now = await take(entry.result.css);
          if (now.hash !== before.hash) {
            // The story may move by itself, so both have to come twice.
            const again = await take(original);
            const isStable =
              again.hash === before.hash &&
              (await take(entry.result.css)).hash === now.hash;
            before = isStable ? again : await take(original);
            if (!isStable) continue;
            entry.result.changed.set(story.id, {
              item: story.item,
              difference: now.difference,
            });
          }
          entry.isDone = true;
        }
      } catch (error) {
        // Vite reloads a page when it finds another package to prepare.
        if (attempt === TRIES - 1) throw error;
      } finally {
        await page.close();
      }
      if (open.every(({ isDone }) => isDone)) return;
    }
    for (const { result, isDone } of open)
      if (!isDone)
        unstable.set(story.id, [
          ...(unstable.get(story.id) ?? []),
          result.name,
        ]);
  }

  function report() {
    console.log(
      `${items.length} items, ${stories.length} stories, at most ${elements} elements in one story`,
    );
    const rows = results.map(({ name, reopened, changed }) => {
      const items = new Set([...changed.values()].map(({ item }) => item));
      const missed = [...changed]
        .filter(([, { item }]) => !reopened.has(item))
        .map(([story, { difference }]) => `${story}: ${difference}`);
      return {
        name,
        reopened: reopened.size,
        changed: items.size,
        missed,
        reopenedItems: [...reopened],
        changedItems: [...items],
      };
    });
    for (const { name, reopened, changed, missed } of rows) {
      console.log(
        `${missed.length === 0 ? "pass" : "FAIL"}  ${name}: ${reopened} reopened, ${changed} changed`,
      );
      for (const line of missed.slice(0, 5))
        console.log(`      missed ${line}`);
    }
    for (const [story, names] of unstable)
      console.log(`unstable  ${story}: ${names.join(", ")}`);
    for (const line of failed) console.log(`FAIL  ${line}`);
    const out = option("--out");
    if (out)
      writeFileSync(
        out,
        JSON.stringify({ rows, unstable: [...unstable], failed }, null, 2),
      );
    return (
      failed.length === 0 &&
      unstable.size === 0 &&
      rows.every(({ missed }) => missed.length === 0)
    );
  }
}

if (!existsSync(theme)) throw new Error(`${theme} does not exist.`);
let isOk;
try {
  isOk = await main();
} finally {
  cleanUp();
}
process.exit(isOk ? 0 : 1);
