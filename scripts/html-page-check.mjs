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
const failures = [];
async function check(name, test) {
  left.length = 0;
  errors.length = 0;
  try {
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
  } catch (error) {
    console.error(`${name}: ${error.message}`);
    failures.push(name);
  }
}

try {
  await check(
    "removes script listeners before reusing a root",
    async (frame) => {
      const calls = await frame.evaluate(() => {
        const root = document.getElementById("root");
        let count = 0;
        const mount = () =>
          window.mountHtmlPage(root, {
            html: "<button>Count</button>",
            script: `document.getElementById("root").addEventListener("click", count, { capture: true });`,
            globals: { count: () => count++ },
          });
        mount();
        const unmount = mount();
        root.querySelector("button").click();
        unmount();
        root.click();
        return count;
      });
      assert.equal(calls, 1);
    },
  );

  await check(
    "cleans up a removed root without waiting for a timer",
    async (frame) => {
      const result = await frame.evaluate(async () => {
        const root = document.getElementById("root");
        let calls = 0;
        window.mountHtmlPage(root, {
          html: "<p>Text</p>",
          css: "p { color: red; }",
          script: 'window.addEventListener("resize", count);',
          globals: { count: () => calls++ },
        });
        root.remove();
        await Promise.resolve();
        window.dispatchEvent(new Event("resize"));
        return [
          calls,
          document.head.querySelectorAll("style").length,
          root.childElementCount,
        ];
      });
      assert.deepEqual(result, [0, 0, 0]);
    },
  );

  await check("stops timers started through window", async (frame) => {
    const calls = await frame.evaluate(async () => {
      const root = document.getElementById("root");
      const calls = [];
      window.mountHtmlPage(root, {
        html: "",
        script: `
          window.setInterval(() => calls.push("interval"), 10);
          window.setTimeout(() => calls.push("timeout"), 10);
          window.requestAnimationFrame(() => calls.push("frame"));
        `,
        globals: { calls },
      })();
      await new Promise((done) => setTimeout(done, 100));
      return calls;
    });
    assert.deepEqual(calls, []);
  });

  await check("leaves the fragment set by another page", async (frame) => {
    await frame.evaluate(() => {
      const first = document.getElementById("root");
      const second = document.body.appendChild(document.createElement("div"));
      window.first = window.mountHtmlPage(first, { html: "<p>Other page</p>" });
      window.second = window.mountHtmlPage(second, {
        html: '<a href="#details">Details</a><p id="details">Details</p>',
      });
    });
    await frame.click('a[href="#details"]');
    assert.equal(await frame.evaluate(() => location.hash), "#details");
    await frame.evaluate(() => window.first());
    assert.equal(await frame.evaluate(() => location.hash), "#details");
    await frame.evaluate(() => window.second());
    assert.equal(await frame.evaluate(() => location.hash), "");
  });

  await check(
    "restores the address after two pages set fragments",
    async (frame) => {
      await frame.evaluate(() => {
        const a = document.getElementById("root");
        const b = document.body.appendChild(document.createElement("div"));
        window.history.replaceState({}, "", "#top");
        window.first = window.mountHtmlPage(a, {
          html: '<a href="#a">First</a>',
        });
        window.second = window.mountHtmlPage(b, {
          html: '<a href="#b">Second</a>',
        });
      });
      await frame.click('a[href="#a"]');
      await frame.waitForFunction(() => location.hash === "#a");
      await frame.click('a[href="#b"]');
      await frame.waitForFunction(() => location.hash === "#b");
      await frame.evaluate(() => window.first());
      assert.equal(await frame.evaluate(() => location.hash), "#b");
      await frame.evaluate(() => window.second());
      assert.equal(await frame.evaluate(() => location.hash), "#top");
    },
  );

  await check(
    "blocks a fragment resolved against a different base URL",
    async (frame) => {
      await frame.evaluate(() => {
        const base = document.head.appendChild(document.createElement("base"));
        base.href = "/other-path/";
        window.mountHtmlPage(document.getElementById("root"), {
          html: '<a href="#help">Help</a>',
        });
      });
      await frame.click('a[href="#help"]');
      assert.equal(new URL(frame.url()).pathname, "/frame");
      assert.equal(new URL(frame.url()).hash, "");
    },
  );

  await check("blocks forms with an invalid dialog method", async (frame) => {
    const prevented = await frame.evaluate(() => {
      const root = document.getElementById("root");
      window.mountHtmlPage(root, {
        html: `
          <iframe name="form-target"></iframe>
          <form id="invalid" method=" dialog " action="/invalid-method" target="form-target"><button>Send</button></form>
          <form id="override" method="dialog"><button formmethod=" dialog ">Send</button></form>`,
      });
      const invalid = document.getElementById("invalid");
      invalid.submit();
      return [...root.querySelectorAll("form")].map((form) => {
        const event = new window.SubmitEvent("submit", {
          bubbles: true,
          cancelable: true,
          submitter: form.querySelector("button"),
        });
        return !form.dispatchEvent(event);
      });
    });
    assert.deepEqual(prevented, [true, true]);
  });

  await check(
    "gives the script the real window and document",
    async (frame) => {
      const result = await frame.evaluate(() => {
        const root = document.getElementById("root");
        window.mountHtmlPage(root, {
          html: "<p>Page</p>",
          script: `
          const fn = Object.assign(() => {}, { version: "1.2" });
          window.onload = fn;
          window.onresize = fn;
          window.onerror = null;
          window.name = "preview";
          window.own = fn;
          document.addEventListener("test", window.own);
          document.removeEventListener("test", fn);
          const event = new MouseEvent("click", { view: window });
          document.querySelector("p").textContent = JSON.stringify([
            this === window, document.defaultView === window, window === self,
            window.name, event.view === window, window.own === fn, window.own.version
          ]);
        `,
        });
        return JSON.parse(root.textContent);
      });
      assert.deepEqual(result, [
        true,
        true,
        true,
        "preview",
        true,
        true,
        "1.2",
      ]);
    },
  );

  await check(
    "uses the document cascade and warns when pages share it",
    async (frame) => {
      const warnings = [];
      const onConsole = (message) => {
        if (message.type() === "warning") warnings.push(message.text());
      };
      frame.page().on("console", onConsole);
      const result = await frame.evaluate(() => {
        const first = document.getElementById("root");
        const second = document.body.appendChild(document.createElement("div"));
        const html =
          '<button class="action">Action</button><p class="lead">Page</p><nav>Menu</nav>';
        second.className = "second";
        document.documentElement.classList.add("dark");
        window.mountHtmlPage(first, {
          html,
          script: 'document.body.classList.add("open");',
          css: `
          :where(:root) { --ink: rgb(1, 2, 3); }
          html.dark { --size: 22px; font-size: 10px; }
          body { --weight: 700; }
          html body .action {
            color: var(--ink);
            font-size: var(--size);
            font-weight: var(--weight);
            animation: html-page-pulse 5s infinite;
          }
          nav { display: none; }
          body.open nav { display: block; }
          body p { color: red; }
          :is(html, body) p { padding-left: 5px; }
          .lead { color: blue; margin-top: 2rem; }
          @keyframes html-page-pulse { from { opacity: 0.5; } to { opacity: 1; } }
          @font-face { font-family: HtmlPageCheck; src: local("Arial"); }
        `,
        });
        window.mountHtmlPage(second, {
          html,
          css: ".second .action { color: blue; }",
        });
        const button = first.querySelector("button");
        const style = getComputedStyle(button);
        return [
          style.color,
          style.fontSize,
          style.fontWeight,
          button.getAnimations().length,
          [...document.fonts].some(({ family }) => family === "HtmlPageCheck"),
          getComputedStyle(second.querySelector("button")).color,
          getComputedStyle(document.body).getPropertyValue("--weight"),
          getComputedStyle(first.querySelector("nav")).display,
          getComputedStyle(first.querySelector(".lead")).color,
          getComputedStyle(first.querySelector(".lead")).marginTop,
          getComputedStyle(first.querySelector(".lead")).paddingLeft,
        ];
      });
      frame.page().off("console", onConsole);
      assert.deepEqual(result, [
        "rgb(1, 2, 3)",
        "22px",
        "700",
        1,
        true,
        "rgb(0, 0, 255)",
        "700",
        "block",
        "rgb(0, 0, 255)",
        "20px",
        "5px",
      ]);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /share.*styles/);
    },
  );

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
            window.setTimeout(() => window.setTimeout(() => calls.push("late"), 0), 60);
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

  await check("tracks what a registered callback starts", async (frame) => {
    const result = await frame.evaluate(async () => {
      const root = document.getElementById("root");
      const seen = [];
      const unmount = window.mountHtmlPage(root, {
        html: "<button>Go</button>",
        globals: { seen },
        script: `
          const listener = {
            handleEvent(event) {
              seen.push(event.currentTarget.tagName);
              document.documentElement.addEventListener("test", () => seen.push("html"));
              window.setInterval(() => seen.push("interval"), 10);
            },
          };
          document.body.addEventListener("run", listener, { once: true });
          document.body.addEventListener("run", listener, { once: true });
          const fn = () => seen.push("removed");
          document.body.addEventListener("test", fn, true);
          document.body.removeEventListener("test", fn, true);
          Promise.resolve().then(() => window.addEventListener("test", () => seen.push("promise")));
        `,
      });
      document.body.dispatchEvent(new Event("run"));
      document.body.dispatchEvent(new Event("run"));
      unmount();
      await new Promise((done) => setTimeout(done, 50));
      document.body.dispatchEvent(new Event("test", { bubbles: true }));
      return seen;
    });
    assert.deepEqual(result, ["BODY", "promise"]);
  });

  await check("restores a root that returns to the document", async (frame) => {
    const result = await frame.evaluate(async () => {
      const root = document.getElementById("root");
      const unmount = window.mountHtmlPage(root, {
        html: "<p>Page</p>",
        css: "p { color: rgb(1, 2, 3); }",
        script: 'document.querySelector("p").textContent = "Ready";',
      });
      root.remove();
      await new Promise((done) => setTimeout(done, 20));
      const detached = document.head.querySelectorAll("style").length;
      document.body.append(root);
      await new Promise((done) => setTimeout(done, 20));
      const attached = [
        root.textContent,
        getComputedStyle(root.querySelector("p")).color,
      ];
      unmount();
      return [detached, attached, root.textContent];
    });
    assert.deepEqual(result, [0, ["Ready", "rgb(1, 2, 3)"], ""]);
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

  await check("runs load handlers without an object", async (frame) => {
    const result = await frame.evaluate(() => {
      const root = document.getElementById("root");
      const calls = [];
      const unmount = window.mountHtmlPage(root, {
        html: "<p>Page</p>",
        script: `
          addEventListener("load", () => calls.push("listener"));
          addEventListener("resize", () => calls.push("resize"));
          onload = (event) => calls.push("onload " + event.type);
        `,
        globals: { calls },
      });
      window.dispatchEvent(new Event("resize"));
      unmount();
      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("load"));
      return [calls, window.onload];
    });
    assert.deepEqual(result, [["listener", "onload load", "resize"], null]);
  });

  await check("removes a listener after a wait", async (frame) => {
    const result = await frame.evaluate(async () => {
      const root = document.getElementById("root");
      const { removeEventListener } = window.EventTarget.prototype;
      const calls = [];
      const unmount = window.mountHtmlPage(root, {
        html: "<p>Page</p>",
        script: `
          const once = () => calls.push("once");
          const kept = () => calls.push("kept");
          document.addEventListener("own", once);
          document.addEventListener("own", kept);
          addEventListener("own", once);
          Promise.resolve().then(() => {
            document.removeEventListener("own", once);
            removeEventListener("own", once);
          });
        `,
        globals: { calls },
      });
      await new Promise((done) => setTimeout(done, 10));
      document.dispatchEvent(new Event("own", { bubbles: true }));
      unmount();
      document.dispatchEvent(new Event("own", { bubbles: true }));
      return [
        calls,
        window.EventTarget.prototype.removeEventListener ===
          removeEventListener,
      ];
    });
    assert.deepEqual(result, [["kept"], true]);
  });

  await check("takes back handlers such as window.onresize", async (frame) => {
    const result = await frame.evaluate(() => {
      const first = document.getElementById("root");
      const second = document.body.appendChild(document.createElement("div"));
      const own = () => {};
      window.onresize = own;
      window.onblur = null;
      const mount = (root) =>
        window.mountHtmlPage(root, {
          html: "<button>Go</button>",
          script: `
            window.onresize = () => {};
            document.onkeydown = () => {};
            document.body.onclick = () => {};
            document.querySelector("button").addEventListener("click", () => { window.onblur = () => {}; });
          `,
        });
      const handlers = () => [
        window.onresize === own,
        document.onkeydown,
        document.body.onclick,
        window.onblur,
      ];
      const unmountFirst = mount(first);
      first.querySelector("button").click();
      const unmountSecond = mount(second);
      unmountFirst();
      const isSet = window.onresize !== own;
      unmountSecond();
      const after = handlers();
      const unmount = mount(first);
      const later = () => {};
      document.onkeydown = later;
      unmount();
      return [isSet, after, document.onkeydown === later];
    });
    assert.deepEqual(result, [true, [true, null, null, null], true]);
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
  assert.deepEqual(failures, [], "HTML page checks failed.");
} catch (error) {
  if (shots) await page.screenshot({ path: join(shots, "html-page.png") });
  throw error;
} finally {
  await browser.close();
  server.close();
}
