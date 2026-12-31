/* global document, history, innerWidth, localStorage, location, window */
// Reviews and approves components in a real app, and checks the studio's Review
// in a browser:
//
//   node scripts/review-approval-check.mjs <app directory> [--screenshots <folder>]
//     [--port <number>]
//
// The app needs a design-kit.json, an installed Storybook with its story tests,
// a Git repository and this build of the kit. The script writes four drafts, one
// component, designs and a design-review.json. Four approvals move files. At the
// end every file of the app is as it was before.
//
// The server is the real one. `refuseNext` answers one action with an error that
// is hard to cause. The agent is a real "design-kit mcp".
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, posix, resolve } from "node:path";
import { setInterval } from "node:timers";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
import { watchPreviewErrors } from "./preview-errors.mjs";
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

const configText = readFileSync(join(app, "design-kit.json"), "utf8");
const config = JSON.parse(configText);
const { draft, ui, components } = config.paths;
const folder = posix.join(components, "approval-check");
const designFile = join(app, "design-review.json");
const stateFolder = join(app, ".design-kit");
const approvals = join(app, "design-approvals");
for (const path of [join(app, folder), designFile, stateFolder, approvals])
  if (existsSync(path)) throw new Error(`${path} exists. Remove it first.`);

/** Every file that Git does not ignore. */
function listFiles() {
  const { status, stdout, stderr } = spawnSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: app, encoding: "utf8" },
  );
  if (status !== 0) throw new Error(stderr);
  return stdout
    .split("\0")
    .filter((path) => path && existsSync(join(app, path)));
}
const before = new Map(
  listFiles().map((path) => [path, readFileSync(join(app, path))]),
);
/** Puts back what the steps and the approvals changed. */
function restore() {
  rmSync(stateFolder, { recursive: true, force: true });
  for (const path of listFiles())
    if (!before.has(path)) rmSync(join(app, path));
  for (const [path, content] of before) {
    const file = join(app, path);
    if (existsSync(file) && readFileSync(file).equals(content)) continue;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  for (const path of [join(app, folder), approvals])
    if (existsSync(path) && readdirSync(path).length === 0) rmdirSync(path);
}

const DEFAULT_BRANCH = "refs/remotes/origin/main";
function git(args) {
  const { status, stdout, stderr } = spawnSync("git", args, {
    cwd: app,
    encoding: "utf8",
    env: {
      ...process.env,
      // The index of the app stays as it is.
      GIT_INDEX_FILE: join(stateFolder, "check-index"),
      ...{ GIT_AUTHOR_NAME: "Check", GIT_AUTHOR_EMAIL: "check@example.com" },
      GIT_COMMITTER_NAME: "Check",
      GIT_COMMITTER_EMAIL: "check@example.com",
    },
  });
  if (status !== 0) throw new Error(stderr);
  return stdout.trim();
}
/** Does what a merge and a fetch do, for an app without a remote. */
function putOnDefaultBranch() {
  git(["read-tree", "HEAD"]);
  git(["add", "--", approvals]);
  const tree = git(["write-tree"]);
  const commit = git(["commit-tree", tree, "-p", "HEAD", "-m", "Approve"]);
  git(["update-ref", DEFAULT_BRANCH, commit]);
}

/** What agents would write for the reviewer. */
const plan = {
  schemaVersion: 1,
  designs: [
    { id: "field", name: "Fieldwork", description: "Calm, with thin lines." },
    { id: "orbit", name: "Orbit", description: "Round and bold." },
  ],
  items: [
    {
      id: "approval-panel",
      name: "Panel",
      versions: {
        field: "designs-panel-fieldwork",
        orbit: "designs-panel-orbit",
      },
    },
  ],
  decisions: [
    {
      id: "layout",
      name: "Layout",
      description: "Where the title goes.",
      items: ["approval-panel"],
      options: {
        field: "Title above the text",
        orbit: "Title beside the text",
      },
    },
    {
      id: "corners",
      name: "Corners",
      items: ["approval-panel", "approval-sidebar"],
      options: { field: "Square corners", orbit: "Round corners" },
    },
  ],
};
const toDraft = posix.relative(folder, draft);
/** A step can stop every story with this loader before it renders. */
const waitText = `const wait = async () => {
  while (localStorage.getItem("approval-hold"))
    await new Promise((done) => setTimeout(done, 50));
};`;
const files = {
  // Storybook makes its id from the folder, so an approval changes it.
  [`${draft}/approval-chip.tsx`]: `export function Chip({ label, isStrong = false }: { label: string; isStrong?: boolean }) {
  return <span className={isStrong ? "p-2 font-bold" : "p-2"}>{label}</span>;
}
`,
  [`${draft}/approval-chip.stories.tsx`]: `import { Chip } from "./approval-chip";
${waitText}
export default { component: Chip, tags: ["proposed"], loaders: [wait] };
export const Plain = { args: { label: "Chip" } };
export const Strong = { args: { label: "Strong chip", isStrong: true } };
`,
  [`${draft}/approval-tag.tsx`]: `export function Tag() {
  return <span className="p-2">Tag</span>;
}
`,
  [`${draft}/approval-tag.stories.tsx`]: `import { Tag } from "./approval-tag";
export default { component: Tag, tags: ["proposed"] };
export const Plain = {};
`,
  [`${draft}/approval-note.tsx`]: `export function Note() {
  return <span className="p-2">Note</span>;
}
`,
  [`${draft}/approval-note.stories.tsx`]: `import { Note } from "./approval-note";
export default { title: "Approval/Note", component: Note, tags: ["proposed"] };
// The checks of its approval take longer than a preview needs to open.
export const Plain = {
  play: () => new Promise((done) => setTimeout(done, 8000)),
};
`,
  [`${draft}/approval-panel.tsx`]: `import type { ReactNode } from "react";
import { Chip } from "./approval-chip";

export function Panel({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <section className="w-72 border p-4">
      <h2>{title}</h2>
      <Chip label="New" />
      {children}
    </section>
  );
}
`,
  [`${draft}/approval-panel.stories.tsx`]: `import { Panel } from "./approval-panel";
${waitText}
export default { title: "Approval/Panel", component: Panel, tags: ["proposed"], loaders: [wait] };
export const Plain = { args: { title: "Panel" } };
export const WithText = { args: { title: "Panel", children: <p>Some text</p> } };
`,
  [`${folder}/sidebar.tsx`]: `import type { ReactNode } from "react";
import { Panel } from "${toDraft}/approval-panel";

export function Sidebar({ title = "Sidebar", children }: { title?: string; children?: ReactNode }) {
  return <Panel title={title}>{children}</Panel>;
}
`,
  [`${folder}/sidebar.stories.tsx`]: `import { Sidebar } from "./sidebar";
export default { title: "Approval/Sidebar", component: Sidebar };
export const Plain = {};
export const PaleText = {
  args: {
    children: <p style={{ background: "#ffffff", color: "#bbbbbb" }}>Hard to read</p>,
  },
};
export const FailingPlay = {
  play: () => {
    throw new Error("The menu did not open.");
  },
};
export const Broken = {
  render: () => {
    throw new Error("Broken on purpose.");
  },
};
// It passes only in the page of its story test. Several previews can each have the
// focus for a moment, so the focus alone does not make them fail.
export const TakesFocus = {
  args: { children: <input aria-label="Name" /> },
  play: ({ canvasElement }: { canvasElement: HTMLElement }) => {
    canvasElement.querySelector("input")?.focus();
    if (location.search.includes("viewMode=story") || !document.hasFocus())
      throw new Error("The page has no focus.");
  },
};
export const SlowPlay = {
  play: () => new Promise((done) => setTimeout(done, 5000)),
};
// Its text gets pale for a reason that no file of the app has.
export const Last = {
  render: () => (
    <Sidebar>
      <p
        style={{
          background: "#ffffff",
          color: localStorage.getItem("approval-check") ? "#bbbbbb" : "#000000",
        }}
      >
        Last text
      </p>
    </Sidebar>
  ),
};
`,
  [`${folder}/panel-fieldwork.stories.tsx`]: `import { Panel } from "${toDraft}/approval-panel";
export default { title: "Designs/Panel Fieldwork", component: Panel };
export const Plain = { args: { title: "Fieldwork panel" } };
export const Wide = { args: { title: "Wide fieldwork panel" } };
`,
  [`${folder}/panel-orbit.stories.tsx`]: `import { Panel } from "${toDraft}/approval-panel";
export default { title: "Designs/Panel Orbit", component: Panel };
export const Plain = { args: { title: "Orbit panel" } };
`,
};

const results = [];
function check(name, ok, detail = "") {
  results.push(Boolean(ok));
  console.log(`${ok ? "pass" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}

/** What an agent does after it built a change. */
async function agentAddresses(change, summary) {
  agent ??= await startAgent(app);
  await agent.call("mark_change_addressed", { change, summary });
}

// ---- The steps

let studio;
let output = "";
let exited;
let browser;
let page;
let agent;
const errors = [];
let previewErrors = () => [];
/** Why the studio refused an action. Many steps want that. */
const refusals = [];
try {
  mkdirSync(join(app, folder));
  for (const [path, text] of Object.entries(files))
    writeFileSync(join(app, path), text, { flag: "wx" });
  writeFileSync(designFile, `${JSON.stringify(plan, null, 2)}\n`);
  writeFileSync(
    join(app, "design-kit.json"),
    JSON.stringify({
      ...config,
      review: { breakpoints: { tablet: { width: 800, height: 1000 } } },
    }),
  );

  const kit = join(app, "node_modules/@devdogsuga/design-kit/dist/cli.js");
  const args = ["review", "--no-open", ...(port ? ["--port", port] : [])];
  studio = spawn(process.execPath, [kit, ...args], {
    cwd: app,
    env: {
      ...process.env,
      STORYBOOK_DISABLE_TELEMETRY: "1",
      // The approval files name this reviewer, whatever the computer's Git says.
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "user.name",
      GIT_CONFIG_VALUE_0: "Grace Hopper",
    },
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
  // A stopped check must not leave Storybook or its files behind.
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
    // A color in the middle of a transition has the wrong contrast.
    reducedMotion: "reduce",
  });
  page = await context.newPage();
  page.setDefaultTimeout(12_000);
  // Every step renders previews again. Chromium keeps the old ones for minutes,
  // up to 1.6 GB, and a small machine then stops it.
  const devtools = await context.newCDPSession(page);
  setInterval(
    () => devtools.send("HeapProfiler.collectGarbage").catch(() => {}),
    10_000,
  ).unref();
  previewErrors = await watchPreviewErrors(page, origin);
  page.on("console", (message) => {
    const { url } = message.location();
    // The next listener says more about a request that failed.
    if (
      message.type() === "error" &&
      url.startsWith(origin) &&
      !message.text().startsWith("Failed to load resource")
    )
      errors.push(message.text());
  });
  page.on("response", async (response) => {
    if (!response.url().startsWith(origin)) return;
    if (response.request().method() === "POST" && response.ok()) {
      const answer = await response.json().catch(() => null);
      if (answer?.ok === false)
        refusals.push([answer.error, answer.details].join("\n"));
    }
    if (response.status() < 400) return;
    const text = await response.text().catch(() => "");
    errors.push(`${response.status()} ${response.url()} ${text}`);
  });
  const posted = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      request.url() === `${origin}/_design-kit/review`
    )
      posted.push(request.postDataJSON());
  });
  /** Not through the page, because one step holds back its requests. */
  const readState = async () =>
    (await context.request.get(`${origin}/_design-kit/review`)).json();
  /** Waits until the server's state passes a test. */
  async function stateWith(test, timeout = 20_000) {
    const end = Date.now() + timeout;
    for (;;) {
      const state = await readState();
      if (test(state)) return state;
      if (Date.now() > end) throw new Error(`The state never had: ${test}`);
      await sleep(200);
    }
  }
  /** Answers the next action of this type with an error. */
  async function refuseNext(type, error, details) {
    const state = await readState();
    const address = `${origin}/_design-kit/review`;
    let isDone = false;
    async function refuse(route) {
      const request = route.request();
      const isWanted =
        !isDone &&
        request.method() === "POST" &&
        request.postDataJSON().type === type;
      if (!isWanted) return route.fallback();
      isDone = true;
      return route.fulfill({ json: { ok: false, error, details, state } });
    }
    await page.route(address, refuse);
  }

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
  /** A picture in both themes and three widths, with what axe finds in each. */
  async function look(name, widths = [1500]) {
    for (const width of widths) {
      await page.setViewportSize({ width, height: width < 500 ? 800 : 900 });
      await page.waitForTimeout(100);
      const measure = () =>
        page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      // The studio measures its bars after a resize, which takes longer on a
      // busy computer. A page that stays too wide still fails.
      const end = Date.now() + 2000;
      let extra = await measure();
      while (extra > 0 && Date.now() < end) {
        await sleep(100);
        extra = await measure();
      }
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
  }
  const path = () => page.evaluate(() => location.pathname + location.search);
  const entries = () => page.evaluate(() => history.length);
  const at = (part, timeout = 12_000) =>
    page.waitForURL((url) => (url.pathname + url.search).startsWith(part), {
      timeout,
    });
  const settled = async (count) => {
    await page.waitForFunction(
      (count) =>
        document.querySelectorAll(".frame .preview").length === count &&
        !document.querySelector(".frame .preview[data-loading]"),
      count,
      { timeout: 45_000 },
    );
  };
  const readRun = async () =>
    (await context.request.get(`${origin}/_design-kit/storybook`)).json();
  /** Waits until the studio shows a later Storybook than this one. */
  const laterThan = async (run) => {
    const end = Date.now() + 60_000;
    for (let now; !now || now.isStarting || now.run <= run;) {
      if (Date.now() > end) throw new Error("Storybook did not start again.");
      await page.waitForTimeout(300);
      now = await readRun();
    }
    await page.waitForTimeout(1000);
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
    // A Storybook that starts now can already have the change.
    while ((await readRun()).isStarting) await page.waitForTimeout(300);
    const { run } = await readRun();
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
  const panel = page.getByRole("complementary", { name: "Review panel" });
  const list = page.getByRole("complementary", { name: "Items" });
  const strip = page.getByRole("toolbar", { name: "Variation review" });
  const approveNext = strip.getByRole("button", { name: /Approve & Next/ });
  /** Approve waits until every preview has rendered. */
  const canApprove = () => approveNext.and(page.locator(":enabled")).waitFor();
  const marks = () =>
    posted.filter(({ type }) => type === "mark-variations").length;
  const storybookPage = () =>
    page.frames().find((frame) => frame.url().includes("/iframe.html"));
  /** Every page of Storybook has the same storage. */
  const holdStories = (isOn) =>
    storybookPage().evaluate((isOn) => {
      if (isOn) localStorage.setItem("approval-hold", "on");
      else localStorage.removeItem("approval-hold");
    }, isOn);
  /**
   * Runs a story again in its preview. `fails` is for the story "Last" of the
   * sidebar. The result is on its way when this returns.
   */
  const rerun = (storyId, fails = false) =>
    storybookPage().evaluate(
      async ({ storyId, fails }) => {
        if (fails) localStorage.setItem("approval-check", "on");
        else localStorage.removeItem("approval-check");
        const channel = window.__STORYBOOK_ADDONS_CHANNEL__;
        const ended = new Promise((done) =>
          channel.once("storyFinished", done),
        );
        channel.emit("forceRemount", { storyId });
        await ended;
      },
      { storyId, fails },
    );
  /** From now on, the page only knows what its own actions return. */
  async function deafen() {
    let release;
    const held = new Promise((done) => (release = done));
    const address = /\/_design-kit\/review(\?.*)?$/;
    let isHolding;
    const first = new Promise((done) => (isHolding = done));
    async function hold(route) {
      if (route.request().method() === "GET") {
        isHolding();
        await held;
      }
      return route.fallback();
    }
    await page.route(address, hold);
    // The page asks once at a time, so no older request is on its way then.
    await first;
    return async () => {
      await page.unroute(address, hold);
      release();
    };
  }
  const bar = page.getByRole("toolbar", { name: "Preview" });
  // In a narrow window, a side panel also has the role of a dialog.
  const dialog = page.locator("dialog[open]");
  const step = (name) =>
    panel.getByRole("link", { name: new RegExp(`^(Done|\\d) ?${name}`) });
  const button = (name) =>
    panel.getByRole("button", { name, exact: typeof name === "string" });
  const perStory = 3 * config.colorSchemes.length;
  /** Approving moves a draft and runs the app's checks. */
  const APPROVAL_MS = 90_000;
  const STORY_TESTS_MS = 120_000;
  async function openNextOf(item) {
    await page
      .getByText(`${item} is proposed.`)
      .waitFor({ timeout: APPROVAL_MS });
    await page.waitForURL(
      (url) =>
        url.pathname.startsWith("/review/") &&
        !url.pathname.endsWith("/approve"),
    );
  }
  const countOpen = ({ items }) =>
    Object.values(items).filter(({ status }) => status !== "approved").length;

  // The first item of the list.
  await page.goto(`${url}/review/`);
  const first = list.getByRole("navigation").getByRole("link").first();
  await first.waitFor();
  const wanted = new URL(await first.getAttribute("href"), origin).pathname;
  await at(wanted);
  check(
    "Review opens the first item of its list",
    (await entries()) <= 2,
    await path(),
  );
  const { items: known } = (await readState()).project;
  const chip = known.find(({ file }) =>
    file.endsWith("approval-chip.stories.tsx"),
  );
  const open = countOpen(await readState());
  await page.getByRole("link", { name: `Review ${open} open` }).waitFor();
  check("The Review link counts the items that are not approved", open >= 3);

  // The first draft. Nothing decides about it, so its variations come first.
  await list.getByRole("link", { name: chip.name, exact: true }).click();
  await at(`/review/${chip.id}/variations?story=plain`);
  await settled(perStory);
  const heads = await panel.locator("thead tr").first().innerText();
  check(
    "The devices have the sizes of the project",
    /800/.test(heads),
    heads.replace(/\s+/g, " "),
  );
  await look("variations", [1500, 900, 375]);
  const one = page.getByRole("checkbox", { name: /^Approve Desktop/ }).first();
  const total = perStory * 2;
  await one.click();
  await strip.getByText(`${total - 1} of ${total} pending`).waitFor();
  check("One preview of a group can be approved by itself", true);
  const length = await entries();
  await approveNext.click();
  await at(`/review/${chip.id}/variations?story=strong`);
  check(
    "Approve & Next approves the group and opens the next one",
    (await entries()) === length + 1,
  );
  await settled(perStory);
  await page.goBack();
  await at(`/review/${chip.id}/variations?story=plain`);
  await strip.getByText("Approved", { exact: false }).first().waitFor();
  await page.keyboard.press("u");
  await strip.getByText(`${total} of ${total} pending`).waitFor();
  await canApprove();
  await page.keyboard.press("a");
  await at(`/review/${chip.id}/variations?story=strong`);
  check("Back returns to a group, and the keys U and A work", true);
  await panel.getByText(`${total} passed`).waitFor({ timeout: 30_000 });
  check("Previews report their checks while the user reviews", true);
  await canApprove();
  await page.keyboard.press("a");
  await at(`/review/${chip.id}/approve`);
  check("After the last variation, the next unfinished step opens", true);

  // Its approval. The first try fails, and during the second the user looks at
  // the item in the Library.
  await look("approve", [1500, 375]);
  await refuseNext(
    "approve",
    "The app's checks failed, so nothing changed.",
    "src/pages/home.tsx(3,1): error TS2307: Cannot find module.",
  );
  // This name follows the draft. Another item with an approval is hard to have
  // here, so this adds one to the answer.
  writeFileSync(
    designFile,
    JSON.stringify({
      ...plan,
      items: [...plan.items, { id: chip.id, name: chip.name, versions: {} }],
    }),
  );
  const planAddress = /\/_design-kit\/review\/approval\?/;
  const problemText = "The name Panel is in two entries.";
  await page.route(
    planAddress,
    (route) => route.fulfill({ json: { files: [], problem: problemText } }),
    { times: 1 },
  );
  await button("Approve").click();
  await dialog.getByText(problemText).waitFor();
  const isStopped = await dialog
    .getByRole("button", { name: "Approve", exact: true })
    .isDisabled();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.route(
    planAddress,
    async (route) => {
      const response = await route.fetch();
      const answer = await response.json();
      const path = "design-approvals/ui-card.json";
      answer.files.splice(-1, 0, { path, change: "update" });
      await route.fulfill({ response, json: answer });
    },
    { times: 1 },
  );
  await button("Approve").click();
  await dialog.getByText(`${ui}/approval-chip.tsx`, { exact: true }).waitFor();
  const changes = await dialog.locator(".fileChanges").first().innerText();
  const records = await dialog.locator(".fileChanges").last().innerText();
  const isKept = await dialog
    .getByText("The approvals of other items stay valid.")
    .isVisible();
  await look("approve-dialog", [1500, 375]);
  await dialog.getByRole("button", { name: "Approve", exact: true }).click();
  await panel.getByText("error TS2307").waitFor();
  check(
    "The dialog shows the file changes, and a failure its output",
    changes.includes(`${draft}/approval-panel.tsx`) &&
      !changes.includes("design-approvals/"),
  );
  check(
    "The dialog lists the files of the review, and a problem stops it",
    isStopped &&
      isKept &&
      records.includes("design-review.json") &&
      records.includes("design-approvals/ui-card.json"),
    records.replace(/\s+/g, " "),
  );
  await look("approve-failed");
  await button("Approve").click();
  // Somebody edits the folders while the dialog is open.
  const settingsFile = join(app, "design-kit.json");
  const settingsText = readFileSync(settingsFile, "utf8");
  const settings = JSON.parse(settingsText);
  settings.paths = { ...settings.paths, ui: `${ui}-other` };
  await dialog.getByText(`${ui}/approval-chip.tsx`, { exact: true }).waitFor();
  writeFileSync(settingsFile, JSON.stringify(settings));
  await dialog.getByRole("button", { name: "Approve", exact: true }).click();
  await dialog
    .getByText(`${ui}-other/approval-chip.tsx`, { exact: true })
    .waitFor();
  check(
    "The dialog opens again with the new list when the folders changed",
    await dialog
      .getByText("The list of files that Approve changes")
      .isVisible(),
  );
  await look("approve-other-list");
  writeFileSync(settingsFile, settingsText);
  await dialog.getByRole("button", { name: "Approve", exact: true }).click();
  await dialog.getByText(`${ui}/approval-chip.tsx`, { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "Approve", exact: true }).click();
  await panel
    .getByText(/^(Moving the files|Running|Waiting for Storybook)/)
    .waitFor();
  check("The page shows each step while an approval runs", true);
  const { run: runOfChip } = await readRun();
  await page.getByRole("link", { name: "Library", exact: true }).click();
  await at(`/library/${chip.id}`);
  await page
    .getByText(`${chip.name} is proposed.`)
    .waitFor({ timeout: APPROVAL_MS });
  await page.waitForURL((url) => !url.pathname.includes(chip.id));
  const moved = new URL(page.url()).pathname.split("/").at(-1);
  await page.getByRole("heading", { name: chip.name, level: 1 }).waitFor();
  await settled(1);
  const [approvalFile] = readdirSync(approvals);
  const approval = JSON.parse(
    readFileSync(join(approvals, approvalFile), "utf8"),
  );
  check(
    "An approved draft moves, and the page follows its new id",
    approval.item === moved &&
      approval.proposedBy === "Grace Hopper" &&
      approval.variations.length === total &&
      existsSync(join(app, ui, "approval-chip.tsx")) &&
      !existsSync(join(app, draft, "approval-chip.tsx")),
    `${chip.id} is now ${moved}`,
  );
  await page.getByRole("link", { name: `Review ${open - 1} open` }).waitFor();

  const { items: named } = JSON.parse(readFileSync(designFile, "utf8"));
  check(
    "design-review.json names the new id",
    named.some(({ id }) => id === moved) &&
      !named.some(({ id }) => id === chip.id),
  );

  // Another studio in the same app reviews and approves the second draft.
  const tag = known.find(({ file }) =>
    file.endsWith("approval-tag.stories.tsx"),
  );
  const plans = { approve: "approval", withdraw: "withdrawal" };
  const versionOfPlan = async (type, item) => {
    const answer = await context.request.get(
      `${origin}/_design-kit/review/${plans[type]}`,
      { params: { item } },
    );
    return (await answer.json()).version;
  };
  const sendOnce = async (action) => {
    // An action about a decision names no item.
    const item = action.decision ? undefined : (action.item ?? tag.id);
    const source = item && (await readState()).items[item].source;
    const plan =
      action.type in plans ? await versionOfPlan(action.type, item) : undefined;
    const storybook = await context.request.get(
      `${origin}/_design-kit/storybook`,
    );
    const { run } = await storybook.json();
    const answer = await context.request.post(`${origin}/_design-kit/review`, {
      // The server refuses a mark that does not say which previews it is about.
      headers: { origin, "x-design-kit-run": String(run) },
      data: { item, source, plan, ...action },
      timeout: APPROVAL_MS,
    });
    return answer.json();
  };
  const tooEarly = [];
  /** As a person does, it tries again after Storybook has started again. */
  const send = async (action) => {
    const end = Date.now() + 60_000;
    for (;;) {
      const answer = await sendOnce(action);
      if (answer.ok) return;
      const isEarly = answer.isStale || answer.isFromOldPreview;
      if (!isEarly || Date.now() > end) throw new Error(answer.error);
      tooEarly.push(`${action.type} ${action.item ?? tag.id}`);
      await sleep(500);
    }
  };
  const versionOf = async (decision) =>
    (await readState()).decisions.find(({ id }) => id === decision).version;
  const keysOf = async (item) =>
    (await readState()).items[item].variations.map(({ key }) => key);
  const markAll = async (item) =>
    send({
      type: "mark-variations",
      item,
      variations: await keysOf(item),
      isApproved: true,
    });
  const passAll = async (item) =>
    send({
      type: "report-checks",
      item,
      results: (await keysOf(item)).map((variation) => ({
        variation,
        issues: [],
      })),
    });
  // The chip moved, and the Library still shows it.
  await laterThan(runOfChip);
  await page.goto(`${origin}/review/${tag.id}/approve`);
  await settled(1);
  await markAll(tag.id);
  await passAll(tag.id);
  await page.waitForTimeout(1000);
  // The approval starts before this result goes out, and moves its files.
  await rerun(tag.stories[0].id);
  const other = send({ type: "approve" });
  await panel
    .getByText(/^(Moving the files|Running|Waiting for Storybook)/)
    .waitFor();
  const isWaiting = await button("Approve").isDisabled();
  await openNextOf(tag.name);
  const pathThen = await path();
  await other;
  const tagNow = (await readState()).project.items.find(({ file }) =>
    file.endsWith("approval-tag.stories.tsx"),
  ).id;
  // Its files moved, and only an item on the screen starts Storybook again.
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill(tag.name);
  await page.getByRole("option", { name: tag.name }).first().waitFor();
  await page.keyboard.press("Enter");
  await stateWith(
    () =>
      posted.some(
        ({ type, item, results }) =>
          type === "report-checks" && item === tagNow && results.length > 0,
      ),
    45_000,
  );
  check(
    "A check that an approval interrupts runs again under the new id",
    true,
  );
  check(
    "The page follows an approval that another studio runs",
    isWaiting && !pathThen.includes("approval-tag"),
    pathThen,
  );

  // The third draft goes through every step. From here to its approval, the
  // user only clicks.
  await page.getByRole("link", { name: /^Review \d+ open$/ }).click();
  await list.getByRole("link", { name: "Panel", exact: true }).click();
  await at("/review/approval-panel/decisions");
  await settled(2);
  const names = await page.locator(".frameLabel").allInnerTexts();
  check(
    "An open decision shows the designs side by side",
    names.join() === "Fieldwork,Orbit",
    names.join(),
  );
  await look("decisions", [1500, 900, 375]);
  await bar.getByRole("button", { name: "Wide" }).click();
  await page.getByRole("button", { name: "Orbit, Plain" }).waitFor();
  check("A design without the story shows its first one and says so", true);
  await refuseNext("decide", "The review file is locked. Try again.");
  const layout = panel.getByRole("group", { name: /^Layout/ }).first();
  const option = (group, name) => group.getByRole("checkbox", { name });
  await option(layout, /Fieldwork/).click();
  await layout.getByText("The review file is locked.").waitFor();
  check(
    "A failed action shows its error where the user acted",
    (await layout.getByRole("alert").count()) === 1,
  );
  const hearChoice = await deafen();
  await send({
    type: "decide",
    decision: "layout",
    version: await versionOf("layout"),
    choice: { keep: ["orbit"], as: null, split: {} },
  });
  await option(layout, /Fieldwork/).click();
  await layout.getByText("Layout changed after you opened it").waitFor();
  const isNewer =
    (await option(layout, /Orbit/).isChecked()) &&
    !(await option(layout, /Fieldwork/).isChecked());
  await hearChoice();
  check("A click on an old decision is refused, and shows the newer", isNewer);
  await option(layout, /Orbit/).click();
  await layout.getByText("Undecided").waitFor();
  await option(layout, /Fieldwork/).click();
  await layout.getByText("One design").waitFor();
  await option(layout, /Orbit/).click();
  await layout.getByText("Choose how to ship").waitFor();
  await layout.getByRole("button", { name: "A/B test" }).click();
  const share = layout.getByRole("slider", { name: /Fieldwork/ });
  await share.waitFor();
  await share.focus();
  for (let i = 0; i < 5; i += 1) await page.keyboard.press("ArrowRight");
  await layout.getByText("55%").waitFor();
  await layout.getByText("45%").waitFor();
  await page.waitForTimeout(600);
  const { decisions } = await readState();
  const split = decisions.find(({ id }) => id === "layout").choice?.split;
  check(
    "An A/B test has shares that add up to 100",
    split?.field === 55 && split.orbit === 45,
    JSON.stringify(split),
  );
  const thumb = await share.boundingBox();
  const middle = thumb.y + thumb.height / 2;
  await page.mouse.move(thumb.x + thumb.width * 0.55, middle);
  await page.mouse.down();
  await page.mouse.move(thumb.x + thumb.width * 0.7, middle, { steps: 4 });
  const heldShare = await share.inputValue();
  await send({
    type: "decide",
    decision: "layout",
    version: await versionOf("layout"),
    choice: {
      keep: ["field", "orbit"],
      as: "test",
      split: { field: 20, orbit: 80 },
    },
  });
  await layout.getByText("Layout changed while you moved the slider").waitFor();
  await page.mouse.move(thumb.x + thumb.width * 0.8, middle, { steps: 4 });
  const during20 = await share.inputValue();
  await page.mouse.up();
  await page.waitForTimeout(500);
  const kept = (await readState()).decisions.find(({ id }) => id === "layout");
  await look("slider", [1500, 375]);
  check(
    "A held slider gives way to the answer of another studio",
    Number(heldShare) > 60 &&
      during20 === "20" &&
      kept.choice.split.field === 20,
    `${heldShare}, then ${during20}`,
  );
  await share.focus();
  await page.keyboard.press("ArrowRight");
  await layout.getByText("21%").waitFor();
  await stateWith(
    ({ decisions }) =>
      decisions.find(({ id }) => id === "layout").choice.split.field === 21,
  );
  check("The slider works again after that", true);
  const fill = panel.getByRole("group", { name: "Set unresolved" });
  await fill.getByRole("button", { name: "Orbit" }).click();
  await panel.getByText("2 / 2").waitFor();
  await look("decided");

  // Changes.
  await button(/Send feedback/).click();
  await page
    .getByRole("dialog", { name: "Connect an agent" })
    .getByRole("button", { name: "Done" })
    .click();
  await step("Requested changes").click();
  await at("/review/approval-panel/changes");
  await panel.getByText("With agents").first().waitFor();
  await agentAddresses("layout", "The title has a new prop.");
  await agentAddresses("corners", "The corners are round.");
  await panel.getByText("Claude reports this done.").nth(1).waitFor();
  check("A change that an agent reports waits for the reviewer", true);
  await look("changes", [1500, 375]);
  const change = (name) =>
    panel.locator("details", { has: page.getByText(name, { exact: true }) });
  await change("Layout")
    .getByRole("button", { name: "Needs more work" })
    .click();
  await change("Layout").getByText("With agents").waitFor();
  await agentAddresses("layout", "The title now has the prop.");
  await change("Layout").getByRole("button", { name: "Confirm" }).waitFor();
  const hearChange = await deafen();
  await send({
    type: "confirm-change",
    decision: "layout",
    version: await versionOf("layout"),
    isDone: false,
  });
  await change("Layout").getByRole("button", { name: "Confirm" }).click();
  await change("Layout").getByText("Layout changed after you").waitFor();
  const isBack = await change("Layout").getByText("With agents").isVisible();
  await hearChange();
  check("An old confirmation is refused, next to the newer change", isBack);
  await agentAddresses("layout", "The title has the prop again.");
  await change("Layout").getByRole("button", { name: "Confirm" }).click();
  await change("Corners").getByRole("button", { name: "Confirm" }).click();
  await panel.getByText("2 / 2 done").waitFor();
  check("The reviewer confirms a change or sends it back", true);
  await step("Dependencies").click();
  await at("/review/approval-panel/dependencies");
  await panel.getByText("1 / 1").waitFor();
  await look("dependencies");
  await panel.getByRole("link", { name: "Review variations" }).click();
  // Another reviewer decides again while a click waits for its preview.
  await at("/review/approval-panel/variations?story=plain");
  await settled(perStory);
  const panelBefore = (await readState()).items["approval-panel"];
  const marksThen = marks();
  await holdStories(true);
  const clicked = panel.getByRole("button", { name: /^With text/i }).first();
  await clicked.click();
  await panel.getByRole("button", { name: /Waits for its preview/ }).waitFor();
  const hearDecision = await deafen();
  await send({
    type: "decide",
    decision: "layout",
    version: await versionOf("layout"),
    choice: { keep: ["field"], as: null, split: {} },
  });
  await send({
    type: "confirm-change",
    decision: "layout",
    version: await versionOf("layout"),
    isDone: true,
  });
  await hearDecision();
  await page.getByText("A decision about Panel changed").waitFor();
  await look("decided-during-click", [1500, 375]);
  await holdStories(false);
  await clicked.and(page.locator(":not([aria-label*=Waits])")).waitFor();
  await canApprove();
  await page.waitForTimeout(500);
  const panelAfter = (await readState()).items["approval-panel"];
  check(
    "A click that waits is canceled when its decision changes",
    panelAfter.code === panelBefore.code &&
      panelAfter.source !== panelBefore.source &&
      marks() === marksThen,
    `${marks() - marksThen} marks`,
  );
  await page.goto(`${origin}/review/approval-panel/variations?story=plain`);
  for (const story of ["plain", "with-text"]) {
    await at(`/review/approval-panel/variations?story=${story}`);
    await settled(perStory);
    await panel
      .getByRole("group", { name: "On screen" })
      .getByText("Checks passed")
      .nth(perStory - 1)
      .waitFor({ timeout: 30_000 });
    await approveNext.click();
  }
  await at("/review/approval-panel/approve");
  await button("Approve").click();
  await dialog.getByText("design-approvals/approval-panel.json").waitFor();
  const { run: runOfApproval } = await readRun();
  await dialog.getByRole("button", { name: "Approve", exact: true }).click();
  await openNextOf("Panel");
  const approved = (await readState()).items["approval-panel"];
  check(
    "A draft goes through every step to Approved with clicks",
    approved.status === "approved" &&
      existsSync(join(app, ui, "approval-panel.tsx")) &&
      existsSync(join(approvals, "approval-panel.json")),
  );
  const next = list.getByRole("link").and(page.locator("[aria-current=page]"));
  check(
    "After an approval, the first item of the list opens",
    (await first.innerText()) === (await next.innerText()),
    await path(),
  );

  // Checks, in frames that nobody sees.
  await list.getByRole("link", { name: "Sidebar", exact: true }).click();
  await at("/review/approval-sidebar/variations?story=plain");
  await step("Checks").click();
  await at("/review/approval-sidebar/checks");
  // The approval moved Panel, and Sidebar imports it.
  await laterThan(runOfApproval);
  await settled(1);
  await button("Run checks").click();
  const search = page.getByRole("searchbox", { name: "Find an item" });
  await search.focus();
  let most = 0;
  /** The longest time that a page held the focus, not how often it took it. */
  let heldMs = 0;
  let lostAt = null;
  while (await panel.getByRole("progressbar").isVisible()) {
    const [frames, isFocused] = await page.evaluate(() => [
      document.querySelectorAll(".checkFrames iframe").length,
      document.activeElement?.matches(".search input"),
    ]);
    most = Math.max(most, frames);
    lostAt = isFocused ? null : (lostAt ?? Date.now());
    if (lostAt !== null) heldMs = Math.max(heldMs, Date.now() - lostAt);
    await page.waitForTimeout(40);
  }
  const all = perStory * 7;
  await page.waitForTimeout(500);
  const leftOf = ({ items }) =>
    items["approval-sidebar"].variations
      .filter(({ issues }) => issues === null)
      .map(({ key }) => key);
  const left = leftOf(await readState());
  const endedAt = Date.now() - 500;
  if (left.length > 0)
    await stateWith((state) => leftOf(state).length === 0).catch(() => {});
  check(
    "A run leaves no variation unchecked",
    left.length === 0,
    left.length > 0
      ? `${left.join()} for ${Date.now() - endedAt} ms after the run`
      : "",
  );
  // The story tests run for each size and theme, one after the other.
  await panel
    .getByText(`${perStory * 3} failed`)
    .waitFor({ timeout: STORY_TESTS_MS });
  await panel.getByText("running").first().waitFor({ state: "detached" });
  const issues = await panel.locator(".findings li").allInnerTexts();
  check(
    "A run checks every variation with at most four pages",
    most > 0 && most <= 4,
    `${all} variations, ${most} pages`,
  );
  check(
    "A play function does not keep the focus",
    heldMs < 500 &&
      (await search.evaluate((node) => node === document.activeElement)),
    `${heldMs} ms without it`,
  );
  check(
    "Axe, a failed play function and an error are three findings",
    issues.length === 3 &&
      issues.some((text) => text.includes("color-contrast")) &&
      issues.some((text) => text.includes("The menu did not open.")) &&
      issues.some((text) => text.includes("Broken on purpose.")),
    issues.join(" | ").replace(/\s+/g, " "),
  );
  await look("checks", [1500, 375]);
  for (const rule of ["color-contrast", "play"])
    await button(new RegExp(`^Waive ${rule}`)).click();
  await panel.getByText(`${perStory} failed`).waitFor();
  await button(/^Undo the waiver of play/).click();
  await panel.getByText(`${perStory * 2} failed`).waitFor();
  await button(/^Waive play/).click();
  await panel.getByText(`${perStory} failed`).waitFor();
  check("A rule can be waived and the waiver undone", true);
  check(
    "A story that fails to render has no waiver",
    (await panel.getByRole("button", { name: /^Waive/ }).count()) === 0,
  );

  // Its picture shows the state after a failed play function.
  const sidebarStep = `${origin}/review/approval-sidebar`;
  await page.goto(`${sidebarStep}/variations?story=takes-focus`);
  await panel.getByText(/^The play function failed in th/).waitFor();
  await look("only-story-test", [1500, 375]);
  await page.goto(`${sidebarStep}/variations?story=plain`);
  await settled(perStory);
  check(
    "A preview says when only the story test passed",
    (await panel.getByText(/^The play function failed in th/).count()) === 0,
  );
  await page.goto(`${sidebarStep}/checks`);

  // A story that fails to render gets no approval, so an agent repairs it.
  await step("Variations").click();
  await at("/review/approval-sidebar/variations?story=plain");
  await settled(perStory);
  const marksBefore = marks();
  const cell = (name) => panel.getByRole("button", { name }).first();
  await cell(/^Broken · Desktop/).click();
  await at("/review/approval-sidebar/variations?story=broken");
  await strip.getByText("did not render").first().waitFor();
  await strip.getByText("is not approved").waitFor();
  await page.keyboard.press("a");
  await page.waitForTimeout(300);
  const isBrokenOff = await approveNext.isDisabled();
  await look("broken", [1500, 375]);
  check(
    "A story that fails to render cannot be approved",
    isBrokenOff && marks() === marksBefore,
  );
  await page.setViewportSize({ width: 375, height: 800 });
  await bar.getByRole("button", { name: "Plain" }).click();
  await settled(perStory);
  await canApprove();
  const opener = page.getByRole("button", { name: "Review panel" });
  await opener.click();
  const cover = page.getByRole("dialog", { name: "Review panel" });
  await cover.waitFor();
  await page.keyboard.press("a");
  await page.keyboard.press("f");
  let outside = 0;
  for (let i = 0; i < 40; i += 1) {
    await page.keyboard.press("Tab");
    outside += await page.evaluate(() =>
      document.activeElement === document.body ||
      document.activeElement.closest("[aria-modal]")
        ? 0
        : 1,
    );
  }
  const isStill = await cover.isVisible();
  await page.keyboard.press("Escape");
  await cover.waitFor({ state: "detached" });
  check(
    "In a narrow window, the panel keeps the keyboard until Escape",
    isStill &&
      outside === 0 &&
      marks() === marksBefore &&
      (await opener.evaluate((node) => node === document.activeElement)),
    `${outside} times outside`,
  );
  await opener.click();
  await look("drawer", [375]);
  const sidebarStories = `${folder}/sidebar.stories.tsx`;
  const thrown = `  render: () => {
    throw new Error("Broken on purpose.");
  },
`;
  files[sidebarStories] = files[sidebarStories].replace(thrown, "");
  writeFileSync(join(app, sidebarStories), files[sidebarStories]);
  await step("Checks").click();
  // The old result stays on the page until it knows about the edit.
  await panel.getByText(`${perStory} failed`).waitFor({ state: "detached" });
  await button(/^Run (checks|again)$/).click();
  await panel.getByText(`${all} passed`).waitFor({ timeout: STORY_TESTS_MS });

  // A larger group. The next one has the same size.
  await step("Variations").click();
  await at("/review/approval-sidebar/variations?story=plain");
  await bar
    .getByRole("button", { name: "Pale Text" })
    .click({ modifiers: ["Control"] });
  await settled(perStory * 2);
  await look("batch");
  await approveNext.click();
  await at("/review/approval-sidebar/variations?story=failing-play,broken");
  await strip.getByRole("button", { name: "Next Pending Variation" }).click();
  for (const stories of [
    "takes-focus,slow-play",
    "last",
    "failing-play,broken",
  ]) {
    await at(`/review/approval-sidebar/variations?story=${stories}`);
    await approveNext.click();
  }
  await at("/review/approval-sidebar/approve");
  check("A larger selection stays for the next group", true);

  // A story fails while the dialog is open, and its result is still on its way.
  await page.goto(`${origin}/review/approval-sidebar/approve?story=last`);
  await settled(1);
  await stateWith(() => posted.at(-1)?.type === "report-checks");
  await page.waitForTimeout(500);
  await button("Approve").click();
  const confirm = dialog.getByRole("button", { name: "Approve", exact: true });
  await confirm.and(page.locator(":enabled")).waitFor();
  const already = posted.length;
  await rerun("approval-sidebar--last", true);
  await confirm.click();
  await panel.getByRole("alert").getByText("is not ready").waitFor();
  const sentFirst = posted.slice(already).map(({ type }) => type);
  const failing = (await readState()).items["approval-sidebar"];
  check(
    "Approve waits for a failure that the page has, and does not start",
    sentFirst[0] === "report-checks" &&
      failing.status === "ready" &&
      failing.missing.length === 1 &&
      !existsSync(join(approvals, "approval-sidebar.json")),
    `${sentFirst.join()}, ${failing.missing.map(({ text }) => text).join()}`,
  );
  await rerun("approval-sidebar--last");
  await panel.getByText("Everything is reviewed.").waitFor();
  await refuseNext("report-checks", "The review file is locked.");
  await button("Approve").click();
  await confirm.and(page.locator(":enabled")).waitFor();
  await rerun("approval-sidebar--last");
  await confirm.click();
  await panel.getByRole("alert").getByText("file is locked").waitFor();
  check(
    "Approve does not start when a result cannot be saved",
    posted.at(-1).type === "report-checks",
  );

  // Axe sends nothing in a later run.
  await page.goto(`${origin}/review/approval-sidebar/checks?story=last`);
  await settled(1);
  await panel.getByText(`${all} passed`).waitFor();
  await page.waitForTimeout(1500);
  await storybookPage().evaluate(() =>
    window.__STORYBOOK_ADDONS_CHANNEL__.emit("storyFinished", {
      storyId: "approval-sidebar--last",
      status: "success",
      reporters: [],
    }),
  );
  await panel.getByText("Axe sent no result for 1 variation").waitFor();
  const silent = (await readState()).items["approval-sidebar"];
  await look("silent-axe", [1500, 375]);
  check(
    "A run without an axe report opens a check that passed",
    silent.missing.length === 1 &&
      (await panel.getByRole("button", { name: /^Waive/ }).count()) === 0,
    silent.missing.map(({ text }) => text).join(),
  );
  await button("Run again").click();
  await panel.getByText(`${all} passed`).waitFor({ timeout: 60_000 });

  // Another command changes files. Its lock is a folder with this process.
  const filesLock = join(stateFolder, "files-lock");
  mkdirSync(filesLock);
  writeFileSync(join(filesLock, `${process.pid}-abcdef`), "\nadd");
  await page.getByText('"design-kit add" is changing').waitFor();
  const postsBefore = posted.length;
  await rerun("approval-sidebar--last");
  await panel.getByRole("alert").getByText("Try again when it ends").waitFor();
  // The refused result is a pass. The story fails from now on.
  await storybookPage().evaluate(() =>
    localStorage.setItem("approval-check", "on"),
  );
  await page.waitForTimeout(6000);
  const heldPosts = posted.length - postsBefore;
  rmSync(filesLock, { recursive: true });
  await panel.getByText("1 failed").waitFor();
  const laterPosts = posted.slice(postsBefore + heldPosts);
  check(
    "A check that another command holds up runs again when that ends",
    heldPosts === 1 &&
      laterPosts.length === 1 &&
      laterPosts[0].results.length === 1 &&
      laterPosts[0].results[0].issues.length > 0 &&
      (await panel.getByRole("alert").count()) === 0,
    `${heldPosts} and ${laterPosts.length} requests`,
  );
  await rerun("approval-sidebar--last");
  await panel.getByText(`${all} passed`).waitFor();
  await step("Approve").click();
  await button("Approve").click();
  await confirm.click();
  await openNextOf("Sidebar");

  // An approved item refuses changes to its review until it is withdrawn.
  await page.goto(
    `${origin}/review/approval-sidebar/variations?story=pale-text`,
  );
  await settled(perStory);
  await panel.getByText("Sidebar is proposed", { exact: false }).waitFor();
  const posts = posted.length;
  await page.keyboard.press("u");
  await page.keyboard.press("a");
  await panel.locator(".cellButton[aria-current=true]").first().click();
  const isStripOff = await approveNext.isDisabled();
  const offers = await page
    .getByRole("button", { name: /^(Undo|Waive)/ })
    .count();
  await look("covered");
  check(
    "An approved item offers nothing that the server refuses",
    offers === 0 &&
      isStripOff &&
      (await one.isDisabled()) &&
      // The previews still say what they found.
      posted.slice(posts).every(({ type }) => type === "report-checks"),
    `${offers} buttons`,
  );

  // A check that fails later opens the item again, and a waiver ends that.
  const approvalOf = (id) =>
    readFileSync(join(approvals, `${id}.json`), "utf8");
  const sidebarFile = approvalOf("approval-sidebar");
  await storybookPage().evaluate(() =>
    localStorage.setItem("approval-check", "on"),
  );
  await page.goto(`${origin}/review/approval-sidebar/approve?story=last`);
  await panel.getByText("does not count while a check fails").waitFor();
  await panel
    .getByText("Last fails the check color-contrast")
    .first()
    .waitFor();
  await look("late-failure", [1500, 375]);
  const suspended = (await readState()).items["approval-sidebar"].status;
  const outcomes = [];
  async function slowly(route) {
    const request = route.request();
    const action = request.method() === "POST" ? request.postDataJSON() : null;
    if (action?.type === "report-checks") {
      outcomes.push(action.results[0].issues.length);
      if (outcomes.length === 1) await sleep(2500);
    }
    return route.fallback();
  }
  await page.route(`${origin}/_design-kit/review`, slowly);
  async function runAgain(fails) {
    await rerun("approval-sidebar--last", fails);
    await page.waitForTimeout(300);
  }
  await runAgain(false);
  await runAgain(true);
  await stateWith(() => outcomes.at(-1) === 1);
  await page.waitForTimeout(500);
  const repeated = (await readState()).items["approval-sidebar"].status;
  await page.unroute(`${origin}/_design-kit/review`, slowly);
  check(
    "A failure that repeats while a pass is on its way counts",
    outcomes[0] === 0 && outcomes.at(-1) === 1 && repeated === "ready",
    `${outcomes.join()}, ${repeated}`,
  );
  const hearPass = await deafen();
  await passAll("approval-sidebar");
  const between = (await readState()).items["approval-sidebar"].status;
  await runAgain(true);
  await page.waitForTimeout(500);
  const failedAgain = (await readState()).items["approval-sidebar"].status;
  await hearPass();
  check(
    "A failure counts again after a pass of another studio",
    between === "approved" && failedAgain === "ready",
    `${between}, then ${failedAgain}`,
  );
  await panel.getByRole("link", { name: "Open checks" }).click();
  await button("Waive color-contrast in Last").click();
  await panel.getByRole("link", { name: "Open in Library" }).waitFor();
  const renewed = (await readState()).items["approval-sidebar"];
  check(
    "A check that fails later opens the item, and a waiver approves it again",
    suspended === "ready" &&
      renewed.status === "approved" &&
      renewed.approval.outdated.length === 0 &&
      approvalOf("approval-sidebar") === sidebarFile,
    `${suspended}, then ${renewed.status}`,
  );
  await storybookPage().evaluate(() =>
    localStorage.removeItem("approval-check"),
  );

  // The Library.
  const [tab] = await Promise.all([
    context.waitForEvent("page"),
    page
      .getByRole("link", { name: "Library", exact: true })
      .click({ modifiers: ["Control"] }),
  ]);
  await tab.waitForURL(/\/library\/approval-sidebar/);
  await tab.close();
  check("Control and click on a view opens a tab", true);
  await page.goto(`${origin}/library/approval-panel`);
  await settled(1);
  const details = page.getByRole("complementary", { name: "Details" });
  await details.getByText("by Grace Hopper").waitFor();
  await details.getByRole("link", { name: /^Sidebar/ }).waitFor();
  await look("library", [1500, 900, 375]);
  await page.getByRole("button", { name: "Inspect", exact: true }).click();
  await page
    .frameLocator(".frame iframe:not(.old)")
    .first()
    .getByRole("heading", { name: "Panel" })
    .first()
    .click();
  const box = page.locator(".commentBox");
  await box.waitFor();
  const blocking = await box.innerText();
  await box.getByRole("button", { name: /Suggestion/ }).click();
  const suggestion = await box.innerText();
  await box.getByRole("button", { name: "Cancel" }).click();
  check(
    "The popover says which approved items a blocking comment opens again",
    /This reopens Panel and \d+ items? that uses? it\./.test(blocking) &&
      !suggestion.includes("reopens"),
    blocking.replaceAll("\n", " "),
  );
  await page.getByRole("button", { name: "Inspect", exact: true }).click();
  await page
    .frameLocator(".frame iframe:not(.old)")
    .first()
    .getByRole("heading", { name: "Panel" })
    .first()
    .click();
  await box.getByRole("textbox", { name: "Comment" }).fill("Too close");
  await page.keyboard.press("Enter");
  await box.waitFor({ state: "detached" });
  const held = (await readState()).items;
  await page.goto(`${origin}/review/approval-panel/variations`);
  await panel.getByText("waits for a comment").waitFor();
  await look("held-variations");
  await page.goto(`${origin}/review/approval-panel/approve`);
  await panel.getByText("does not count yet").waitFor();
  await look("held-approve");
  await panel.getByRole("button", { name: "Resolve" }).click();
  await panel.getByText("by Grace Hopper").waitFor();
  const freed = (await readState()).items;
  check(
    "A blocking comment suspends an approval until it is resolved",
    held["approval-panel"].status === "feedback" &&
      held["approval-sidebar"].status !== "approved" &&
      freed["approval-panel"].status === "approved" &&
      freed["approval-sidebar"].status === "approved",
    `${held["approval-panel"].status}, ${held["approval-sidebar"].status}`,
  );
  await page.goto(`${origin}/library/approval-panel`);
  await settled(1);
  await bar.getByRole("button", { name: "Orbit" }).click();
  await bar
    .getByRole("button", { name: "Fieldwork" })
    .click({ modifiers: ["Control"] });
  await settled(2);
  check(
    "The Library compares the designs of an item",
    (await path()) === "/library/approval-panel?design=field,orbit",
    await path(),
  );
  await look("designs");

  // Storybook reloads a page whose story changes during a render.
  await page.goto(`${origin}/library/approval-sidebar?story=slow-play`);
  await settled(1);
  const loads = [];
  page.on("frameattached", (frame) => loads.push(frame));
  for (const name of ["Last", "Slow Play", "Plain"])
    await bar.getByRole("button", { name }).click();
  await page.waitForTimeout(1500);
  await settled(1);
  const source = await page
    .locator(".frame iframe")
    .contentFrame()
    .locator("html")
    .evaluate(() => location.search);
  check(
    "A story that changes during a play function opens once",
    loads.length <= 4,
    `${loads.length} pages, ${source}`,
  );

  // An edited story can show something else, so it opens an approved item.
  const { run: runOfStory } = await readRun();
  writeFileSync(
    join(app, sidebarStories),
    files[sidebarStories].replace("Hard to read", "Still hard to read"),
  );
  await page.goto(`${origin}/review/approval-sidebar/approve`);
  await panel.getByText(`${sidebarStories} changed`).first().waitFor();
  await panel.getByText(`Approve ${all} more variations`).first().waitFor();
  check("An edit to a story opens an approved item again", true);
  await page.goto(`${origin}/review/approval-sidebar/variations?story=plain`);
  await panel
    .getByText(
      `The last approval does not count now: ${sidebarStories} changed`,
    )
    .waitFor();
  await look("reopened", [1500, 375]);
  await panel.getByRole("link", { name: "Show details" }).click();
  await at("/review/approval-sidebar/approve");
  check("The other steps say what opened an approved item again", true);
  await laterThan(runOfStory);

  // New source drops results. A preview on screen checks it again, but not with
  // edited props.
  await page.goto(`${origin}/library/${moved}`);
  await settled(1);
  const chipFile = `${ui}/approval-chip.tsx`;
  const chipText = readFileSync(join(app, chipFile), "utf8");
  const edit = (text) =>
    writeFileSync(
      join(app, chipFile),
      chipText.replace("{label}", `{label} ${text}`),
    );
  const checked = async () =>
    (await readState()).items[moved].variations.filter(({ issues }) => issues)
      .length;
  await restartAfter(() => edit("One"));
  await details.getByText("Changed since approval").waitFor();
  await settled(1);
  await page.waitForTimeout(3000);
  const again = await checked();
  await details.getByLabel("label").fill("Edited");
  await restartAfter(() => edit("Two"));
  await settled(1);
  await page.waitForTimeout(3000);
  const edited = await checked();
  check(
    "New source is checked again, and edited props are not",
    again === 1 && edited === 0,
    `${again} and ${edited} results`,
  );
  await page.goto(`${origin}/review/${moved}/approve`);
  await panel.getByText(`${chipFile} changed`).first().waitFor();
  check("An outdated approval says what changed", true);
  await look("outdated");

  // A check that fails later is handled in the Checks step of the same item.
  await send({
    type: "report-checks",
    item: moved,
    results: (await readState()).items[moved].variations.map(({ key }) => ({
      variation: key,
      issues: [{ rule: "late-rule", text: "This failed later." }],
    })),
  });
  await step("Checks").click();
  await button("Waive late-rule in Plain").click();
  await button("Undo the waiver of late-rule in Plain").waitFor();
  check("A rule of an outdated approval can be waived", true);
  await page.goto(`${origin}/review/${moved}/approve`);

  // Withdraw.
  await button("Withdraw approval").click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  check(
    "The focus returns after a dialog",
    await button("Withdraw approval").evaluate(
      (node) => node === document.activeElement,
    ),
  );
  await button("Withdraw approval").click();
  await dialog.getByRole("listitem").first().waitFor();
  const willChange = await dialog.getByRole("listitem").allInnerTexts();
  await look("withdraw");
  const { file: chipStory } = (await readState()).project.items.find(
    ({ id }) => id === moved,
  );
  const wasAgreed = readFileSync(join(app, chipStory), "utf8");
  const { run: runOfWithdrawal } = await readRun();
  await dialog.getByRole("button", { name: "Withdraw approval" }).click();
  await dialog.waitFor({ state: "hidden" });
  await button("Withdraw approval").waitFor({ state: "detached" });
  check(
    "An approval can be withdrawn",
    !existsSync(join(approvals, approvalFile)),
  );
  const isProposed = readFileSync(join(app, chipStory), "utf8");
  check(
    "Withdraw also takes back the tag, and lists the files first",
    wasAgreed.includes('"agreed"') &&
      isProposed === wasAgreed.replace('"agreed"', '"proposed"') &&
      readFileSync(join(app, "design-kit.json"), "utf8").includes(
        chipStory.replace(".stories", ""),
      ) &&
      [chipStory, "design-kit.json", approvalFile].every((path) =>
        willChange.some((text) => text.includes(path)),
      ),
    willChange.join(" ").replace(/\s+/g, " "),
  );

  // The withdrawal changed the story file.
  await laterThan(runOfWithdrawal);
  await page.goto(`${origin}/review/${tagNow}/approve`);
  await button("Withdraw approval").click();
  await dialog.getByRole("listitem").first().waitFor();
  const hearApproval = await deafen();
  const { run: runOfTag } = await readRun();
  await send({
    type: "withdraw",
    item: tagNow,
    approvedAt: (await readState()).items[tagNow].approval.at,
  });
  await dialog.getByRole("button", { name: "Withdraw approval" }).click();
  await panel.getByRole("alert").getByText("has no approval").waitFor();
  await dialog.waitFor({ state: "hidden" });
  await hearApproval();
  check("An old withdrawal is refused, and the panel says why", true);
  await laterThan(runOfTag);

  // The reviewer clicks before the page knows that the code changed.
  // A preview hears of the edit within milliseconds and turns the checkbox off,
  // so no click would come first. This listener is older than the studio's, and
  // keeps the messages until the click is refused.
  await page.addInitScript(() => {
    let kept = null;
    window.addEventListener("message", (event) => {
      if (!kept) return;
      event.stopImmediatePropagation();
      kept.push(event);
    });
    window.keepMessages = () => (kept = []);
    window.sendMessages = () => {
      const events = kept;
      kept = null;
      for (const { data, origin, source } of events)
        window.dispatchEvent(
          new window.MessageEvent("message", { data, origin, source }),
        );
    };
  });
  await page.goto(`${origin}/review/${moved}/variations?story=plain`);
  await settled(perStory);
  const passed = panel
    .getByRole("group", { name: "On screen" })
    .getByText("Checks passed");
  const allPassed = () => passed.nth(perStory - 1).waitFor({ timeout: 30_000 });
  await allPassed();
  // The withdrawal changed files, so Storybook may still have to start again.
  // The server takes this result only after that.
  const [firstKey] = await keysOf(moved);
  await send({
    type: "report-checks",
    item: moved,
    results: [{ variation: firstKey, issues: [] }],
  });
  await page.waitForTimeout(3000);
  await settled(perStory);
  const hear = await deafen();
  const pages = [];
  const count = (frame) => pages.push(frame);
  page.on("frameattached", count);
  await page.evaluate(() => void window.keepMessages());
  let refused;
  await restartAfter(async () => {
    edit("Three");
    await one.click();
    await strip.getByText("changed after Storybook started").waitFor();
    await page.evaluate(() => window.sendMessages());
    refused = (await readState()).items[moved];
  });
  await settled(perStory);
  page.off("frameattached", count);
  await hear();
  await allPassed();
  check(
    "A click on an old version is refused, and its previews load again",
    refused.variations.every(({ isApproved }) => !isApproved) &&
      // Each for the new code and after the restart, and some once more when Vite
      // announces the edit late.
      pages.length >= perStory &&
      pages.length <= perStory * 3 &&
      posted.at(-1).type === "report-checks" &&
      (await page.getByRole("alert").count()) === 1,
    `${pages.length} pages`,
  );
  await look("refused", [1500, 375]);
  await one.click();
  await strip.getByText(`${total - 1} of ${total} pending`).waitFor();
  check("The next click approves the new version", true);

  // Vite's hot updates come late, and the reviewer presses A all the time.
  /**
   * The texts on the canvas. A page on its way out has a name instead: the picture
   * that stays until the new page has rendered, or a page that the browser removes
   * during the read. Pages that nobody sees run the refused checks again.
   */
  const leaving = ["(an old page)", "(a removed page)"];
  const currentTexts = async () => {
    const texts = await Promise.all(
      page
        .frames()
        .filter((frame) => frame.url().includes("/iframe.html"))
        .map(async (frame) => {
          const read = async () => {
            const element = await frame.frameElement();
            const place = await element.evaluate((node) =>
              node.closest(".checkFrames") ? "hidden" : node.inert && "old",
            );
            if (place === "hidden") return undefined;
            return place
              ? leaving[0]
              : frame.locator("#storybook-root").innerText();
          };
          return read().catch((error) => {
            if (frame.isDetached()) return leaving[1];
            throw error;
          });
        }),
    );
    return texts.filter((text) => text !== undefined);
  };
  /** Reads again only while a page takes the place of another one. */
  const settledTexts = async () => {
    for (let tries = 1; ; tries += 1) {
      await settled(perStory);
      const texts = await currentTexts();
      const isDone = !texts.some((text) => leaving.includes(text));
      if (isDone || tries === 10) return texts;
      await page.waitForTimeout(300);
    }
  };
  let isHeld = false;
  const heldUpdates = [];
  await page.routeWebSocket(/.*/, (socket) => {
    const vite = socket.connectToServer();
    vite.onMessage((message) => {
      if (isHeld) heldUpdates.push(() => socket.send(message));
      else socket.send(message);
    });
  });
  await page.goto(`${origin}/review/${moved}/variations?story=plain`);
  await settled(perStory);
  await allPassed();
  await send({
    type: "mark-variations",
    item: moved,
    variations: await keysOf(moved),
    isApproved: false,
  });
  await canApprove();
  isHeld = true;
  const { run: runOfEdit } = await readRun();
  const { source: oldSource } = (await readState()).items[moved];
  writeFileSync(
    join(app, chipFile),
    chipText.replace("{label}", "{label} in blue"),
  );
  let withOld = 0;
  // The page remembers its previews at each A that the studio accepts. It turns
  // the button off then, and sends the approval after its earlier requests.
  await page.evaluate(() => {
    window.addEventListener(
      "keydown",
      ({ key }) => {
        const button = [...document.querySelectorAll("button")].find((node) =>
          node.textContent.includes("Approve & Next"),
        );
        if (key !== "a" || !button || button.disabled) return;
        const frames = [...document.querySelectorAll(".preview iframe")];
        const waiting = document.querySelectorAll(
          ".preview iframe.old, .frame .preview[data-loading]",
        ).length;
        window.setTimeout(() => {
          if (button.disabled || !button.isConnected)
            window.acceptedPress = { frames, waiting };
        });
      },
      { capture: true },
    );
  });
  // Vite's updates are held, so a preview that is still the same has the same
  // text when the request comes.
  const areSame = () =>
    page.evaluate(() => {
      const { frames = [], waiting } = window.acceptedPress ?? {};
      return (
        waiting === 0 && frames.length > 0 && frames.every((f) => f.isConnected)
      );
    });
  const shownAt = [];
  const isReview = (url) => url.pathname === "/_design-kit/review";
  await page.route(isReview, async (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      const { type, source } = request.postDataJSON();
      if (type === "mark-variations") {
        const waiting = await page
          .locator(".preview iframe.old, .frame .preview[data-loading]")
          .count();
        const found = waiting > 0 ? [] : await currentTexts();
        // The browser can still take away pages that the studio has replaced.
        // They are not on the canvas, which has all its previews without them.
        const gone = found.filter((text) => leaving.includes(text));
        const onCanvas = found.filter((text) => !leaving.includes(text));
        const texts = onCanvas.length === perStory ? onCanvas : found;
        const run = Number(request.headers()["x-design-kit-run"]);
        const isSame = await areSame();
        shownAt.push({ source, run, waiting, texts, gone, isSame });
      }
    }
    await route.continue();
  });
  while (!(await path()).includes("story=strong")) {
    await page.keyboard.press("a");
    withOld += await page.locator(".preview iframe.old").count();
    await page.waitForTimeout(20);
  }
  // The group is approved, so the next one opens. Its pages have the new code.
  await at(`/review/${moved}/variations?story=strong`);
  const strongTexts = await settledTexts();
  await page.unroute(isReview);
  const lastMark = shownAt.at(-1);
  // The checks end after the render, and their results travel together later.
  await allPassed();
  const current = await stateWith(
    ({ items }) =>
      items[moved].variations.filter(({ isApproved }) => isApproved).length ===
      perStory,
  );
  await page.goBack();
  const plainTexts = await settledTexts();
  isHeld = false;
  heldUpdates.forEach((release) => release());
  // Each late update could ask for one more Storybook, also after the mark. A
  // restart comes after a second without an edit, so this waits longer.
  await page.waitForTimeout(3000);
  await settled(perStory);
  const { run: runAtEnd } = await readRun();
  check(
    "The late updates cause no second restart",
    runAtEnd - runOfEdit <= 1,
    `${runAtEnd - runOfEdit} restarts, leaving at each mark: ${shownAt.map(({ gone }) => gone.join(" ") || "none").join(", ")}`,
  );
  // The first ones came before the studio knew the edit, or before Storybook
  // started again. The server refused them.
  const tooSoon = shownAt.slice(0, -1);
  const isNew = (text) => text?.includes("in blue");
  if (![...strongTexts, ...plainTexts].every(isNew))
    console.log("      texts:", JSON.stringify({ strongTexts, plainTexts }));
  const { source: newSource, variations } = current.items[moved];
  const conditions = {
    "the next group is new": strongTexts.every(isNew),
    "the approved group is new": plainTexts.every(isNew),
    "the approval came while the new picture showed":
      lastMark.source === newSource &&
      lastMark.isSame &&
      lastMark.waiting === 0 &&
      lastMark.texts.length === perStory &&
      lastMark.texts.every(isNew),
    "hot updates were late": heldUpdates.length > 0,
    "only old code or an old Storybook was refused": tooSoon.every(
      ({ source, run }) => source === oldSource || run < lastMark.run,
    ),
    // One edit needs one restart. A second one can come when Storybook writes a
    // file while it starts.
    "one edit started Storybook at most twice":
      lastMark.run > runOfEdit && lastMark.run - runOfEdit <= 2,
    "the new code has results": variations.every(
      ({ story, issues }) => story !== "strong" || issues,
    ),
  };
  const broken = Object.keys(conditions).filter((name) => !conditions[name]);
  check(
    "While hot updates are late, only a page with the new code counts",
    broken.length === 0,
    broken.length > 0
      ? `Not true: ${broken.join(", ")}. New code: ${newSource}. ${JSON.stringify(shownAt)}`
      : `${tooSoon.length} refused, ${heldUpdates.length} messages held, ${lastMark.run - runOfEdit} restarts`,
  );
  check(
    "The old picture stays until the new page has rendered",
    withOld > 0,
    `seen ${withOld} times`,
  );

  // An edit of another component leaves these pages alone.
  await page.goto(`${origin}/review/${moved}/variations?story=strong`);
  await settled(perStory);
  await allPassed();
  const opened = [];
  const note = (frame) => opened.push(frame);
  page.on("frameattached", note);
  const noteFile = join(app, `${draft}/approval-note.tsx`);
  writeFileSync(
    noteFile,
    readFileSync(noteFile, "utf8").replace(">Note<", ">Another note<"),
  );
  await page.waitForTimeout(4000);
  check(
    "An edit of another component opens no page again",
    opened.length === 0,
    `${opened.length} pages`,
  );

  // An edit just after a mark takes it back. After the restart, the new preview
  // opens.
  const isMarked = ({ items }) =>
    items[moved].variations.some(
      ({ story, isApproved }) => story === "strong" && isApproved,
    );
  await one.click();
  await stateWith(isMarked);
  await restartAfter(() => edit("Three"));
  await canApprove();
  await allPassed();
  page.off("frameattached", note);
  check(
    "An edit just after a mark takes it back, and the previews open again",
    !isMarked(await readState()) && opened.length >= perStory,
    `${opened.length} pages`,
  );
  edit("Four");
  await stateWith(
    ({ items }) => items[moved].code !== current.items[moved].code,
  );
  const { error: refusal = "" } = await sendOnce({
    type: "mark-variations",
    item: moved,
    variations: await keysOf(moved),
    isApproved: true,
  });
  check(
    "Before the restart, no mark counts for the item that changed",
    refusal.includes("changed after Storybook started") &&
      !isMarked(await readState()),
    refusal,
  );
  await canApprove();
  await allPassed();

  // An editor can save a file without a change just after a mark.
  await one.click();
  await stateWith(isMarked);
  await restartAfter(() => edit("Four"));
  await settled(perStory);
  await page.waitForTimeout(1000);
  check(
    "A save without a change just after a mark keeps the mark",
    isMarked(await readState()),
  );

  // The first results come from the Storybook before, and the server refuses
  // them. The studio runs those checks again without another click.
  await page.goto(`${origin}/review/${moved}/checks`);
  await settled(1);
  const uncheckedNow = ({ items }) =>
    items[moved].variations.filter(({ issues }) => issues === null);
  const { code: codeBefore } = (await readState()).items[moved];
  const { run: runOfChecks } = await readRun();
  const refusedBefore = refusals.length;
  edit("Five");
  await stateWith(({ items }) => items[moved].code !== codeBefore);
  await button("Run checks").click();
  await panel.getByRole("progressbar").waitFor();
  const { run: runOfClick, isStarting: isTooLate } = await readRun();
  await laterThan(runOfChecks);
  await panel
    .getByRole("progressbar")
    .waitFor({ state: "detached", timeout: 90_000 });
  const afterChecks = await stateWith(
    (state) => uncheckedNow(state).length === 0,
    30_000,
  ).catch(readState);
  check(
    'After "Run checks" right before a restart, every variation is checked',
    runOfClick === runOfChecks &&
      !isTooLate &&
      uncheckedNow(afterChecks).length === 0,
    `${uncheckedNow(afterChecks).length} of ${total} unchecked, ${refusals.length - refusedBefore} answers refused before that`,
  );
  await page.goto(`${origin}/review/${moved}/variations?story=plain`);
  await settled(perStory);
  await allPassed();

  // The story file and the sizes decide what a variation shows.
  const storyFile = join(app, `${ui}/approval-chip.stories.tsx`);
  await restartAfter(() =>
    writeFileSync(
      storyFile,
      readFileSync(storyFile, "utf8").replace("Strong chip", "Bold chip"),
    ),
  );
  await strip.getByText(`${total} of ${total} pending`).waitFor();
  await allPassed();
  check("An edit to the story file opens every variation again", true);
  await markAll(moved);
  await strip.getByText("None pending").waitFor();
  writeFileSync(
    join(app, "design-kit.json"),
    JSON.stringify({
      ...config,
      review: { breakpoints: { tablet: { width: 820, height: 1000 } } },
    }),
  );
  await strip.getByText(`${total / 3} of ${total} pending`).waitFor();
  await panel.getByText("820", { exact: true }).waitFor();
  await page.waitForFunction(() =>
    [...document.querySelectorAll(".frame iframe")].some(
      ({ style }) => style.width === "820px",
    ),
  );
  await allPassed();
  check("Another tablet size opens only the tablet variations", true);

  // The page knows the next size before the previews show it.
  await holdStories(true);
  const seen = marks();
  writeFileSync(
    join(app, "design-kit.json"),
    JSON.stringify({
      ...config,
      review: { breakpoints: { tablet: { width: 840, height: 1000 } } },
    }),
  );
  await page.waitForFunction(() =>
    [...document.querySelectorAll(".frame iframe")].some(
      ({ style }) => style.width === "840px",
    ),
  );
  await page.keyboard.press("a");
  await strip.getByText(/^Loading \d+ previews?/).waitFor();
  await page.waitForTimeout(300);
  const isEarly = marks() !== seen || (await approveNext.isEnabled());
  await look("loading", [1500, 375]);
  await holdStories(false);
  await canApprove();
  await page.keyboard.press("a");
  const themes = config.colorSchemes.length;
  await strip.getByText(`${total / 3 - themes} of ${total} pending`).waitFor();
  const shownSource = posted.findLast(
    ({ type }) => type === "mark-variations",
  ).source;
  check(
    "Approve waits until the previews show the new size",
    !isEarly &&
      marks() === seen + 1 &&
      shownSource === (await readState()).items[moved].source,
  );

  // A click on a cell shows the variation first.
  await page.goto(
    `${origin}/review/${moved}/variations?story=strong&screen=phone`,
  );
  await settled(themes);
  await holdStories(true);
  const marked = marks();
  const strong = panel.getByRole("button", { name: /^Strong · Tablet/ });
  await strong.first().click();
  await page.waitForTimeout(1500);
  const waits = await strong.first().getAttribute("aria-label");
  const isTooEarly = marks() !== marked;
  await holdStories(false);
  await strong.first().and(page.locator(".approved")).waitFor();
  check(
    "A clicked variation is approved after its preview has rendered",
    !isTooEarly && waits.includes("Waits for its preview"),
    waits,
  );

  // A docs page has one story, and a result for each device and theme.
  const docs = known.find(({ kind }) => kind === "docs");
  const checkedDocs = ({ items }) =>
    items[docs.id].variations.filter(({ issues }) => issues).length;
  const editDocs = (text) =>
    writeFileSync(
      join(app, docs.file),
      `${readFileSync(join(app, docs.file), "utf8")}\n${text}\n`,
    );
  await page.goto(`${origin}/review/${docs.id}/variations`);
  await settled(perStory);
  await allPassed();
  const oldDocs = (await readState()).items[docs.id].source;
  editDocs("One more line.");
  await stateWith(
    (state) =>
      state.items[docs.id].source !== oldDocs &&
      checkedDocs(state) === perStory,
    45_000,
  );
  check("Every variation of a docs page is checked again after an edit", true);

  // Results wait while an approval runs, and come after it.
  await page.goto(`${origin}/library/approval-panel`);
  await settled(1);
  editDocs("Another line.");
  await stateWith((state) => checkedDocs(state) === 0);
  await markAll("approval-note");
  await passAll("approval-note");
  const last = send({ type: "approve", item: "approval-note" });
  await stateWith(({ approving }) => approving !== null);
  await page.goto(`${origin}/review/${docs.id}/variations`);
  await settled(perStory);
  await page.waitForTimeout(500);
  const during = await readState();
  await last;
  await stateWith((state) => checkedDocs(state) === perStory, 45_000);
  const early = {
    "the approval still ran": during.approving !== null,
    "no result came during it": checkedDocs(during) === 0,
    "no error shows": (await page.getByRole("alert").count()) === 0,
  };
  const untrue = Object.keys(early).filter((name) => !early[name]);
  check(
    "Results from the time of an approval come after it",
    untrue.length === 0,
    untrue.length > 0 ? `Not true: ${untrue.join(", ")}` : "",
  );

  // The command palette.
  await page.keyboard.press("Control+k");
  const field = page.getByRole("combobox");
  await field.waitFor();
  await look("palette", [1500, 375]);
  await field.fill("@");
  await page.getByRole("button", { name: "Remove filter Items" }).waitFor();
  await field.fill("sidebar");
  await page.keyboard.press("Enter");
  await at("/review/approval-sidebar/");
  await field.waitFor({ state: "detached" });
  await page.keyboard.press("Control+k");
  await field.fill("!");
  await page.getByRole("button", { name: "Remove filter" }).waitFor();
  await field.fill("depend");
  await page.keyboard.press("Alt+1");
  await at("/review/approval-sidebar/dependencies");
  await field.waitFor({ state: "detached" });
  await page.keyboard.press("Control+k");
  await field.fill("show phone");
  await page.keyboard.press("Control+Enter");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => location.search.includes("desktop,phone"));
  check("The palette opens items and steps, and adds to the canvas", true);
  await button(/^Show \d+ more/).click();
  await page.getByRole("toolbar", { name: "Hierarchy zoom" }).waitFor();
  await look("hierarchy");

  // Where an approval stands.
  const shownBefore = page.url();
  await page.goto(`${origin}/library/approval-note`);
  const about = page.getByRole("complementary", { name: "Details" });
  await about.getByText("Proposed", { exact: true }).waitFor();
  await list.getByText(/^\d+ of \d+ approved, \d+ proposed$/).waitFor();
  await look("proposed", [1500, 375]);
  if (git(["for-each-ref", "refs/remotes/origin"]) === "") {
    putOnDefaultBranch();
    await about.getByText("Approved", { exact: true }).waitFor();
    await look("approved", [1500, 375]);
    check(
      "An item is proposed until the default branch has its approval",
      (await about.getByText("when this approval is on").count()) === 0 &&
        (await readState()).items["approval-note"].approval.standing ===
          "approved",
    );
    git(["update-ref", "-d", DEFAULT_BRANCH]);
    await about.getByText("Proposed", { exact: true }).waitFor();
  } else console.log("      The app has a remote, so Approved is not checked.");
  const noteApproval = join(approvals, "approval-note.json");
  const noteText = readFileSync(noteApproval, "utf8");
  writeFileSync(
    noteApproval,
    JSON.stringify({
      ...JSON.parse(noteText),
      ...{ reviewed: false, decisions: [], variations: [], waived: [] },
    }),
  );
  await about.getByText(/^Promoted without a review on .+ by Grace/).waitFor();
  const unreviewed = (await readState()).items["approval-note"];
  await look("promoted", [1500, 375]);
  check(
    "A promotion without a review does not count as an approval",
    unreviewed.status !== "approved" &&
      unreviewed.approval === null &&
      unreviewed.promoted.by === "Grace Hopper",
    unreviewed.status,
  );
  writeFileSync(noteApproval, noteText);
  await about.getByText("Proposed", { exact: true }).waitFor();
  await page.goto(shownBefore);
  await settled(2);

  // Problems.
  const wrong = { id: "approval-old", name: "Old", versions: {} };
  writeFileSync(
    designFile,
    JSON.stringify({ ...plan, items: [...plan.items, wrong] }),
  );
  const problem = page.getByText('the item "approval-old" has no stories');
  await problem.waitFor();
  await look("problem", [1500, 375]);
  await page.getByRole("button", { name: "Close problems" }).click();
  await page.waitForTimeout(2500);
  check(
    "A problem shows until the user closes it",
    !(await problem.isVisible()),
  );

  // A long list here means that an item was stale and should not have been.
  console.log(
    `      ${tooEarly.length} tries before a restart: ${[...new Set(tooEarly)].join(", ")}`,
  );
  const words = await page.locator("body").innerText();
  check("The interface says only Approve", !/promot/i.test(words));
  check(
    "Axe finds nothing in the studio, and every width fits",
    found.length === 0,
    [...new Set(found)].join("\n      "),
  );
  errors.push(...previewErrors());
  check("No errors in the studio", errors.length === 0, errors.join(" | "));
} catch (error) {
  check("The check ran to the end", false, error.stack);
  if (shots) await page?.screenshot({ path: join(shots, "failure.png") });
  errors.push(...previewErrors());
  if (errors.length > 0) console.log(`Errors so far:\n${errors.join("\n")}`);
  const last = refusals.at(-1);
  if (last) console.log(`The last thing that the studio refused:\n${last}`);
  console.log(output);
} finally {
  await browser?.close();
  await agent?.stop();
  studio?.kill("SIGINT");
  await exited;
  restore();
}
process.exit(results.length > 0 && results.every(Boolean) ? 0 : 1);
