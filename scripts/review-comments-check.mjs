/* global document, fetch, getComputedStyle, innerWidth, location, navigator, window */
// Points at elements in the previews of a real app and comments on them:
//
//   node scripts/review-comments-check.mjs <app directory> [--screenshots <folder>]
//     [--port <number>]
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
import { startAgent } from "./review-agent.mjs";

const app = resolve(process.argv[2]);
const option = (name) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? null : process.argv[at + 1];
};
const target = option("--screenshots");
const shots = target && resolve(target);
if (shots) mkdirSync(shots, { recursive: true });
const port = option("--port");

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
      <button type="button" onClick={(event) => event.currentTarget.parentElement?.querySelector("dialog")?.showModal()}>
        Open modal
      </button>
      <dialog aria-label="Modal">
        <em>In a modal</em>
      </dialog>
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
let agent;
try {
  mkdirSync(join(app, folder));
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(app, folder, name), text);
  const kit = join(app, "node_modules/@devdogsuga/design-kit/dist/cli.js");
  const args = ["review", "--no-open", ...(port ? ["--port", port] : [])];
  studio = spawn(process.execPath, [kit, ...args], {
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
  /** True from a change that starts Storybook again until its next preview. */
  let isRestartWanted = false;
  page.on("pageerror", (error) => {
    // Storybook ends while its old preview reads the list of stories. The studio
    // opens that preview again.
    const isOldPreview =
      error.message === "Failed to fetch" &&
      error.stack?.includes("getStoryIndexFromServer");
    // Or the old preview has just loaded, and its Vite client finds no server.
    const isOldClient =
      isRestartWanted &&
      error.message.startsWith("WebSocket closed without opened") &&
      error.stack?.includes("/@vite/client");
    if (!isOldPreview && !isOldClient)
      errors.push(
        `${new Date().toISOString()} ${error.message} ${error.stack ?? ""}`,
      );
  });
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
  const readComments = async () => {
    const review = await context.request.get(`${origin}/_design-kit/review`);
    return (await review.json()).comments;
  };
  const idOf = async (number) =>
    (await readComments()).find((comment) => comment.number === number).id;
  const agentReplies = async (number, text) =>
    agent.call("reply_to_comment", { comment: await idOf(number), text });
  const agentAddresses = async (number, summary) =>
    agent.call("mark_addressed", { comment: await idOf(number), summary });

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
  /** Null for any number of previews. */
  const settled = (count = 1) =>
    page.waitForFunction(
      (count) =>
        (count
          ? document.querySelectorAll(".frame .preview").length === count
          : document.querySelector(".frame .preview")) &&
        !document.querySelector(".frame .preview[data-loading]"),
      count,
      { timeout: 45_000 },
    );
  /**
   * Waits for the restart after a change to a file behind the item on the screen,
   * and for the page to hear of it.
   */
  const restartAfter = async (change) => {
    const readStorybook = async (response) => {
      const isAnswer =
        new URL(response.url()).pathname === "/_design-kit/storybook";
      return isAnswer ? response.json().catch(() => null) : null;
    };
    const { run } = await (
      await context.request.get(`${origin}/_design-kit/storybook`)
    ).json();
    const heard = page.waitForResponse(
      async (response) => {
        const now = await readStorybook(response);
        return now !== null && !now.isStarting && now.run > run;
      },
      { timeout: 60_000 },
    );
    await change();
    await heard;
    await page.waitForTimeout(300);
  };
  const open = async (path, count) => {
    await page.goto(url + path);
    await settled(count);
  };
  const preview = page.frameLocator(".frame iframe:not(.old)").first();
  const box = page.locator(".commentBox");
  const field = box.getByRole("textbox", { name: "Comment" });
  const inspect = page.getByRole("button", { name: "Inspect", exact: true });
  /** The preview hears about it in a message. A pick turns it off again. */
  async function setInspect(isActive) {
    if ((await isOn(inspect)) !== isActive) await inspect.click();
    await preview
      .locator("#design-kit-review-inspecting")
      .waitFor({ state: isActive ? "attached" : "detached" });
  }
  const outline = page.locator(".pickOutline:not(.scope)");
  const toast = page.locator(".toast");
  const isOn = (toggle) =>
    toggle.getAttribute("aria-pressed").then((value) => value === "true");
  /** The largest distance between the sides of two elements on screen. */
  async function distance(one, other) {
    const [a, b] = [await one.boundingBox(), await other.boundingBox()];
    return Math.max(
      ...["x", "y", "width", "height"].map((key) => Math.abs(a[key] - b[key])),
    );
  }

  /** The frame reports the place of an element in a message. */
  async function outlineAt(one, element) {
    let off = Infinity;
    for (let i = 0; i < 40 && off > 3; i += 1) {
      off = await distance(one, element).catch(() => Infinity);
      if (off > 3) await page.waitForTimeout(50);
    }
    return off;
  }

  /** The thread with this number in the panel. */
  const thread = (number) =>
    page.getByRole("article", { name: `Comment ${number}`, exact: true });
  const act = (number, name) =>
    thread(number).getByRole("button", { name, exact: true });

  // ---- Inspect

  await open("/library/comments-board");
  check(
    "Inspect is off in the Library, and the animations play",
    !(await isOn(inspect)) &&
      (await isOn(page.getByRole("button", { name: "Animations" }))),
  );
  const title = preview.getByRole("heading");
  await setInspect(true);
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
    "A click opens the popover, the app does not react, and Inspect ends",
    !(await isOn(inspect)) &&
      (await counter.innerText()) === "Clicked 0" &&
      (await field.evaluate((node) => node === document.activeElement)) &&
      (await box.locator("strong").innerText()) === "Board · button",
  );
  await look("popover", [1500, 900, 375]);
  await field.fill("Use a verb");
  await field.press("Shift+Enter");
  await field.pressSequentially("af1");
  await setInspect(true);
  await preview.getByRole("button", { name: "Not now" }).click({ force: true });
  // Both buttons have the same label, so the outline tells them apart.
  const disabled = preview.getByRole("button", { name: "Not now" });
  const moved = await outlineAt(outline, disabled);
  check("The outline moves to the other element", moved < 3, `${moved} px off`);
  check(
    "The text stays when the reviewer picks another element, also a disabled one",
    (await field.inputValue()) === "Use a verb\naf1",
    JSON.stringify(await field.inputValue()),
  );
  await page.keyboard.press("Escape");
  const closed = (await box.count()) === 0;
  await setInspect(true);
  await page.keyboard.press("Escape");
  await setInspect(false);
  check("Escape closes the popover, and it turns Inspect off", closed);
  await counter.click();
  await preview.getByText("Clicked 1").waitFor();
  check("The app works with Inspect off", (await box.count()) === 0);
  await setInspect(true);

  // Someone who uses only the keyboard.
  await page.getByRole("button", { name: "Compare", exact: true }).focus();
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
  await setInspect(true);
  await counter.click();
  check("Cancel throws the text away", (await field.inputValue()) === "");
  await page.keyboard.press("Escape");

  // The keys, which the preview sends on while it has the focus.
  const compare = page.getByRole("button", { name: "Compare", exact: true });
  const animations = page.getByRole("button", { name: "Animations" });
  /** A press of the key shows after the next message of the preview. */
  const becomes = async (button, isActive) => {
    for (let i = 0; i < 40 && (await isOn(button)) !== isActive; i += 1)
      await page.waitForTimeout(50);
    return (await isOn(button)) === isActive;
  };
  for (const where of ["studio", "preview"]) {
    if (where === "preview") await counter.click();
    else await page.locator(".frameSize").click();
    await page.keyboard.down("Control");
    const isAdding = await becomes(compare, true);
    await page.keyboard.up("Control");
    const isDone = await becomes(compare, false);
    await page.keyboard.down("m");
    const isPaused = await becomes(animations, false);
    const isPressed = await animations.evaluate((node) =>
      node.classList.contains("pressed"),
    );
    await page.keyboard.up("m");
    await page.keyboard.press("m");
    check(
      `The keys work and show on their buttons while the ${where} has the focus`,
      isAdding &&
        isDone &&
        isPaused &&
        isPressed &&
        (await becomes(animations, true)),
      `${isAdding}, ${isDone}, ${isPaused}, ${isPressed}`,
    );
    await page.keyboard.down("i");
    await becomes(inspect, true);
    await setInspect(true);
    await title.click();
    await box.waitFor();
    const staysOn = await isOn(inspect);
    // The system repeats a key that is down.
    await page.keyboard.down("i");
    await page.keyboard.down("i");
    await preview.getByText("One badge").click();
    await box.getByText("Badge", { exact: true }).waitFor();
    await page.keyboard.down("i");
    await page.keyboard.up("i");
    const isOver = await becomes(inspect, false);
    check(
      `Inspect picks while its key is down in the ${where}, and types nothing`,
      staysOn && isOver && (await field.inputValue()) === "",
      `${staysOn}, ${isOver}, ${await field.inputValue()}`,
    );
    await page.keyboard.press("Escape");
    await box.waitFor({ state: "detached" });
  }
  await page.keyboard.press("i");
  const isArmed = await becomes(inspect, true);
  await page.waitForTimeout(300);
  await page.keyboard.press("i");
  check(
    "A tap of the key is like a click on Inspect",
    isArmed && (await becomes(inspect, false)),
  );

  // Two previews, and the first one needs longer to read the source.
  const other = page.frameLocator(".frame iframe:not(.old)").nth(1);
  const button = other.getByText(/^Clicked/);
  const isBox = async (name) =>
    (await box.locator("strong").first().innerText()) === `Board · ${name}`;
  const slowDown = async () => {
    await open("/library/comments-board?story=plain&screen=desktop,phone", 2);
    await title.evaluate(() => {
      const { fetch } = window;
      const wait = new Promise((done) => (window.goOn = done));
      window.fetch = (...request) => wait.then(() => fetch(...request));
    });
  };
  /** Lets the first preview answer. The box has time to change after that. */
  const goOn = async () => {
    await title.evaluate(() => window.goOn());
    await page.waitForTimeout(1500);
  };
  await slowDown();
  await button.focus();
  await page.keyboard.down("i");
  await other.locator("#design-kit-review-inspecting").waitFor({
    state: "attached",
  });
  await setInspect(true);
  await page.waitForTimeout(300);
  await title.click();
  await button.click();
  await page.keyboard.up("i");
  await box.waitFor();
  await field.fill("About the phone");
  const isLast = await isBox("button");
  await goOn();
  check(
    "A slow answer of an earlier click leaves the comment box alone",
    isLast && (await isBox("button")),
    await box.locator("strong").first().innerText(),
  );
  await box.getByRole("button", { name: "Cancel" }).click();

  await slowDown();
  await button.focus();
  await page.keyboard.down("i");
  await other.locator("#design-kit-review-inspecting").waitFor({
    state: "attached",
  });
  await button.click();
  await box.waitFor();
  await title.click();
  await page.keyboard.up("i");
  await box.getByText("Loading the element that you clicked.").waitFor();
  const before = (await readComments()).length;
  await field.fill("About the title");
  await field.press("Enter");
  await page.waitForTimeout(500);
  const isWaiting =
    (await readComments()).length === before &&
    (await box.getByRole("button", { name: "Add" }).isDisabled());
  await goOn();
  check(
    "Enter saves nothing on the earlier element while the next one loads",
    isWaiting &&
      (await isBox("h2")) &&
      (await field.inputValue()) === "About the title",
    await box.innerText(),
  );
  await box.getByRole("button", { name: "Cancel" }).click();

  await slowDown();
  await button.focus();
  await page.keyboard.down("i");
  await other.locator("#design-kit-review-inspecting").waitFor({
    state: "attached",
  });
  await button.click();
  await box.waitFor();
  await title.click();
  await page.keyboard.up("i");
  await box.getByText("Loading the element that you clicked.").waitFor();
  await field.fill("About a page that reloads");
  await title.evaluate(() => location.reload());
  await box.getByText("The preview no longer has").waitFor({ timeout: 15_000 });
  check(
    "The comment box stops waiting for a page that reloaded",
    (await field.inputValue()) === "About a page that reloads",
  );
  await box.getByRole("button", { name: "Cancel" }).click();

  // The reviewer turns Inspect on and off before the element is gone.
  await slowDown();
  await setInspect(true);
  await title.click();
  await becomes(inspect, false);
  await setInspect(true);
  await setInspect(false);
  await title.evaluate((element) => element.remove());
  await preview.locator("body").evaluate(() => window.goOn());
  await page.waitForTimeout(1500);
  check(
    "Inspect stays off when an element is gone after the reviewer turned it off",
    !(await isOn(inspect)) && (await box.count()) === 0,
  );

  await slowDown();
  await setInspect(true);
  await other.locator("#design-kit-review-inspecting").waitFor({
    state: "attached",
  });
  await title.click();
  await button.click();
  await page.waitForTimeout(1000);
  const isNone = (await box.count()) === 0;
  await goOn();
  check(
    "One click on Inspect picks one element, also with two previews",
    isNone && (await isBox("h2")) && !(await isOn(inspect)),
  );
  await box.getByRole("button", { name: "Cancel" }).click();

  await button.focus();
  await page.keyboard.down("i");
  await becomes(inspect, true);
  await page.waitForTimeout(300);
  await page.keyboard.down("Control");
  await page.keyboard.up("Control");
  await page.waitForTimeout(200);
  const isStillOn = await isOn(inspect);
  await button.click();
  await box.waitFor();
  await page.keyboard.up("i");
  check(
    "Inspect goes on after Ctrl while its key is down",
    isStillOn && (await becomes(inspect, false)),
  );
  await box.getByRole("button", { name: "Cancel" }).click();
  await open("/library/comments-board");

  await setInspect(true);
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
  const scope = page.locator(".pickOutline.scope");
  const badgeOff = await outlineAt(
    scope,
    preview.locator("strong").filter({ hasText: "One badge" }),
  );
  await parts.getByRole("button", { name: "Row" }).click();
  const rowOff = await outlineAt(
    scope,
    preview.locator("p").filter({ hasText: "One badge" }),
  );
  await parts.getByRole("button", { name: "Badge" }).click();
  check(
    "The outline of the part moves to another part",
    badgeOff < 3 && rowOff < 3,
    `${badgeOff}, ${rowOff} px off`,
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
  await setInspect(false);
  await preview.getByRole("button", { name: "Open dialog" }).click();
  await setInspect(true);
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
  await setInspect(false);
  await preview.getByRole("button", { name: "Open modal" }).click();
  await setInspect(true);
  await preview.getByText("In a modal").click();
  await box.waitFor();
  const inModal = await box.locator("strong").innerText();
  const modalOutline = await distance(outline, preview.locator("em"));
  await box.getByRole("button", { name: "Cancel" }).click();
  check(
    "Inspect works in a modal dialog, which stays open",
    inModal === "Board · em" &&
      modalOutline < 3 &&
      (await preview.locator("dialog[open]").count()) === 1,
    `${inModal}, ${modalOutline} px off`,
  );
  await open("/library/comments-board?story=plain");
  await setInspect(true);
  await page
    .getByRole("toolbar", { name: "Preview" })
    .getByRole("button", { name: "Plays" })
    .click();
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
  await setInspect(true);
  await preview.getByText("One badge").click();
  await parts.getByRole("button", { name: "Row" }).click();
  await box.getByRole("button", { name: "Open Row" }).click();
  await page.waitForURL(/\/library\/comments-row/);
  await settled();
  check("The popover opens an inner component", (await box.count()) === 0);

  // Animations.
  await page.getByRole("button", { name: "Animations" }).click();
  const paused = preview.locator("#design-kit-review-paused");
  await paused.waitFor({ state: "attached" });
  await page.getByRole("button", { name: "Animations" }).click();
  await paused.waitFor({ state: "detached" });
  check("The button pauses the animations of the previews", true);

  // ---- Threads. 1 is on Badge, 2 and 3 are on Board.

  await open("/library/comments-board?story=plays&theme=dark");
  await act(2, "Reply").waitFor();
  check(
    "The Library lists the item's comments and those on components inside",
    (await page.locator(".notes").count()) === 2 &&
      (await page
        .getByRole("button", { name: /^Comments/ })
        .innerText()
        .then((text) => text.includes("3 open"))) &&
      (await thread(1).innerText()).includes("Badge in Board"),
    await thread(1).innerText(),
  );
  await thread(2).locator(".locate").click();
  await page.waitForURL((to) => !to.href.includes("plays"));
  await settled();
  check(
    "The place of a comment restores its story, device and theme",
    !page.url().includes("dark") && !page.url().includes("plays"),
    page.url(),
  );
  const kind = page.locator(".propEditor").getByRole("textbox");
  await kind.first().fill("Edited");
  await setInspect(true);
  await preview.getByRole("heading", { name: "Edited" }).click();
  await field.fill("Too long");
  await field.press("Enter");
  await box.waitFor({ state: "detached" });
  check(
    "A new comment gets the focus in the panel",
    ((await thread(4).getAttribute("class")) ?? "").includes("focused") &&
      lastPosted("add-comment").place.props.title === "Edited",
  );
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await preview.getByRole("heading", { name: "Board" }).waitFor();
  await thread(4).locator(".locate").click();
  await preview.getByRole("heading", { name: "Edited" }).waitFor();
  check("The place of a comment restores its props", true);

  // ---- Send feedback

  await open("/library/comments-board");
  const send = page.getByRole("button", { name: /^Send feedback/ });
  const unsent = Number((await send.innerText()).match(/\d+/)[0]);
  const waiting = await readComments();
  await send.click();
  const connect = page.getByRole("dialog", { name: "Connect an agent" });
  await connect.waitFor();
  const sending = lastPosted("send-feedback");
  check(
    "Send feedback sends the unsent comments with the versions on screen",
    unsent === 4 &&
      sending.changes.length === 0 &&
      sending.comments.length === unsent &&
      sending.comments.every(({ comment, version }) =>
        waiting.some(
          (known) => known.id === comment && known.version === version,
        ),
      ) &&
      (await readComments()).every(({ isSent }) => isSent) &&
      (await connect.innerText()).includes(`You sent ${unsent} comments.`),
    `${unsent} on the button, ${sending.comments.length} sent`,
  );
  await look("connect", [1500, 375]);
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await connect.getByRole("button", { name: "Copy settings" }).click();
  await connect.getByText("Copied").waitFor();
  const settings = JSON.parse(await clipboard());
  const { mcpCommand } = await page.evaluate(async () =>
    (await fetch("/_design-kit/project")).json(),
  );
  await connect.getByRole("button", { name: "Copy as Markdown" }).click();
  await page.waitForFunction(async () =>
    (await navigator.clipboard.readText()).startsWith("# Review of"),
  );
  const markdown = await clipboard();
  check(
    "The dialog copies the settings of the server, and the feedback",
    [
      settings.mcpServers["design-kit"].command,
      ...settings.mcpServers["design-kit"].args,
    ].join(" ") === mcpCommand &&
      markdown.includes("## Badge") &&
      markdown.includes("> Too small") &&
      markdown.includes("comments-check/badge.tsx:2"),
  );
  await page.keyboard.press("Escape");
  await connect.waitFor({ state: "detached" });
  check(
    "The button goes when everything is sent",
    (await send.count()) === 0 && (await thread(2).count()) === 1,
  );
  agent = await startAgent(app);

  // ---- Changes to a thread

  await act(2, "Reply").waitFor();
  await act(2, "Reply").click();
  const reply = thread(2).getByRole("textbox", { name: "Reply" });
  await reply.fill("At most three words");
  await reply.press("Enter");
  await thread(2).locator(".thread").waitFor();
  await act(2, "Edit").click();
  const edit = thread(2).getByRole("textbox", { name: "Edit comment" });
  await edit.fill("Much shorter");
  // The thread changes while the reviewer writes.
  await agentReplies(2, "Which words?");
  await thread(2).getByText("Which words?").waitFor();
  await edit.press("Enter");
  await thread(2).getByRole("alert").waitFor();
  const isKept = (await edit.inputValue()) === "Much shorter";
  await edit.press("Enter");
  await edit.waitFor({ state: "detached" });
  check(
    "An edit of an old thread is refused once, and keeps the text",
    isKept && (await thread(2).innerText()).includes("Much shorter"),
  );
  await act(2, "Reply").click();
  await reply.fill("Not finished");
  await reply.press("Escape");
  await reply.waitFor({ state: "detached" });
  await act(2, "Reply").click();
  const unfinished = await reply.inputValue();
  await act(2, "Cancel").click();
  await act(2, "Reply").click();
  check(
    "Escape keeps the text of a reply, and Cancel throws it away",
    unfinished === "Not finished" && (await reply.inputValue()) === "",
  );
  await act(2, "Cancel").click();
  await look("threads", [1500, 900]);
  await act(2, "Resolve").click();
  await page.getByText("1 resolved").click();
  await act(2, "Reopen").click();
  await act(2, "Resolve").waitFor();
  check("A comment can be resolved and opened again", true);
  await act(4, "Delete").click();
  await act(4, "Keep").click();
  await act(4, "Delete").click();
  await act(4, "Delete comment").click();
  await thread(4).waitFor({ state: "detached" });
  check("A comment can be deleted after a second click", true);
  await agentAddresses(3, "It has one word now.");
  await thread(3).getByText("Claude addressed this.").waitFor();
  check("The panel says what an agent did about a comment", true);

  // ---- Pins. 3 is on the heading of Plays, and 2 is in a dialog of Plain.

  await open("/library/comments-board?story=plays");
  const pin = (number) =>
    page.locator(".frame").getByRole("button", { name: `comment ${number}` });
  await pin(3).waitFor();
  /** How far the tip of a pin is from the upper right of its element. */
  async function offset(number, element) {
    const [a, b] = [
      await pin(number).boundingBox(),
      await element.boundingBox(),
    ];
    return Math.max(
      Math.abs(a.x - b.x - b.width),
      Math.abs(a.y + a.height - b.y),
    );
  }
  /** The frame reports a new place in its next animation frame. */
  async function isAt(number, element) {
    let distance = Infinity;
    for (let i = 0; i < 40 && distance > 3; i += 1) {
      distance = await offset(number, element).catch(() => Infinity);
      if (distance > 3) await page.waitForTimeout(50);
    }
    return distance;
  }
  const rows = preview.locator(".list");
  await setInspect(true);
  await preview.getByText("Two badge").click();
  await field.fill("Wrong color");
  await box.getByRole("button", { name: /Suggestion/ }).click();
  await field.press("Enter");
  await box.waitFor({ state: "detached" });
  const inList = (await readComments()).at(-1).number;
  const places = [
    await isAt(3, title),
    await isAt(inList, preview.getByText("Two badge")),
  ];
  check("Each pin is at its element", Math.max(...places) <= 3, places.join());
  await look("pins", [1500, 900, 375]);
  await rows.evaluate((node) => (node.scrollTop = 20));
  const afterScroll = await isAt(inList, preview.getByText("Two badge"));
  await rows.evaluate((node) => (node.scrollTop = 200));
  await pin(inList).waitFor({ state: "detached" });
  check(
    "A pin moves with the scroll box, which can also hide it",
    afterScroll <= 3 && (await pin(3).count()) === 1,
    `${afterScroll} px`,
  );
  await thread(inList).locator(".locate").click();
  await pin(inList).waitFor();
  check(
    "The place of a comment scrolls the page inside to its element",
    (await rows.evaluate((node) => node.scrollTop)) < 150 &&
      (await isAt(inList, preview.getByText("Two badge"))) <= 3,
  );
  await page.getByRole("button", { name: "Zoom in" }).click();
  await page.waitForTimeout(300);
  const zoomed = await isAt(3, title);
  await page.setViewportSize({ width: 1100, height: 760 });
  await page.waitForTimeout(300);
  const resized = await isAt(3, title);
  await page.setViewportSize({ width: 1500, height: 900 });
  check(
    "A pin stays at its element after a zoom and a resize",
    Math.max(zoomed, resized) <= 3,
    `${zoomed}, ${resized}`,
  );
  const rightPanel = page.getByRole("button", { name: "Details", exact: true });
  await rightPanel.click();
  await thread(3).waitFor({ state: "detached" });
  await pin(3).focus();
  await page.keyboard.press("Enter");
  await thread(3).waitFor();
  check(
    "A pin opens its thread, also with the keyboard and a closed panel",
    ((await thread(3).getAttribute("class")) ?? "").includes("focused"),
  );
  const pins = page.getByRole("button", { name: "Pins", exact: true });
  await pins.click();
  await pin(3).waitFor({ state: "detached" });
  await pins.click();
  await pin(3).waitFor();
  check("The button hides the pins", true);
  // Someone edits the component while its preview is open.
  const boardFile = join(app, folder, "board.tsx");
  writeFileSync(
    boardFile,
    board.replace("padding: 20, width", "padding: 45, width"),
  );
  await page.waitForFunction(
    () => !document.querySelector(".frame .preview[data-loading]"),
  );
  for (let i = 0; i < 60; i += 1) {
    const padding = await preview
      .locator("section")
      .evaluate((node) => getComputedStyle(node).paddingTop)
      .catch(() => "");
    if (padding === "45px") break;
    await page.waitForTimeout(200);
  }
  const edited = await isAt(3, title);
  writeFileSync(
    boardFile,
    board.replace("<h2 ", "<h4 ").replace("</h2>", "</h4>"),
  );
  const lost = page.locator(".pin.lost");
  // Every element is gone for a moment while the page takes the edit.
  await page.waitForFunction(
    () => {
      const pins = [...document.querySelectorAll(".pin.lost")];
      return pins.length === 1 && pins[0].textContent === "3";
    },
    undefined,
    { timeout: 20_000 },
  );
  check(
    "A pin follows an edit, and is gray when its element is gone",
    edited <= 3 &&
      ((await lost.getAttribute("aria-label")) ?? "").includes(
        "element not found",
      ),
    `${edited} px, ${await lost.getAttribute("aria-label")}`,
  );
  await look("pin-lost");
  // A click during the restart would find no preview.
  await restartAfter(() => writeFileSync(boardFile, board));
  await settled();
  await page.waitForFunction(
    () => !document.querySelector(".pin.lost"),
    undefined,
    { timeout: 20_000 },
  );
  check("The pin finds its element again", (await isAt(3, title)) <= 3);

  // Without comment 3, only the new comment holds up a story.
  await act(3, "Resolve").click();
  await page.getByText("1 resolved").waitFor();
  await open("/review/comments-board/variations?story=plain", null);
  await inspect.waitFor();
  const strip = page.locator(".reviewStrip");
  const row = page.locator(".variationTable tbody tr");
  const [total, cells] = [
    await page.locator(".cellButton").count(),
    await row.first().locator(".cellButton").count(),
  ];
  await setInspect(true);
  await title.click();
  await field.fill("Too close to the edge");
  await field.press("Enter");
  await box.waitFor({ state: "detached" });
  await strip
    .getByText("with feedback")
    .or(strip.getByText("Has feedback"))
    .waitFor();
  const number = (await readComments()).at(-1).number;
  check(
    "A blocking comment flags its story, and the page stays there",
    page.url().includes("/variations") &&
      (await row
        .first()
        .getByRole("button", { name: /Has feedback/ })
        .count()) === cells &&
      (await act(number, "Resolve").count()) === 1,
    page.url(),
  );
  await look("flagged", [1500, 900, 375]);
  for (let left = total; left > 0; left -= 1) {
    if (!page.url().includes("/variations")) break;
    await page.waitForFunction(
      () => !document.querySelector(".frame .preview[data-loading]"),
    );
    const next = strip.getByRole("button", { name: /Approve & Next/ });
    const before = page.url();
    if (await next.isEnabled().catch(() => false)) {
      await next.click();
      await page
        .waitForURL((to) => to.href !== before, { timeout: 12_000 })
        .catch(() => {});
    } else await page.keyboard.press("ArrowRight");
    await page.waitForTimeout(100);
  }
  const marked = posted
    .filter(({ type }) => type === "mark-variations")
    .flatMap(({ variations }) => variations);
  check(
    "Approve & Next skips the story with feedback, then opens another step",
    !page.url().includes("/variations") &&
      marked.length === total - cells &&
      !marked.some((key) => key.startsWith("plain/")),
    `${marked.length} of ${total} marked, ${page.url()}`,
  );

  await open("/library/comments-board");
  await page.waitForTimeout(500);
  const drafts = (await readComments()).filter(({ isSent }) => !isSent).length;
  await page.keyboard.press("Control+k");
  await page.keyboard.type("Send all");
  await page.keyboard.press("Enter");
  await toast
    .getByText(`Agents now see ${drafts} comments from you.`)
    .waitFor();
  check(
    "The palette sends everything, and a message says what agents see",
    drafts > 1 && lastPosted("send-feedback").comments.length === drafts,
    `${drafts} comments`,
  );

  // ---- Statuses

  await open("/library/comments-row", null);
  const bar = page.getByRole("list", { name: "Items by status" });
  await bar.getByRole("listitem", { name: "Open feedback, 2" }).waitFor();
  await open("/review/comments-row", null);
  await page.getByRole("button", { name: /^With feedback/ }).waitFor();
  await page.keyboard.press("Control+k");
  await page.keyboard.type("Open feedb");
  await page
    .getByRole("option", { name: /Open feedback/ })
    .first()
    .click();
  const options = page.getByRole("option");
  const narrowed = await options.allInnerTexts();
  check(
    "The list, the bar and the palette have the items with open feedback",
    narrowed.some((text) => text.includes("Board")) &&
      narrowed.some((text) => text.includes("Badge")) &&
      !narrowed.some((text) => text.includes("Foundations")),
    narrowed.join("|").replaceAll("\n", " "),
  );
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.locator(".palette").waitFor({ state: "detached" });

  // ---- News from agents. The page asks the server every two seconds.

  const isQuiet = (await toast.innerText()) === "";
  await agentAddresses(number, "The heading has more space.");
  await toast.getByText(`Claude addressed comment ${number}.`).waitFor();
  await look("news", [1500, 375]);
  await toast.getByRole("button", { name: "Open comment" }).click();
  await page.waitForURL(/\/review\/comments-board\/comments/);
  await thread(number).waitFor();
  const hasFocus = await thread(number).evaluate(
    (node) => node === document.activeElement,
  );
  check(
    "News from an agent opens the thread, also on another item",
    isQuiet && hasFocus && (await toast.innerText()) === "",
    `${isQuiet}, ${hasFocus}`,
  );
  await agentReplies(1, "Is 12 px right?");
  await toast.getByText("Claude replied to comment 1.").waitFor();
  await toast.getByRole("button", { name: "Open comment" }).click();
  await thread(1).getByText("Is 12 px right?").waitFor();
  check(
    "News about a component inside stays on the page that lists it",
    page.url().includes("/comments-board/comments"),
  );
  await agent.call("add_comment", {
    ...{ item: "comments-board", text: "Check the dialog too." },
    severity: "suggestion",
  });
  const own = (await readComments()).at(-1).number;
  await toast.getByText(`Claude wrote comment ${own}.`).waitFor();
  await toast.getByRole("button", { name: "Open comment" }).click();
  await act(own, "Change severity").click();
  await thread(own).getByRole("button", { name: "Blocking" }).click();
  await thread(own).getByRole("button", { name: "Save" }).click();
  await act(own, "Change severity").waitFor();
  check(
    "The reviewer changes only the severity of an agent's comment",
    (await readComments()).at(-1).severity === "blocking" &&
      (await act(own, "Edit").count()) === 0,
  );
  await page.setViewportSize({ width: 375, height: 800 });
  await open("/library/comments-board");
  await pin(number).click();
  await thread(number).waitFor();
  await thread(number).locator(".locate").click();
  await thread(number).waitFor({ state: "detached" });
  await pin(number).waitFor();
  check(
    "In a narrow window a pin opens the panel, and a place closes it",
    true,
  );
  await page.setViewportSize({ width: 1500, height: 900 });

  // ---- Text while a save is on its way. Another tab acts with a request.

  const reviewUrl = `${origin}/_design-kit/review`;
  /** Holds the saves of the page until the returned function runs. */
  function holdSaves() {
    let release;
    saves = new Promise((done) => (release = done));
    return release;
  }
  let saves = null;
  await page.route(reviewUrl, async (route) => {
    await saves;
    await route.continue();
  });
  const elsewhere = async (action) => {
    const status = await page.evaluate(
      async ([address, body]) =>
        (
          await fetch(address, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
          })
        ).status,
      [reviewUrl, JSON.stringify(action)],
    );
    if (status !== 200) throw new Error(`${action.type} gave ${status}`);
  };
  const newest = async () => (await readComments()).at(-1);

  await open("/library/comments-board?story=plain");
  await setInspect(true);
  await title.click();
  await field.fill("First");
  let releaseSaves = holdSaves();
  await field.press("Enter");
  await field.pressSequentially(" and second");
  releaseSaves();
  await toast.getByText("Comment added to Board.").waitFor();
  const first = await newest();
  check(
    "Text typed during the save of a comment stays for the next one",
    first.text === "First" && (await field.inputValue()) === "and second",
    `${first.text}, ${await field.inputValue()}`,
  );
  await box.getByRole("button", { name: "Cancel" }).click();
  await act(first.number, "Reply").click();
  const answer = thread(first.number).getByRole("textbox", { name: "Reply" });
  await answer.fill("One");
  releaseSaves = holdSaves();
  await answer.press("Enter");
  await answer.pressSequentially(" two");
  releaseSaves();
  await thread(first.number).locator(".thread").waitFor();
  const nextReply = await answer.inputValue();
  await act(first.number, "Cancel").click();
  await act(first.number, "Edit").click();
  const change = thread(first.number).getByRole("textbox", {
    name: "Edit comment",
  });
  await change.fill("Changed");
  releaseSaves = holdSaves();
  await change.press("Enter");
  await change.pressSequentially(" more");
  releaseSaves();
  for (let i = 0; i < 40 && (await newest()).text !== "Changed"; i += 1)
    await page.waitForTimeout(50);
  const wholeEdit = await change.inputValue();
  await change.press("Enter");
  await change.waitFor({ state: "detached" });
  check(
    "The same is true for a reply, and an edit stays open with all of it",
    nextReply === "two" &&
      wholeEdit === "Changed more" &&
      (await newest()).text === "Changed more" &&
      (await newest()).replies.map(({ text }) => text).join() === "One",
    `${nextReply}, ${wholeEdit}, ${(await newest()).text}`,
  );

  // ---- Two tabs

  await act(first.number, "Edit").click();
  await change.fill("Only the text");
  const { id: about, version, text } = await newest();
  await elsewhere({
    ...{ type: "edit-comment", comment: about, version, text },
    severity: "suggestion",
  });
  await change.press("Enter");
  await thread(first.number).getByRole("alert").waitFor();
  await thread(first.number)
    .getByText("Someone changed the severity to Suggestion.")
    .waitFor();
  const keptText = await change.inputValue();
  await look("severity-changed", [1500, 900]);
  await change.press("Enter");
  await change.waitFor({ state: "detached" });
  check(
    "A second save after a refusal keeps the severity of someone else",
    keptText === "Only the text" &&
      (await newest()).text === "Only the text" &&
      (await newest()).severity === "suggestion",
  );
  await act(first.number, "Reply").click();
  await answer.fill("Not saved yet");
  await elsewhere({
    ...{ type: "delete-comment", comment: about },
    version: (await newest()).version,
  });
  const lostText = page.getByRole("textbox", {
    name: `Unfinished reply to comment ${first.number}`,
  });
  await lostText.waitFor();
  const hasLostFocus = await lostText.evaluate(
    (node) => node === document.activeElement,
  );
  await look("lost-reply", [1500, 900]);
  const lostDraft = page.locator(".lostDraft");
  await lostDraft.getByRole("button", { name: "Copy text" }).click();
  await lostDraft.getByText("Copied").waitFor();
  const copied = await clipboard();
  await lostDraft.getByRole("button", { name: "Discard" }).click();
  await lostDraft.waitFor({ state: "detached" });
  check(
    "A reply to a deleted comment stays until the reviewer discards it",
    copied === "Not saved yet" && hasLostFocus,
    `${copied}, ${hasLostFocus}`,
  );

  // ---- A pick that comes after its story

  /** The page reads the source of an element with these. */
  let reads = 0;
  let releaseReads;
  const readsGate = new Promise((done) => (releaseReads = done));
  const holdReads = async (route) => {
    if (route.request().resourceType() === "fetch") {
      reads += 1;
      await readsGate;
    }
    // Its page can be gone.
    await route.continue().catch(() => {});
  };
  const sources = /comments-check/;
  await open("/library/comments-board?story=plain");
  await setInspect(true);
  await page.route(sources, holdReads);
  await title.click();
  for (let i = 0; i < 40 && reads === 0; i += 1) await page.waitForTimeout(50);
  const isHeld = reads > 0 && (await box.count()) === 0;
  await page
    .getByRole("toolbar", { name: "Preview", exact: true })
    .getByText("Plays", { exact: true })
    .click();
  await preview.getByText("Clicked 1").waitFor();
  await settled();
  releaseReads();
  await page.waitForTimeout(700);
  const lateBoxes = await box.count();
  await title.click();
  await box.waitFor();
  await page.keyboard.press("Escape");
  check(
    "A pick that arrives after another story opened is dropped",
    isHeld && lateBoxes === 0,
    `${reads} reads held, ${lateBoxes} boxes`,
  );

  // ---- News over a panel that covers the page

  await page.setViewportSize({ width: 375, height: 800 });
  await page.getByRole("button", { name: "Details", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "Details" });
  await panel.waitFor();
  await agentReplies(number, "Is it better now?");
  const openComment = toast.getByRole("button", { name: "Open comment" });
  await openComment.waitFor();
  await openComment.focus();
  const stops = [];
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press("Tab");
    stops.push(
      await page.evaluate(() =>
        document.activeElement === document.body
          ? "page"
          : document.activeElement.closest("[aria-modal]")
            ? "panel"
            : "outside",
      ),
    );
  }
  const isInside = (await panel.locator(".toast").count()) === 1;
  await look("news-panel", [375]);
  check(
    "The button of a message is inside the panel that covers the page",
    isInside && !stops.includes("outside"),
    stops.join(),
  );
  await page.setViewportSize({ width: 1500, height: 900 });

  // ---- A file that takes over an import, so Storybook starts again

  await open("/library/comments-board");
  await setInspect(true);
  await preview.getByRole("button", { name: /Clicked/ }).click();
  await field.fill("Not saved yet");
  const countBefore = (await readComments()).length;
  const notice = page.locator(".frame .preview.waiting");
  const oneBadge = preview.locator(".list strong").first();
  const readProps = async () => {
    // The answer waits for the next Storybook.
    const answer = await context.request.get(
      `${origin}/_design-kit/props?id=comments-row`,
    );
    return answer.ok() ? Object.keys((await answer.json()).argTypes) : [];
  };
  const taking = join(app, folder, "badge.js");
  const texts = [await oneBadge.innerText()];
  const notices = [];
  const propsThen = [];
  for (const isAdded of [true, false]) {
    isRestartWanted = true;
    if (isAdded)
      // Vite looks for ".js" before ".tsx".
      writeFileSync(
        taking,
        `import { createElement } from "react";
export const Badge = () => createElement("strong", null, "Taken over");
`,
      );
    else rmSync(taking);
    await notice.waitFor({ timeout: 20_000 });
    notices.push(await notice.innerText());
    if (shots && isAdded)
      await page.screenshot({ path: join(shots, "restart.png") });
    propsThen.push((await readProps()).join());
    await settled();
    texts.push(await oneBadge.innerText());
    isRestartWanted = false;
  }
  check(
    "The previews say that Storybook starts again, and then open by themselves",
    notices.length === 2 &&
      notices.every((text) => text.startsWith("Storybook starts again,")) &&
      texts.join() === "One badge,Taken over,One badge",
    texts.join(),
  );
  await box.waitFor();
  check(
    "The comments and an unsaved one stay during a restart",
    (await field.inputValue()) === "Not saved yet" &&
      (await readComments()).length === countBefore,
  );
  check(
    "The prop types wait for the restart and show no error",
    propsThen.every((names) => names === "name") &&
      (await page.locator(".propEditor").count()) === 1 &&
      (await page.locator(".details [role=alert]").count()) === 0,
    propsThen.join(" | "),
  );
  await field.press("Escape");

  // ---- An item that leaves the app

  await open("/library/comments-row", null);
  await setInspect(true);
  await preview.getByText("Alone", { exact: true }).click();
  await field.fill("Lonely");
  await field.press("Enter");
  await box.waitFor({ state: "detached" });
  const lonely = (await newest()).number;
  rmSync(join(app, folder, "row.stories.tsx"));
  const strays = page.getByRole("button", { name: /^Comments on missing/ });
  await strays.waitFor({ timeout: 30_000 });
  await page.keyboard.press("Control+k");
  await page.keyboard.type("Send all");
  const canSendAll = await page
    .getByRole("option", { name: /Send all feedback/ })
    .count();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.locator(".palette").waitFor({ state: "detached" });
  await strays.click();
  const missing = page.getByRole("dialog", {
    name: "Comments on missing items",
  });
  await thread(lonely).waitFor();
  await look("missing-items", [1500, 375]);
  await act(lonely, "Edit").click();
  const lonelyText = missing.getByRole("textbox", { name: "Edit comment" });
  await lonelyText.press("Escape");
  await lonelyText.waitFor({ state: "detached" });
  const staysOpen = await missing.isVisible();
  await missing.getByRole("button", { name: /^Send feedback/ }).click();
  for (let i = 0; i < 40 && !(await newest()).isSent; i += 1)
    await page.waitForTimeout(50);
  const wasSent = (await newest()).isSent;
  await act(lonely, "Delete").click();
  await act(lonely, "Delete comment").click();
  await missing.getByText("No comments are left here.").waitFor();
  await missing.getByRole("button", { name: "Done" }).click();
  await missing.waitFor({ state: "detached" });
  check(
    "Comments on a missing item have a dialog, and Send all leaves them out",
    canSendAll === 0 &&
      staysOpen &&
      wasSent &&
      (await strays.count()) === 0 &&
      (await readComments()).every((comment) => comment.number !== lonely),
    `${canSendAll}, ${staysOpen}, ${wasSent}`,
  );

  check("axe finds nothing", found.length === 0, found.join("\n      "));
  check(
    "No error in the page",
    errors.length === 0,
    [
      ...new Set(errors),
      ...(output.match(/^Storybook starts again.*$/gm) ?? []),
    ].join("\n      "),
  );
} catch (error) {
  check("The check ran to the end", false, error.stack);
  console.log(output.slice(-1500));
  if (shots && page)
    await page.screenshot({ path: join(shots, "stopped.png") }).catch(() => {});
  if (page)
    console.log(await page.evaluate(() => location.href).catch(() => ""));
} finally {
  await browser?.close();
  await agent?.stop();
  if (studio?.exitCode === null) studio.kill("SIGTERM");
  await exited;
  restore();
}
process.exit(results.every(Boolean) ? 0 : 1);
