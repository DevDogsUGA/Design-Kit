/* global document, fetch, history, innerWidth, location, matchMedia, WheelEvent */
// Runs "design-kit review" in a real app and checks the studio in a browser:
//
//   node scripts/review-check.mjs <app directory> [--screenshots <folder>]
//     [--port <number>]
//
// The app needs a design-kit.json, an installed Storybook and this build of the
// kit. The script writes a component and two story files and edits .storybook/preview and
// design-kit.json, and undoes all of it at the end.
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
import { watchPreviewErrors } from "./preview-errors.mjs";
import { refuseExisting } from "./refuse-existing.mjs";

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
// The previews save their check results here.
const stateFolder = join(app, ".design-kit");
const hadState = existsSync(stateFolder);
const component = join(app, config.paths.components, "review-check.tsx");
const stories = join(app, config.paths.components, "review-check.stories.tsx");
// The history checks need a second component, and a new app has none.
const second = join(app, config.paths.components, "review-other.stories.tsx");
refuseExisting([component, stories, second]);
writeFileSync(
  second,
  `export default { title: "Check/Second", tags: ["proposed"] };
export const Only = { render: () => <p>Second component</p> };
`,
);
writeFileSync(
  component,
  `import type { ReactNode } from "react";

interface Props {
  /** Color of the notice. */
  tone?: "calm" | "loud";
  title: string;
  count?: number;
  closable?: boolean;
  children?: ReactNode;
}
export function Notice({ tone = "calm", title, count, closable, children }: Props) {
  return (
    <section data-tone={tone} style={{ width: 300, padding: 16, border: "1px solid" }}>
      <h2>{title}</h2>
      <p>{count === undefined ? "No count" : "Count " + count}</p>
      <p data-testid="wide">{matchMedia("(min-width: 600px)").matches ? "Wide" : "Narrow"}</p>
      {closable && <button type="button">Close</button>}
      {children}
    </section>
  );
}
export function Links() {
  return (
    <nav>
      <a href="/somewhere">Page link</a> <a href="#part">Part link</a>{" "}
      <button type="button" onClick={() => history.pushState(null, "", "?moved=1")}>
        Router
      </button>
      <form>
        <button>Send</button>
      </form>
      <a href="/top" target="_top">Top link</a>{" "}
      <span onClick={(event) => event.stopPropagation()}>
        <a href="/quiet">Quiet link</a>
      </span>
      <button type="button" onClick={() => (location.href = "/script")}>
        Script
      </button>
      <button type="button" onClick={() => history.back()}>Go back</button>
      <button
        type="button"
        onClick={(event) => {
          const { currentTarget } = event;
          void navigator.clipboard
            .writeText("copied")
            .then(() => (currentTarget.textContent = "Copied"));
        }}
      >
        Copy
      </button>
      <dialog open>
        <form method="dialog">
          <button>Close dialog</button>
        </form>
      </dialog>
      <button type="button" onClick={() => (location.hash = "part")}>
        Hash
      </button>
      <p id="part">Part</p>
    </nav>
  );
}
export function Tall() {
  return <div style={{ height: 3000 }}>Tall page</div>;
}
`,
);
writeFileSync(
  stories,
  // The dev server has to know the paths of tsconfig.json, also without vinext.
  `import { Links, Notice, Tall } from "${config.paths.components.replace(/^src\//, "~/")}/review-check";
export default { title: "Check/Notice", component: Notice, tags: ["proposed"] };
export const Plain = { args: { title: "Hello" } };
export const Loud = { args: { title: "Watch out", tone: "loud", count: 3 } };
export const WithElement = { args: { title: "Element", children: <b>Bold</b> } };
export const WithLinks = { render: () => <Links />, args: { title: "" } };
export const SlowPlay = {
  args: { title: "Slow" },
  play: () => new Promise((done) => setTimeout(done, 20000)),
};
export const LongPage = { render: () => <Tall />, args: { title: "" } };
`,
);

const previewFile = ["ts", "tsx"]
  .map((type) => join(app, `.storybook/preview.${type}`))
  .find((file) => existsSync(file));
const previewText = readFileSync(previewFile, "utf8");

