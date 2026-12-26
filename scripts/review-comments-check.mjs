/* global document, innerWidth, location, window */
// Points at elements in the previews of a real app and comments on them:
//
//   node scripts/review-comments-check.mjs <app directory> [--screenshots <folder>]
//
// The app needs a design-kit.json, an installed Storybook, a Git repository and
// this build of the kit. The script writes three components with their stories.
// At the end every file of the app is as it was before.
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join, posix, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
// FAKE
import { fakeComments } from "./review-comments-fake.mjs";

const app = resolve(process.argv[2]);
const flag = process.argv.indexOf("--screenshots");
const shots = flag === -1 ? null : resolve(process.argv[flag + 1]);
if (shots) mkdirSync(shots, { recursive: true });

const config = JSON.parse(readFileSync(join(app, "design-kit.json"), "utf8"));
const folder = posix.join(config.paths.components, "comments-check");
const stateFolder = join(app, ".design-kit");
for (const path of [join(app, folder), stateFolder])
  if (existsSync(path)) throw new Error(`${path} exists. Remove it first.`);
function restore() {
  rmSync(stateFolder, { recursive: true, force: true });
  rmSync(join(app, folder), { recursive: true, force: true });
}

const board = `import { useState } from "react";
import { createPortal } from "react-dom";
import { Row } from "./row";

export function Board({ title = "Board", isWide = false }: { title?: string; isWide?: boolean }) {
  const [count, setCount] = useState(0);
  const [isOpen, setOpen] = useState(false);
  return (
    <section style={{ padding: 20, width: isWide ? 420 : 320 }}>
      <h2 style={{ position: "sticky", top: 0 }}>{title}</h2>
      <button type="button" onClick={() => setCount(count + 1)}>
        Clicked {count}
      </button>
      <button type="button" disabled>
        Not now
      </button>
      <button type="button" onClick={() => setOpen(true)}>
        Open dialog
      </button>
      <div className="list" tabIndex={0} role="group" aria-label="Rows" style={{ height: 90, overflow: "auto" }}>
        {["One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight"].map((name) => (
          <Row key={name} name={name} />
        ))}
      </div>
      {isOpen &&
        createPortal(
          <div role="dialog" aria-label="Details" style={{ position: "fixed", top: 90, left: 90, padding: 20, background: "white", color: "black", border: "1px solid" }}>
            <p>In a portal</p>
          </div>,
          document.body,
        )}
    </section>
  );
}
`;
const files = {
  "badge.tsx": `export function Badge({ children }: { children: string }) {
  return <strong style={{ padding: "2px 8px", border: "1px solid" }}>{children}</strong>;
}
`,
  "badge.stories.tsx": `import { Badge } from "./badge";
export default { title: "Comments/Badge", component: Badge };
export const Plain = { args: { children: "New" } };
`,
  "row.tsx": `import { Badge } from "./badge";
export function Row({ name }: { name: string }) {
  return (
    <p style={{ margin: 0, padding: 6 }}>
      <span>{name}</span> <Badge>{\`\${name} badge\`}</Badge>
    </p>
  );
}
`,
  "row.stories.tsx": `import { Row } from "./row";
export default { title: "Comments/Row", component: Row };
export const Plain = { args: { name: "Alone" } };
`,
  "board.tsx": board,
  "board.stories.tsx": `import { Board } from "./board";
export default { title: "Comments/Board", component: Board };
export const Plain = {};
export const Plays = {
  play: ({ canvasElement }: { canvasElement: HTMLElement }) =>
    canvasElement.querySelector("button")?.click(),
};
`,
};
const lineOf = (text) => board.slice(0, board.indexOf(text)).split("\n").length;

