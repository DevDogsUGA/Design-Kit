/* global document, Event, getComputedStyle, HTMLFormElement, location, setTimeout, window */
// Checks mountHtmlPage and HtmlPage in a real browser:
//
//   node scripts/html-page-check.mjs <app directory> [--screenshots <folder>]
//
// The app needs this build of the kit and React. The script bundles the two
// functions from the app and loads them in a frame with the `base` tag that the
// preview of Storybook has. It needs no Storybook.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { build } from "vite";

const app = resolve(process.argv[2]);
const flag = process.argv.indexOf("--screenshots");
const shots = flag === -1 ? null : resolve(process.argv[flag + 1]);

/** The entry must be inside the app, which has the packages. */
async function bundle() {
  const folder = mkdtempSync(join(app, "html-page-check-"));
  try {
    const entry = join(folder, "entry.js");
    writeFileSync(
      entry,
      `import { mountHtmlPage } from "@devdogsuga/design-kit/storybook/base";
import { HtmlPage } from "@devdogsuga/design-kit/storybook";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
Object.assign(window, { mountHtmlPage, HtmlPage, createElement, createRoot });`,
    );
    const result = await build({
      root: folder,
      configFile: false,
      logLevel: "error",
      define: { "process.env.NODE_ENV": '"production"' },
      build: { write: false, lib: { entry, formats: ["es"] } },
    });
    const [{ output }] = Array.isArray(result) ? result : [result];
    return new Map(
      output
        .filter(({ type }) => type === "chunk")
        .map(({ fileName, code, isEntry }) => [
          isEntry ? "/entry.js" : `/${fileName}`,
          code,
        ]),
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const files = await bundle();
/** Requests of a form or a link. None may come. */
const left = [];
const server = createServer((request, response) => {
  const { pathname } = new URL(request.url ?? "/", "http://localhost");
  const code = files.get(pathname);
  if (code !== undefined) {
    response.setHeader("Content-Type", "text/javascript");
    response.end(code);
    return;
  }
  response.setHeader("Content-Type", "text/html; charset=utf-8");
  if (pathname === "/")
    response.end('<title>Studio</title><iframe src="/frame"></iframe>');
  else if (pathname === "/frame")
    response.end(
      '<!doctype html><title>Preview</title><base target="_parent"><div id="root"></div><script type="module" src="/entry.js"></script>',
    );
  else {
    if (pathname !== "/favicon.ico") left.push(pathname);
    response.end("<title>Another page</title>");
  }
}).listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch();
const context = await browser.newContext();
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));

/** Runs `test` in a new frame, and then looks whether anything left it. */
async function check(name, test) {
  await page.goto(origin);
  const frame = page.frames().find((one) => one.url().endsWith("/frame"));
  assert.ok(frame, "The frame did not load.");
  await frame.waitForFunction(() => "mountHtmlPage" in window);
  await test(frame);
  await page.waitForTimeout(100);
  assert.deepEqual(left, [], `${name}: a request left the preview`);
  assert.equal(context.pages().length, 1, `${name}: another tab opened`);
  assert.equal(await page.title(), "Studio", `${name}: the studio went away`);
  assert.deepEqual(errors, [], `${name}: errors in the page`);
  console.log(`ok ${name}`);
}

try {
  await check("takes everything back", async (frame) => {
    const result = await frame.evaluate(async () => {
      const root = document.getElementById("root");
      const before = document.documentElement.outerHTML;
      const calls = (window.calls = []);
      const mount = () =>
        window.mountHtmlPage(root, {
          html: '<p id="text">Text</p>',
          css: "#text { color: rgb(1, 2, 3); }",
          script: `
            const text = document.getElementById("text");
            let count = 0;
            text.textContent = fetch("/api/status") + " " + typeof later;
            setTimeout(() => calls.push("timeout"), 20);
            setInterval(() => calls.push("interval"), 20);
            requestAnimationFrame(function again() { calls.push("frame"); requestAnimationFrame(again); });
            document.addEventListener("keydown", () => calls.push("key"));
            Promise.resolve().then(() => new Promise((done) => window.setTimeout(done, 60))).then(() => setTimeout(() => calls.push("late"), 0));
            function later() {}
          `,
          globals: { fetch: (path) => `answer for ${path}` },
        });
      mount();
      const unmount = mount();
      const text = document.getElementById("text");
      const shown = [text.textContent, getComputedStyle(text).color];
      document.dispatchEvent(new Event("keydown"));
      const keys = calls.length;
      unmount();
      unmount();
      const after = document.documentElement.outerHTML;
      calls.length = 0;
      document.dispatchEvent(new Event("keydown"));
      await new Promise((done) => setTimeout(done, 150));
      const stopped = [...calls];
      mount();
      await new Promise((done) => setTimeout(done, 150));
      const running = [...new Set(calls)].sort();
      root.remove();
      await new Promise((done) => setTimeout(done, 50));
      calls.length = 0;
      await new Promise((done) => setTimeout(done, 100));
      return {
        ...{ shown, keys, isSame: before === after, stopped, running },
        dropped: [...calls],
        styles: document.head.querySelectorAll("style").length,
      };
    });
    assert.deepEqual(result, {
      shown: ["answer for /api/status function", "rgb(1, 2, 3)"],
      keys: 1,
      isSame: true,
      stopped: [],
      running: ["frame", "interval", "late", "timeout"],
      dropped: [],
      styles: 0,
    });
  });

  await check("runs what waits for the page to load", async (frame) => {
    const result = await frame.evaluate(() => {
      const root = document.getElementById("root");
      window.mountHtmlPage(root, {
        html: "<ol></ol>",
        script: `
          const list = document.querySelector("ol");
          const add = (text) => list.append(Object.assign(document.createElement("li"), { textContent: text }));
          document.addEventListener("DOMContentLoaded", () => add("ready"));
          window.addEventListener("load", { handleEvent: () => add("load") });
          add("script");
          var open = 1;
          let fetch = 2;
        `,
        globals: { fetch: () => null },
      });
      return [root.textContent, typeof window.open];
    });
    assert.deepEqual(result, ["scriptreadyload", "function"]);
  });

  await check("sends no form", async (frame) => {
    await frame.evaluate(() => {
      window.seen = [];
      window.mountHtmlPage(document.getElementById("root"), {
        html: `
          <form action="/sent"><button id="plain">Send</button></form>
          <form action="/sent" method="post" target="_blank"><button id="target">Send</button></form>
          <form action="/sent"><button id="other" formaction="/sent-other" formtarget="_top">Send</button></form>
          <form action="/sent"><input id="field" name="field"></form>
          <form action="/sent" id="code"></form>
          <dialog><form method="dialog"><button id="close">Close</button></form></dialog>`,
        script: `
          for (const form of document.querySelectorAll("form"))
            form.addEventListener("submit", (event) => { window.seen.push(event.submitter?.id ?? "none"); event.stopImmediatePropagation(); });
          document.querySelector("dialog").show();
          document.getElementById("code").submit();
          const added = document.createElement("form");
          added.action = "/sent-added";
          document.querySelector("dialog").append(added);
          HTMLFormElement.prototype.submit.call(added);
        `,
      });
    });
    await frame.click("#close");
    assert.equal(
      await frame.evaluate(() => document.querySelector("dialog").open),
      false,
    );
    for (const id of ["plain", "target", "other"]) await frame.click(`#${id}`);
    await frame.press("#field", "Enter");
    assert.deepEqual(await frame.evaluate(() => window.seen), [
      ...["close", "plain", "target", "other", "none"],
    ]);
  });

  await check(
    "sends other forms again after the page is gone",
    async (frame) => {
      const isNative = await frame.evaluate(() => {
        const { submit } = HTMLFormElement.prototype;
        const [first, second] = [1, 2].map(() => {
          const root = document.body.appendChild(document.createElement("div"));
          return window.mountHtmlPage(root, { html: "<form></form>" });
        });
        const isChanged = HTMLFormElement.prototype.submit !== submit;
        first();
        const isStillChanged = HTMLFormElement.prototype.submit !== submit;
        second();
        return [
          ...[isChanged, isStillChanged],
          HTMLFormElement.prototype.submit === submit,
        ];
      });
      assert.deepEqual(isNative, [true, true, true]);
    },
  );

  await check("keeps links in the preview", async (frame) => {
    await frame.evaluate(() => {
      const root = document.getElementById("root");
      window.unmount = window.mountHtmlPage(root, {
        html: `
          <a id="away" href="/left">Away</a>
          <a id="tab" href="/left-tab" target="_blank"><span>Tab</span></a>
          <a id="empty" href="">Empty</a>
          <a id="here" href="#place">Here</a>
          <a id="handled" href="#other">Handled</a>
          <svg width="20" height="20"><a id="drawn" href="/left-svg"><rect width="20" height="20"/></a></svg>
          <div style="height: 3000px"></div>
          <p id="place">Place</p>`,
        script: `
          document.getElementById("away").addEventListener("click", () => { document.title = "clicked"; });
          document.getElementById("handled").addEventListener("click", (event) => event.preventDefault());`,
      });
    });
    for (const id of ["away", "tab", "empty", "drawn"])
      await frame.click(`#${id}`);
    assert.equal(await frame.title(), "clicked");
    await frame.click("#away", { modifiers: ["ControlOrMeta"] });
    await frame.click("#away", { button: "middle" });
    await frame.click("#here", { modifiers: ["ControlOrMeta"] });
    const place = () =>
      frame.evaluate(() => [location.hash, window.scrollY > 0]);
    assert.deepEqual(await place(), ["", false]);
    await frame.click("#handled");
    assert.deepEqual(await place(), ["", false]);
    await frame.click("#here");
    assert.deepEqual(await place(), ["#place", true]);
    await frame.evaluate(() => window.unmount());
    assert.equal(await frame.evaluate(() => location.hash), "");
  });

  await check("reports a mistake and leaves nothing", async (frame) => {
    const result = await frame.evaluate(() => {
      const messageOf = (run) => {
        try {
          run();
          return "";
        } catch (error) {
          return error.message;
        }
      };
      const root = document.getElementById("root");
      const before = document.documentElement.outerHTML;
      window.count = 0;
      const thrown = messageOf(() =>
        window.mountHtmlPage(root, {
          ...{ html: "<p>Text</p>", css: "p {}" },
          script:
            'document.addEventListener("own", () => window.count++); throw new Error("own mistake");',
        }),
      );
      document.dispatchEvent(new Event("own"));
      return {
        thrown,
        count: window.count,
        isSame: before === document.documentElement.outerHTML,
        detached: messageOf(() =>
          window.mountHtmlPage(document.createElement("div"), {
            ...{ html: "", script: "" },
          }),
        ),
      };
    });
    assert.deepEqual(
      { ...result, detached: result.detached.includes("Append the root") },
      { thrown: "own mistake", count: 0, isSame: true, detached: true },
    );
  });

  await check("shows the page in React", async (frame) => {
    const texts = await frame.evaluate(async () => {
      const { createElement, createRoot, HtmlPage } = window;
      const root = createRoot(document.getElementById("root"));
      const styles = () => document.head.querySelectorAll("style").length;
      const show = async (name) => {
        root.render(
          createElement(HtmlPage, {
            html: '<b id="name"></b>',
            css: "b { color: red; }",
            script: `const name = ${JSON.stringify(name)}; document.getElementById("name").textContent = name;`,
          }),
        );
        await new Promise((done) => setTimeout(done, 50));
        return [document.getElementById("root").textContent, styles()];
      };
      const shown = [await show("one"), await show("two")];
      root.unmount();
      await new Promise((done) => setTimeout(done, 50));
      return [
        ...shown,
        [document.getElementById("root").textContent, styles()],
      ];
    });
    assert.deepEqual(texts, [
      ["one", 1],
      ["two", 1],
      ["", 0],
    ]);
  });
} catch (error) {
  if (shots) await page.screenshot({ path: join(shots, "html-page.png") });
  throw error;
} finally {
  await browser.close();
  server.close();
}