const results = [];
function check(name, ok, detail = "") {
  results.push(Boolean(ok));
  console.log(`${ok ? "pass" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}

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
// A stopped check must not leave Storybook behind.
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

let browser;
let storybook;
let page;
try {
  const url = await link();
  const { origin } = new URL(url);
  browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1500, height: 900 },
    permissions: ["clipboard-read", "clipboard-write"],
  });
  page = await context.newPage();
  page.setDefaultTimeout(12_000);
  const errors = [];
  const previewErrors = await watchPreviewErrors(page, origin);
  page.on("console", (message) => {
    if (message.type() === "error" && message.location().url.startsWith(origin))
      errors.push(message.text());
  });
  const shot = (name) =>
    shots && page.screenshot({ path: join(shots, `${name}.png`) });
  const path = () => page.evaluate(() => location.pathname + location.search);
  const entries = () => page.evaluate(() => history.length);
  const settled = async (count) => {
    await page.waitForFunction(
      (count) =>
        document.querySelectorAll(".preview").length === count &&
        !document.querySelector(".preview[data-loading]"),
      count,
    );
    await page.waitForTimeout(400);
  };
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
  const button = (name) => page.getByRole("button", { name, exact: true });
  const preview = (index = 0) =>
    page.locator(".preview iframe").nth(index).contentFrame();

  // Access.
  const closed = await fetch(`${origin}/_design-kit/project`);
  // The browser logs the refused requests, so this visitor has its own page.
  const visitor = await browser.newContext();
  const visit = await visitor.newPage();
  visit.on("pageerror", (error) => errors.push(error.message));
  await visit.goto(`${origin}/library/check-notice`);
  const refusal = await visit.getByRole("alert").textContent();
  await visitor.close();
  check(
    "Without the private link, the page only asks for it",
    closed.status === 401 && refusal.startsWith("Open the private link first."),
    refusal,
  );
  await page.goto(`${url}/library/check-notice?story=loud`);
  // The first start also prepares the app's packages for the browser.
  await page
    .locator(".preview:not([data-loading])")
    .waitFor({ timeout: 45_000 });
  await settled(1);
  check(
    "The private link opens the page that was asked for",
    (await path()) === "/library/check-notice?story=loud",
    await path(),
  );
  const project = await page.evaluate(async () => {
    const read = async (path) => (await fetch(path)).json();
    const { project: shown } = await read("/_design-kit/review");
    return { ...(await read("/_design-kit/project")), ...shown };
  });
  storybook = project.storybook;
  const notice = project.items.find(({ id }) => id === "check-notice");
  check(
    "The list has components and written docs pages, without autodocs",
    notice.group === "Components" &&
      notice.status === "proposed" &&
      notice.stories.length === 6 &&
      project.items.some(({ kind }) => kind === "docs") &&
      project.items.every(({ stories }) =>
        stories.every(({ id }) => id !== "check-notice--docs"),
      ),
    `${project.items.length} items`,
  );

  // Props.
  const details = page.getByRole("complementary", { name: "Details" });
  await details.getByLabel("title").waitFor();
  const labels = await details.locator(".prop > span").allInnerTexts();
  check(
    "Props come from the component's types and the story",
    ["tone", "title", "count", "closable"].every((name) =>
      labels.includes(name),
    ) && !labels.includes("children"),
    labels.join(", "),
  );
  await shot("props");
  await details.getByLabel("title").fill("Edited title");
  await details.getByLabel("tone").selectOption({ label: "calm" });
  await details.getByLabel("closable").check();
  await preview().getByRole("heading", { name: "Edited title" }).waitFor();
  await preview().getByRole("button", { name: "Close" }).waitFor();
  check(
    "Edits show in the preview",
    (await preview().locator("[data-tone=calm]").count()) === 1,
  );
  await details.getByLabel("count").fill("");
  await details.getByRole("button", { name: "Reset" }).click();
  await preview().getByRole("heading", { name: "Watch out" }).waitFor();
  check(
    "Reset brings the story back",
    (await preview().locator("[data-tone=loud]").count()) === 1 &&
      (await preview().getByRole("button", { name: "Close" }).count()) === 0,
  );

  // A preview that opens with edits must also take the reset.
  await details.getByLabel("title").fill("Edited again");
  await preview().getByRole("heading", { name: "Edited again" }).waitFor();
  await button("Phone").click({ modifiers: ["Control"] });
  await settled(2);
  await preview(1).getByRole("heading", { name: "Edited again" }).waitFor();
  await details.getByRole("button", { name: "Reset" }).click();
  await preview(1).getByRole("heading", { name: "Watch out" }).waitFor();
  check("Reset also reaches a preview that opened with edits", true);
  await page.getByTitle("Show only Desktop").click();
  await settled(1);

  check(
    "A frame shows its device and the size of it",
    (await page.locator(".frameHead").innerText()).replace(/\s+/g, " ") ===
      "Desktop 1280 × 800",
    await page.locator(".frameHead").innerText(),
  );

  // Panels. The previews stay in the middle, also after the user moved them.
  /** How far the preview is from the middle of the canvas. */
  const fromMiddle = () =>
    page.evaluate(() => {
      const middle = (selector) => {
        const box = document.querySelector(selector).getBoundingClientRect();
        return [box.x + box.width / 2, box.y + box.height / 2];
      };
      const [x, y] = middle(".frame .preview");
      const [canvasX, canvasY] = middle(".canvas.main");
      return [Math.round(x - canvasX), Math.round(y - canvasY)];
    });
  const widthOf = async () =>
    (await page.locator(".canvas.main").boundingBox()).width;
  const toggleDetails = page.getByRole("button", {
    name: "Details",
    exact: true,
  });
  const offsets = [await fromMiddle()];
  const fullWidth = await widthOf();
  await toggleDetails.click();
  await page.waitForTimeout(200);
  offsets.push(await fromMiddle());
  const isWider = (await widthOf()) > fullWidth;
  await toggleDetails.click();
  await page.waitForTimeout(200);
  check(
    "Fitted previews stay in the middle when a panel closes",
    isWider && offsets.every(([x]) => Math.abs(x) <= 1),
    offsets.join(" and "),
  );
  await page.locator(".canvas.main").hover({ position: { x: 20, y: 300 } });
  await page.mouse.wheel(40, 60);
  await page.waitForTimeout(100);
  const moved = [await fromMiddle()];
  await toggleDetails.click();
  await page.waitForTimeout(200);
  moved.push(await fromMiddle());
  await toggleDetails.click();
  const line = page.getByRole("separator", { name: "Width of the item list" });
  await line.focus();
  for (let i = 0; i < 4; i += 1) await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(200);
  moved.push(await fromMiddle());
  await line.dblclick();
  await page.waitForTimeout(200);
  check(
    "Moved previews keep their place around the middle",
    moved[0].join() !== offsets[0].join() &&
      moved.every(([x, y]) =>
        [x - moved[0][0], y - moved[0][1]].every((n) => Math.abs(n) <= 1),
      ),
    moved.join(" and "),
  );
  await page.getByRole("button", { name: "Fit to view" }).click();

  // Selection. None of it adds to the history.
  const before = await entries();
  const bar = page.getByRole("toolbar", { name: "Preview" });
  await bar.getByRole("button", { name: "Plain" }).click();
  await preview().getByRole("heading", { name: "Hello" }).waitFor();
  await button("Phone").click();
  await settled(1);
  const narrow = await preview().getByTestId("wide").innerText();
  const width = await preview()
    .locator("html")
    .evaluate(() => innerWidth);
  check(
    "A phone preview has the real width of a phone",
    narrow === "Narrow" && width === 375,
    `${width} px`,
  );
  await button("Desktop").click({ modifiers: ["Control"] });
  await settled(2);
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await bar.getByRole("button", { name: "Loud" }).click();
  await settled(4);
  await shot("four");
  check(
    "Compare shows every combination",
    (await path()) ===
      "/library/check-notice?story=plain,loud&screen=desktop,phone" &&
      (await page.locator(".frameLabel").allInnerTexts()).includes(
        "Phone, Loud",
      ),
    await path(),
  );
  await details.getByLabel("title").fill("Only loud");
  await preview(2).getByRole("heading", { name: "Only loud" }).waitFor();
  await preview(3).getByRole("heading", { name: "Only loud" }).waitFor();
  check(
    "An edit reaches every preview of that story and no other",
    (await preview(0).getByRole("heading", { name: "Hello" }).count()) === 1,
  );
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await page.getByRole("button", { name: "Desktop, Plain" }).click();
  await settled(1);
  check(
    "Stories, devices and frames add no history",
    (await entries()) === before,
    `${before} and ${await entries()}`,
  );

  if (project.colorSchemes.length > 1) {
    const isDark = (index) =>
      preview(index)
        .locator("html")
        .evaluate((node) => node.classList.contains("dark"));
    await button("Dark theme").click({ modifiers: ["Control"] });
    await settled(2);
    await shot("themes");
    check(
      "Each preview has its own theme",
      !(await isDark(0)) && (await isDark(1)),
      await path(),
    );
    // Playwright sets one color scheme for all frames, unless it is null.
    await page.emulateMedia({ colorScheme: null });
    const prefersDark = (index) =>
      preview(index)
        .locator("html")
        .evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches);
    const prefers = [await prefersDark(0), await prefersDark(1)];
    check(
      "The media query in each preview follows its theme",
      !prefers[0] && prefers[1],
      prefers.join(),
    );
    await page.emulateMedia({ colorScheme: "light" });
    await page.getByRole("button", { name: "Light", exact: true }).click();
    await settled(1);
  }

  // The view is cropped to the content, and a long page scrolls inside.
  const size = await page.locator(".preview").evaluate((node) => ({
    width: node.offsetWidth,
    height: node.offsetHeight,
  }));
  check(
    "A small component has a small frame",
    size.width < 400 && size.height < 500,
    `${size.width} by ${size.height}`,
  );
  await bar.getByRole("button", { name: "Long Page" }).click();
  await preview().getByText("Tall page").waitFor();
  await page.waitForFunction(
    () => document.querySelector(".preview").offsetHeight === 800,
  );
  const zoom = () =>
    page.getByRole("button", { name: "Zoom to 100%" }).innerText();
  const first = await zoom();
  const box = await page.locator(".preview").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 300);
  await page.waitForTimeout(300);
  const still = await page.locator(".preview").boundingBox();
  const scrolled = await preview()
    .locator("html")
    .evaluate((n) => n.scrollTop);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -200);
  await page.keyboard.up("Control");
  await page.waitForTimeout(300);
  check(
    "The wheel scrolls a long page, and Control zooms the canvas",
    scrolled === 300 && still.y === box.y && (await zoom()) !== first,
    `${scrolled} px, ${first} to ${await zoom()}`,
  );

  // Inspect is off, so a click is for the app.
  await bar.getByRole("button", { name: "With Links" }).click();
  await preview().getByText("Page link").waitFor();
  // The zoomed preview can lie under the panel, which would take the clicks.
  await page.getByRole("button", { name: "Fit to view" }).click();
  await page.waitForTimeout(300);
  const count = await entries();
  const press = (role, name) =>
    preview().getByRole(role, { name, exact: true }).click();
  await press("button", "Close dialog");
  const closes = (await preview().locator("dialog[open]").count()) === 0;
  await press("button", "Copy");
  await preview().getByRole("button", { name: "Copied" }).waitFor();
  check("A story can close its dialog and copy text", closes);
  for (const name of ["Router", "Send", "Script", "Go back"])
    await press("button", name);
  for (const name of ["Page link", "Top link", "Quiet link"])
    await press("link", name);
  await page.waitForTimeout(500);
  await press("link", "Part link");
  await press("button", "Hash");
  await page.waitForTimeout(500);
  const hash = await preview()
    .locator("html")
    .evaluate(() => location.hash);
  check(
    "Links, routers, forms and scripts in a story stay in it",
    (await entries()) === count &&
      (await path()).startsWith("/library/check-notice?story=with-links") &&
      hash === "#part" &&
      (await preview().getByText("Page link").count()) === 1,
    `${count} and ${await entries()}`,
  );
  await page.goto(`${origin}/library/check-notice?story=slow-play`);
  await page.locator(".preview:not([data-loading])").waitFor({ timeout: 6000 });
  check("A story shows while its play function runs", true);
  await page.goto(`${origin}/library/check-notice?story=long-page`);
  await settled(1);

  // History.
  const list = page.getByRole("navigation", { name: "Library" });
  const docs = project.items.find(({ kind }) => kind === "docs");
  const other = project.items.find(({ id }) => id === "check-second");
  const open = (item) =>
    list.getByRole("link", { name: item.name, exact: true }).first().click();
  const heading = (item) =>
    page.getByRole("heading", { level: 1, name: item.name }).waitFor();
  const from = await path();
  const start = await entries();
  await open(other);
  await heading(other);
  await settled(1);
  await shot("component");
  await open(docs);
  await heading(docs);
  await settled(1);
  await shot("docs");
  check("Each item adds one entry", (await entries()) === start + 2);
  await page.goBack();
  await heading(other);
  await page.goBack();
  await heading(notice);
  check("Back returns to the item and its story", (await path()) === from);
  await preview().getByText("Tall page").waitFor();
  await page.goForward();
  await heading(other);
  check("Forward works", (await path()).startsWith(`/library/${other.id}`));
  await page.reload();
  await heading(other);
  await settled(1);
  check("A reload keeps the item", true);
  const [tab] = await Promise.all([
    context.waitForEvent("page"),
    list
      .getByRole("link", { name: docs.name, exact: true })
      .first()
      .click({ modifiers: ["Control"] }),
  ]);
  await tab.getByRole("heading", { level: 1, name: docs.name }).waitFor();
  check("Control and click opens a new tab", true);
  await tab.close();
  await page.goto(`${origin}/library/not-here`);
  await page.getByText('no item named "not-here"').waitFor();
  check("A wrong address says so", true);

  // A new story file shows without a reload.
  await page.goto(`${origin}/library/check-notice`);
  await settled(1);
  // The page of Storybook itself, below, needs a Storybook that runs.
  await restartAfter(async () => {
    writeFileSync(
      stories,
      readFileSync(stories, "utf8") +
        'export const Added = { args: { title: "New" } };\n',
    );
    await bar.getByRole("button", { name: "Added" }).click();
    await preview().getByRole("heading", { name: "New" }).waitFor();
  });
  check("A new story appears by itself", true);

  // "Open in Storybook" leads to the same pages without the studio.
  const alone = await context.newPage();
  await alone.goto(`${storybook}/?path=/story/check-notice--loud`);
  const inner = alone.frameLocator("#storybook-preview-iframe");
  await inner.getByRole("heading", { name: "Watch out" }).waitFor();
  const taken = await inner.locator("body").evaluate((body) => {
    const zoom = new WheelEvent("wheel", {
      ctrlKey: true,
      deltaY: 9,
      cancelable: true,
      bubbles: true,
    });
    return !body.dispatchEvent(zoom);
  });
  check("The preview script stays off in Storybook itself", !taken);
  await alone.close();

  // An edit to Storybook's config makes Vite load the previews again.
  await page.goto(`${origin}/library/check-notice?story=loud`);
  await settled(1);
  await preview()
    .locator("html")
    .evaluate((html) => (html.dataset.old = ""));
  await restartAfter(() =>
    writeFileSync(previewFile, `${previewText}\n// review check\n`),
  );
  await preview().locator("html:not([data-old])").waitFor();
  await settled(1);
  await bar.getByRole("button", { name: "Plain" }).click();
  await settled(1);
  await preview().getByRole("heading", { name: "Hello" }).waitFor();
  await details.getByLabel("title").fill("After the reload");
  await preview().getByRole("heading", { name: "After the reload" }).waitFor();
  check("The studio finds a preview again after it loads again", true);

  // The Library keeps changed props, and Review never shows them.
  await page.goto(`${origin}/library/check-notice?story=plain`);
  await settled(1);
  await details.getByLabel("title").fill("Only in the Library");
  await preview()
    .getByRole("heading", { name: "Only in the Library" })
    .waitFor();
  await page.getByRole("link", { name: /^Review/ }).click();
  await page.getByRole("toolbar", { name: "Variation review" }).waitFor();
  await settled(3 * project.colorSchemes.length);
  const titles = await Promise.all(
    [...Array(3 * project.colorSchemes.length).keys()].map((index) =>
      preview(index).getByRole("heading").innerText(),
    ),
  );
  check(
    "Review shows the original props",
    titles.every((title) => title === "Hello"),
    titles.join(),
  );
  await page.getByRole("link", { name: "Library", exact: true }).click();
  await settled(1);

  // Settings.
  const settings = page.getByRole("dialog", { name: "Settings" });
  const phoneWidth = settings.getByRole("spinbutton", { name: "Phone Width" });
  const saveButton = settings.getByRole("button", { name: "Save" });
  const theme = () =>
    page.locator(".studioApp").evaluate((node) => node.dataset.ui);
  const onDisk = () => readFileSync(configFile, "utf8");
  await button("Settings").click();
  await settings.getByRole("radio", { name: "Dark" }).check();
  const chosen = await theme();
  await settings.getByRole("radio", { name: "System" }).check();
  await page.emulateMedia({ colorScheme: "light" });
  const light = await theme();
  await page.emulateMedia({ colorScheme: "dark" });
  await page.locator('.studioApp[data-ui="dark"]').waitFor();
  await page.emulateMedia({ colorScheme: "light" });
  check(
    "The studio theme applies at once, and System follows the computer",
    chosen === "dark" && light === "light",
    `${chosen}, ${light}`,
  );
  await settings.getByRole("tab", { name: "Studio" }).focus();
  await page.keyboard.press("ArrowDown");
  await settings.getByLabel("Drafts").waitFor();
  const isOnTab = await settings
    .getByRole("tab", { name: "Design-Kit" })
    .evaluate((node) => node === document.activeElement);
  await shot("settings");
  await page.keyboard.press("Home");
  check("The arrow keys change the tab", isOnTab);
  await phoneWidth.fill("402");
  await page.keyboard.press("Escape");
  await settings.getByText("Close without saving?").waitFor();
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);
  await settings.getByText("Close without saving?").waitFor();
  await settings.getByRole("button", { name: "Keep editing" }).click();
  check(
    "Unsaved settings stay after Escape and a click beside the window",
    (await phoneWidth.inputValue()) === "402" && onDisk() === configText,
  );
  await settings.getByText(/^Saving opens .* again\.$/).waitFor();
  await saveButton.click();
  await settings.getByText("Saved.").waitFor();
  const { review, ...kept } = JSON.parse(onDisk());
  const { review: reviewBefore, ...keptBefore } = config;
  check(
    "A save writes the new size and no other setting",
    review.breakpoints.phone.width === 402 &&
      JSON.stringify(kept) === JSON.stringify(keptBefore),
    JSON.stringify(review),
  );
  await settings.getByRole("button", { name: "Use defaults" }).click();
  await saveButton.click();
  await settings.getByText("Saved.", { exact: true }).waitFor();
  check(
    "The default sizes leave the file as it was",
    reviewBefore !== undefined || onDisk() === configText,
  );
  await phoneWidth.fill("410");
  const edited = onDisk().replace(/\n?$/, "\n\n");
  writeFileSync(configFile, edited);
  await saveButton.click();
  await settings.getByText("design-kit.json changed on disk").waitFor();
  check(
    "A file that changed on disk is not overwritten",
    onDisk() === edited && (await phoneWidth.inputValue()) === "410",
  );
  await page.keyboard.press("Escape");
  await settings.getByRole("button", { name: "Discard changes" }).click();
  await settings.waitFor({ state: "detached" });
  check(
    "The focus returns to the Settings button",
    await button("Settings").evaluate(
      (node) => node === document.activeElement,
    ),
  );
  writeFileSync(configFile, configText);

  await page.setViewportSize({ width: 390, height: 800 });
  for (const [opener, label] of [
    ["Details", "Details"],
    ["Item list", "Items"],
  ]) {
    await button(opener).click();
    const cover = page.getByRole("dialog", { name: label });
    await cover.waitFor();
    let outside = 0;
    for (let i = 0; i < 30; i += 1) {
      await page.keyboard.press("Tab");
      outside += await page.evaluate(() =>
        document.activeElement === document.body ||
        document.activeElement.closest("[aria-modal]")
          ? 0
          : 1,
      );
    }
    await page.keyboard.press("Escape");
    await cover.waitFor({ state: "detached" });
    check(
      `In a narrow window, "${opener}" keeps the keyboard until Escape`,
      outside === 0 &&
        (await button(opener).evaluate(
          (node) => node === document.activeElement,
        )),
      `${outside} times outside`,
    );
  }
  await button("Item list").click();
  await list.waitFor();
  await shot("narrow");
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - innerWidth,
  );
  check("The studio fits a narrow window", overflow <= 0, `${overflow} px`);
  errors.push(...previewErrors());
  check("No errors in the studio", errors.length === 0, errors.join(" | "));
} catch (error) {
  check("The check ran to the end", false, error.stack);
  if (shots) await page?.screenshot({ path: join(shots, "failure.png") });
  console.log(output);
} finally {
  await browser?.close();
  const stopped = Date.now();
  studio.kill("SIGINT");
  const code = await exited;
  const alive = storybook
    ? await fetch(storybook).then(
        () => true,
        () => false,
      )
    : false;
  if (storybook)
    check(
      "Ctrl+C stops the command and Storybook",
      code === 0 && !alive,
      `exit ${code}, ${Date.now() - stopped} ms`,
    );
  if (!hadState) rmSync(stateFolder, { recursive: true, force: true });
  rmSync(component);
  rmSync(stories);
  rmSync(second);
  writeFileSync(previewFile, previewText);
  writeFileSync(configFile, configText);
}
process.exit(results.length > 0 && results.every(Boolean) ? 0 : 1);
