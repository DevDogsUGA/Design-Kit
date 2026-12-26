/**
 * Checks who has the focus when stories and the user want it at the same time.
 * It needs no app and no build: `node scripts/review-focus-check.mjs`.
 *
 * A page stands in for the studio and has two previews on another origin. The
 * second one is hidden, as in a run of checks.
 */
/* global document, setTimeout, window */
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { chromium } from "playwright";

const studio = "http://127.0.0.1:3456";
const storybook = "http://127.0.0.1:3457";
const load = (path) =>
  stripTypeScriptTypes(
    readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8"),
  )
    .replaceAll("export function", "function")
    .replace(
      'import { useEffect } from "react";',
      "const useEffect = (run) => run();",
    );

const frame = (id, more = "") =>
  `<iframe id="${id}" src="${storybook}/${id}" allow="focus-without-user-activation" ${more}></iframe>`;
const studioPage = `<button id="start">Start</button><input id="notes">
${frame("preview")}
${frame("hidden", 'tabindex="-1" style="position:fixed;top:0;opacity:0;pointer-events:none;z-index:-1"')}
<script>${load("review/ui/focus.ts")}
useFocusMemory();
addEventListener("message", ({ source, data }) => {
  const frame = [...document.querySelectorAll("iframe")].find((one) => one.contentWindow === source);
  const page = { frame, restore: () => source.postMessage("restore", "${storybook}") };
  if (data === "entered") enterPreview(page);
  if (data === "focused") returnFocus(page, frame.id === "hidden");
});
</script>`;
const story = `<button id="button">Open</button><input id="field"><p id="text">Text</p>
<script>
window.events = [];
for (const type of ["focus", "blur"])
  addEventListener(type, ({ target }) => target.id && events.push(type + " " + target.id), true);
</script>`;
const storyPage = `<script>${load("storybook/review-focus.ts")}
const send = (text) => parent.postMessage(text, "${studio}");
const focus = keepFocus({ onTake: () => send("focused"), onEnter: () => send("entered") });
addEventListener("message", ({ data }) => data === "restore" && focus.restore());
</script>${story}`;

const results = [];
function check(name, ok, detail = "") {
  results.push(Boolean(ok));
  console.log(`${ok ? "pass" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}

const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  context.setDefaultTimeout(5000);
  await context.route("**/*", (route) => {
    const url = route.request().url();
    return route.fulfill({
      contentType: "text/html",
      body: url.startsWith(studio)
        ? studioPage
        : url.endsWith("/alone")
          ? story
          : storyPage,
    });
  });
  async function open() {
    const page = await context.newPage();
    page.on("pageerror", (error) => check("No errors", false, error.message));
    await page.goto(studio);
    const of = (id) => page.frame({ url: `${storybook}/${id}` });
    const [preview, hidden] = [of("preview"), of("hidden")];
    /** What a play function in another preview does. */
    const steal = async (from = hidden) => {
      await from.evaluate(() => document.querySelector("#field").focus());
      await page.waitForTimeout(80);
    };
    const texts = async () =>
      [
        await page.inputValue("#notes"),
        await preview.inputValue("#field"),
        await hidden.inputValue("#field"),
      ].join("|");
    return { page, preview, hidden, steal, texts };
  }

  // What a story sees, in the studio and in its own window.
  const plays = {
    "a field that the story disables": async () => {
      const field = document.querySelector("#field");
      field.focus();
      field.disabled = true;
      await new Promise((done) => setTimeout(done, 100));
      field.disabled = false;
    },
    "a field that loses the focus and is disabled later": async () => {
      const field = document.querySelector("#field");
      field.focus();
      await new Promise((done) => setTimeout(done, 100));
      field.disabled = true;
      await new Promise((done) => setTimeout(done, 100));
      field.disabled = false;
    },
    "a field that the story hides": async () => {
      const field = document.querySelector("#field");
      field.focus();
      await new Promise((done) => setTimeout(done, 100));
      field.hidden = true;
      await new Promise((done) => setTimeout(done, 100));
      field.hidden = false;
    },
    "a field that the story removes": async () => {
      const field = document.querySelector("#field");
      field.focus();
      await new Promise((done) => setTimeout(done, 100));
      field.remove();
      document.body.append(field);
      await new Promise((done) => setTimeout(done, 100));
    },
    "a call of blur": async () => {
      const field = document.querySelector("#field");
      field.focus();
      await new Promise((done) => setTimeout(done, 100));
      field.blur();
    },
    "a dialog that opens": async () => {
      document.querySelector("#field").focus();
      await new Promise((done) => setTimeout(done, 100));
      const dialog = document.createElement("dialog");
      dialog.id = "dialog";
      document.body.append(dialog);
      dialog.showModal();
      await new Promise((done) => setTimeout(done, 100));
    },
    "a field that keeps the focus": async () => {
      document.querySelector("#field").focus();
      await new Promise((done) => setTimeout(done, 100));
    },
    "two elements after each other": async () => {
      document.querySelector("#button").focus();
      await new Promise((done) => setTimeout(done, 100));
      document.querySelector("#field").focus();
      await new Promise((done) => setTimeout(done, 100));
    },
  };
  await Promise.all(
    Object.entries(plays).map(async ([name, play]) => {
      const seen = async (target) => {
        await target.evaluate(play);
        return target.evaluate(
          () =>
            `${document.activeElement.id || "body"}, ${window.events.join(", ")}`,
        );
      };
      const alone = await context.newPage();
      await alone.goto(`${storybook}/alone`);
      const expected = await seen(alone);
      const { page, hidden } = await open();
      await page.click("#notes");
      const actual = await seen(hidden);
      check(
        `A story sees the same as in its own window: ${name}`,
        actual === expected,
        actual === expected ? actual : `${actual} instead of ${expected}`,
      );
    }),
  );

  // What the user types.
  const places = {
    "a field of the studio": [({ page }) => page.click("#notes"), "abcdefgh||"],
    "a field of the studio, right after Tab": [
      async ({ page }) => {
        await page.click("#start");
        await page.keyboard.press("Tab");
      },
      "abcdefgh||",
    ],
    "a preview after a click": [
      async ({ page, preview }) => {
        await page.click("#notes");
        await preview.click("#field");
      },
      "|abcdefgh|",
    ],
    "a preview after Tab": [
      async ({ page, preview }) => {
        await page.click("#notes");
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        await preview.waitForFunction(
          () => document.activeElement.id === "field",
        );
      },
      "|abcdefgh|",
    ],
    "the studio, after a visit to a preview": [
      async ({ page, preview }) => {
        await preview.click("#field");
        await page.click("#notes");
      },
      "abcdefgh||",
    ],
  };
  for (const [name, [go, expected]] of Object.entries(places)) {
    const opened = await open();
    const { page, steal, texts } = opened;
    await go(opened);
    await page.keyboard.type("abcd");
    await steal();
    await page.keyboard.type("ef");
    await steal();
    await page.keyboard.type("gh");
    const found = await texts();
    check(`Typing stays in ${name}`, found === expected, found);
    await page.close();
  }
  const { page, preview, steal } = await open();
  await steal(preview);
  check(
    "A story that the user sees does not keep the focus",
    (await page.evaluate(() => document.activeElement.localName)) === "body",
  );
} finally {
  await browser.close();
}
const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed} of ${results.length} checks passed.`);
process.exitCode = failed ? 1 : 0;