const results = [];
function check(name, ok, detail = "") {
  results.push(Boolean(ok));
  console.log(`${ok ? "pass" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}

let studio;
let output = "";
let exited;
let browser;
let page;
try {
  mkdirSync(join(app, folder));
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(app, folder, name), text);
  const kit = join(app, "node_modules/@devdogsuga/design-kit/dist/cli.js");
  studio = spawn(process.execPath, [kit, "review", "--no-open"], {
    cwd: app,
    env: { ...process.env, STORYBOOK_DISABLE_TELEMETRY: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  studio.stdout.on("data", (text) => (output += text));
  studio.stderr.on("data", (text) => (output += text));
  exited = new Promise((done) => studio.once("exit", done));
  // An error in an event handler ends the process without `finally`.
  process.once("uncaughtException", (error) => {
    console.error(error);
    studio.kill("SIGTERM");
    void exited.then(() => {
      restore();
      process.exit(1);
    });
  });
  for (const name of ["SIGINT", "SIGTERM"])
    process.once(name, () => studio.kill("SIGTERM"));

  async function link() {
    while (studio.exitCode === null) {
      const found = /Review studio: (\S+)/.exec(output)?.[1];
      if (found) return found;
      await sleep(100);
    }
    throw new Error("The command stopped.");
  }
  const url = await link();
  const { origin } = new URL(url);
  browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1500, height: 900 },
    colorScheme: "light",
    reducedMotion: "reduce",
    permissions: ["clipboard-read", "clipboard-write"],
  });
  page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", async (response) => {
    if (response.status() < 400 || !response.url().startsWith(origin)) return;
    errors.push(`${response.status()} ${response.url()}`);
  });
  const posted = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().startsWith(origin))
      posted.push(request.postDataJSON());
  });
  const lastPosted = (type) =>
    posted.findLast((action) => action.type === type);
  // FAKE
  const fake = await fakeComments(page);

  const axe = readFileSync(
    createRequire(
      // pnpm links the folder, and axe is next to the real one.
      realpathSync(
        join(app, "node_modules/@storybook/addon-a11y/package.json"),
      ),
    ).resolve("axe-core/axe.min.js"),
    "utf8",
  );
  const found = [];
  /** A picture in both themes and some widths, with what axe finds in each. */
  async function look(name, widths = [1500]) {
    for (const width of widths) {
      await page.setViewportSize({ width, height: width < 500 ? 800 : 900 });
      await page.waitForTimeout(200);
      const extra = await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      );
      if (extra > 0) found.push(`${name} at ${width}: ${extra} px too wide`);
      for (const theme of ["light", "dark"]) {
        await page
          .locator(".studioApp")
          .evaluate((node, theme) => (node.dataset.ui = theme), theme);
        await page.evaluate(axe);
        const violations = await page.evaluate(async () => {
          const { violations } = await window.axe.run(
            { exclude: [["iframe"]] },
            { iframes: false, resultTypes: ["violations"] },
          );
          return violations.map(
            ({ id, nodes }) => `${id} ${nodes[0].target.join(" ")}`,
          );
        });
        found.push(
          ...violations.map((text) => `${name} ${theme} ${width}: ${text}`),
        );
        if (shots)
          await page.screenshot({
            path: join(shots, `${name}-${width}-${theme}.png`),
          });
      }
      await page
        .locator(".studioApp")
        .evaluate((node) => (node.dataset.ui = "light"));
    }
    await page.setViewportSize({ width: 1500, height: 900 });
    await page.waitForTimeout(200);
  }
  const settled = (count = 1) =>
    page.waitForFunction(
      (count) =>
        document.querySelectorAll(".frame .preview").length === count &&
        !document.querySelector(".frame .preview[data-loading]"),
      count,
      { timeout: 45_000 },
    );
  const open = async (path, count) => {
    await page.goto(url + path);
    await settled(count);
  };
  const preview = page.frameLocator(".frame iframe:not(.old)").first();
  const box = page.locator(".commentBox");
  const field = box.getByRole("textbox", { name: "Comment" });
  const inspect = page.getByRole("switch", { name: "Inspect" });
  const outline = page.locator(".pickOutline:not(.scope)");
  const toast = page.locator(".toast");
  const isOn = (toggle) =>
    toggle.getAttribute("aria-checked").then((value) => value === "true");
  /** The largest distance between the sides of two elements on screen. */
  async function distance(one, other) {
    const [a, b] = [await one.boundingBox(), await other.boundingBox()];
    return Math.max(
      ...["x", "y", "width", "height"].map((key) => Math.abs(a[key] - b[key])),
    );
  }

  // ---- Inspect

  await open("/library/comments-board");
  check(
    "Inspect is on in the Library, with animations next to it",
    (await isOn(inspect)) &&
      (await isOn(page.getByRole("switch", { name: "Animations" }))),
  );
  const title = preview.getByRole("heading");
  await title.hover();
  await outline.waitFor();
  check(
    "Pointing at an element shows its component and tag",
    (await outline.innerText()) === "Board · h2" &&
      (await distance(outline, title)) < 3,
    `${await outline.innerText()}, ${await distance(outline, title)} px off`,
  );
  await page.mouse.move(5, 5);
  await outline.waitFor({ state: "detached" });
  const counter = preview.getByRole("button", { name: /Clicked/ });
  await counter.click();
  await box.waitFor();
  check(
    "A click opens the popover, and the app does not react",
    (await counter.innerText()) === "Clicked 0" &&
      (await field.evaluate((node) => node === document.activeElement)) &&
      (await box.locator("strong").innerText()) === "Board · button",
  );
  await look("popover", [1500, 900, 375]);
  await field.fill("Use a verb");
  await field.press("Shift+Enter");
  await field.pressSequentially("af1");
  await preview.getByRole("button", { name: "Not now" }).click({ force: true });
  await page.waitForFunction(
    () =>
      document.querySelector(".commentBox strong").innerText ===
      "Board · button",
  );
  check(
    "The text stays when the reviewer picks another element, also a disabled one",
    (await field.inputValue()) === "Use a verb\naf1",
    JSON.stringify(await field.inputValue()),
  );
  await page.keyboard.press("Escape");
  const closed = (await box.count()) === 0 && (await isOn(inspect));
  await page.keyboard.press("Escape");
  check(
    "Escape closes the popover, and then turns Inspect off",
    closed && !(await isOn(inspect)),
  );
  await counter.click();
  await preview.getByText("Clicked 1").waitFor();
  check("The app works with Inspect off", (await box.count()) === 0);
  await inspect.click();

  // Someone who uses only the keyboard.
  await inspect.focus();
  await page.keyboard.press("Shift+Tab");
  const focused = await preview
    .locator(":focus")
    .evaluate((node) => node.className);
  await page.keyboard.press("Enter");
  await box.waitFor();
  const kept = await field.inputValue();
  await box.getByRole("button", { name: "Cancel" }).press("Enter");
  check(
    "Enter picks the focused control, and the focus returns to the preview",
    focused === "list" &&
      kept === "Use a verb\naf1" &&
      (await counter.innerText()) === "Clicked 1" &&
      (await page.evaluate(() => document.activeElement?.tagName)) === "IFRAME",
    await page.evaluate(() => document.activeElement?.tagName),
  );
  await counter.click();
  check("Cancel throws the text away", (await field.inputValue()) === "");
  await page.keyboard.press("Escape");

  await preview.getByText("One badge").click();
  await box.waitFor();
  const parts = box.getByRole("group", { name: "Comment on" });
  check(
    "The popover lists the components around the element",
    (await parts.getByRole("button").allInnerTexts()).join() ===
      "Board,Row,Badge" &&
      (await box.getByRole("button", { name: /^Open / }).count()) === 0,
    (await parts.getByRole("button").allInnerTexts()).join(),
  );
  await parts.getByRole("button", { name: "Badge" }).click();
  await page.locator(".pickOutline.scope").waitFor();
  check(
    "An inner component gets an outline, and the popover says where it goes",
    (await box.innerText()).includes(
      "The comment appears in the review of Badge.",
    ),
  );
  await look("popover-parts");
  await field.fill("Too small");
  await field.press("Enter");
  await box.waitFor({ state: "detached" });
  const badge = lastPosted("add-comment");
  check(
    "The comment has its item, its preview and the source of its element",
    badge.item === "comments-badge" &&
      badge.severity === "blocking" &&
      badge.place.item === "comments-board" &&
      badge.place.story === "plain" &&
      badge.place.design === null &&
      typeof badge.source === "string" &&
      badge.element.sources[0].file.endsWith("comments-check/badge.tsx") &&
      badge.element.sources[1].component === "Row" &&
      !("rect" in badge.element),
    JSON.stringify({ ...badge, element: badge.element.sources }),
  );
  check(
    "A message says that the comment was added",
    (await toast.innerText()).includes("Comment added to Badge."),
    await toast.innerText(),
  );

  // Portals, sticky elements and play functions.
  await inspect.click();
  await preview.getByRole("button", { name: "Open dialog" }).click();
  await inspect.click();
  await preview.getByText("In a portal").click();
  await box.waitFor();
  check(
    "An element in a portal has its component",
    (await box.locator("strong").innerText()) === "Board · p",
  );
  await box.getByRole("button", { name: /Suggestion/ }).click();
  await field.fill("Shorter");
  await box.getByRole("button", { name: "Add", exact: true }).click();
  await box.waitFor({ state: "detached" });
  const portal = lastPosted("add-comment");
  check(
    "A suggestion on the item itself",
    portal.item === "comments-board" &&
      portal.severity === "suggestion" &&
      portal.element.sources[0].line === lineOf("<p>In a portal"),
    JSON.stringify(portal.element.sources[0]),
  );
  await open("/library/comments-board?story=plays");
  await preview.getByText("Clicked 1").waitFor();
  check("A play function can click while Inspect is on", await isOn(inspect));

  // A failed save keeps the text.
  await title.click();
  await field.fill("Do not lose me");
  await page.route(/\/_design-kit\/review$/, (route) =>
    route.request().method() === "POST" ? route.abort() : route.fallback(),
  );
  await field.press("Enter");
  await box.getByRole("alert").waitFor();
  check(
    "A comment that could not be saved stays in the popover",
    (await field.inputValue()) === "Do not lose me",
    await box.getByRole("alert").innerText(),
  );
  await page.unroute(/\/_design-kit\/review$/);
  await field.press("Enter");
  await box.waitFor({ state: "detached" });

  // Opening the inner component.
  await preview.getByText("One badge").click();
  await parts.getByRole("button", { name: "Row" }).click();
  await box.getByRole("button", { name: "Open Row" }).click();
  await page.waitForURL(/\/library\/comments-row/);
  await settled();
  check("The popover opens an inner component", (await box.count()) === 0);

  // Animations.
  await page.getByRole("switch", { name: "Animations" }).click();
  const paused = preview.locator("#design-kit-review-paused");
  await paused.waitFor({ state: "attached" });
  await page.getByRole("switch", { name: "Animations" }).click();
  await paused.waitFor({ state: "detached" });
  check("The switch pauses the animations of the previews", true);

  check("axe finds nothing", found.length === 0, found.join("\n      "));
  check(
    "No error in the page",
    errors.length === 0,
    [...new Set(errors)].join("\n      "),
  );
  console.log(`${fake.comments.length} comments in the fake`);
} catch (error) {
  check("The check ran to the end", false, error.stack);
  console.log(output.slice(-1500));
  if (shots && page)
    await page.screenshot({ path: join(shots, "stopped.png") }).catch(() => {});
  if (page)
    console.log(await page.evaluate(() => location.href).catch(() => ""));
} finally {
  await browser?.close();
  if (studio?.exitCode === null) studio.kill("SIGTERM");
  await exited;
  restore();
}
process.exit(results.every(Boolean) ? 0 : 1);
