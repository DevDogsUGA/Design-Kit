/* global document, getComputedStyle, navigator, sessionStorage, window */
// Reviews a pull request on the static page, with previews of a real app:
//
//   node scripts/review-page-check.mjs <app directory> [--screenshots <folder>]
//     [--port <number>]
//
// The app needs a design-kit.json, an installed Storybook and Chromium, and this
// build of the kit. It has to be the root of its repository, with "main" or
// "master" checked out. The script commits components with stories there and on a
// new branch, and removes both at the end, so use a copy. Everything else goes to
// a temporary folder.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { runnerImport } from "vite";

const kit = dirname(dirname(fileURLToPath(import.meta.url)));
const app = resolve(process.argv[2]);
const option = (name) => {
  const at = process.argv.indexOf(name);
  return at === -1 ? null : process.argv[at + 1];
};
const target = option("--screenshots");
const shots = target && resolve(target);
if (shots) mkdirSync(shots, { recursive: true });

const { readRecord } = (await runnerImport(join(kit, "src/gate/record.ts")))
  .module;
const { encodePng } = (await runnerImport(join(kit, "src/bundle/png.ts")))
  .module;
const config = JSON.parse(readFileSync(join(app, "design-kit.json"), "utf8"));
const folder = posix.join(config.paths.components, "page-check");
if (existsSync(join(app, folder)))
  throw new Error(`${join(app, folder)} exists. Remove it first.`);
const work = mkdtempSync(join(tmpdir(), "design-kit-page-check-"));

/** The commit with the change, after `commitChange`. */
let HEAD = null;
const NEWER = "b".repeat(40);
const BASE = "c".repeat(40);
const hash = (digit) => digit.repeat(64);
const HOSTILE = "<img src=x onerror=window.pwned=1>";
const file = (name) => `${folder}/${name}`;
/** What the check says about an approval of a lower pull request. */
const BELOW = "grace approved it in pull request 11.";
const ASKED = "grace asks for a change to it in pull request 11.";
/** In the public folder of the app, which Storybook copies to its root. */
const PUBLIC_FILE = "page-check.svg";
const publicFolder = join(app, "public");
const hadPublic = existsSync(publicFolder);

/** Each attack that works adds its name to the text of the story. */
const files = {
  "tile.tsx": `import { useState } from "react";
export function Tile({ title }: { title: string }) {
  const [sent, setSent] = useState(false);
  // Many apps read their theme like this. The browser refuses it in the frame.
  const size = window.localStorage.getItem("size") ?? "none";
  return (
    <form
      data-size={size}
      style={{ width: 300, padding: 16 }}
      onSubmit={(event) => {
        event.preventDefault();
        setSent(true);
      }}
    >
      <h2>{title}</h2>
      <button type="submit">{sent ? "Sent" : "Send"}</button>
    </form>
  );
}
`,
  "tile.stories.tsx": `import { Tile } from "./tile";
export default { title: "Check/Tile", component: Tile };
export const Plain = { args: { title: "Hello" } };
export const Long = { args: { title: "A longer title" } };
`,
  "panel.tsx": `import { useEffect, useState } from "react";
import { Tile } from "./tile";
export const Panel = () => <section><Tile title="In a panel" /></section>;
export function Pictures() {
  const [loaded, setLoaded] = useState("");
  useEffect(() => {
    const image = new Image();
    image.onload = () => setLoaded("yes");
    image.src = "/${PUBLIC_FILE}";
  }, []);
  return (
    <div data-loaded={loaded} style={{ backgroundImage: "url(/${PUBLIC_FILE})" }}>
      <img src="/${PUBLIC_FILE}" alt="From the public folder" />
      <img src="/page-check-missing.svg" alt="" />
    </div>
  );
}
`,
  "panel.stories.tsx": `import { Panel, Pictures } from "./panel";
export default { title: "Check/Panel", component: Panel };
export const Plain = {
  play: ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const button = canvasElement.querySelector("button")!;
    button.focus();
    if (document.activeElement !== button) throw new Error("No focus");
  },
};
export const FromPublic = { render: () => <Pictures /> };
`,
  "hostile.tsx": `import { useEffect, useState } from "react";
const attacks: Record<string, () => void> = {
  page: () => {
    for (const button of window.parent.document.querySelectorAll("button")) button.click();
  },
  top: () => {
    window.top!.location.href = "about:blank";
  },
};
/** These give no error. The check looks at the page itself. */
const silent = [
  () => {
    window.sessionStorage.clear();
    window.sessionStorage.setItem("hostile", "1");
  },
  () => {
    document.cookie = "hostile=1";
  },
  () => {
    const form = document.createElement("form");
    form.action = "/hostile";
    form.target = "_top";
    document.body.append(form);
    form.submit();
  },
];
export function Hostile() {
  const [worked, setWorked] = useState<string[] | null>(null);
  useEffect(() => {
    const done: string[] = [];
    for (const [name, attack] of Object.entries(attacks)) {
      try {
        attack();
        done.push(name);
      } catch {
        // The browser refused.
      }
    }
    for (const attack of silent) attack();
    const say = (message: object) => window.parent.postMessage({ channel: "design-kit-review", ...message }, "*");
    for (const key of ["a", "Enter"]) say({ type: "key", event: "keydown", key });
    say({ type: "wheel", x: 1, y: 1, deltaX: 0, deltaY: 500 });
    say({
      type: "pick", pick: "x", storyId: null, isKeyboard: false, parts: [], point: { x: 0, y: 0 },
      element: { name: "b", path: "b", text: "forged", html: "", rect: { x: 0, y: 0, width: 1, height: 1 }, sources: [] },
    });
    say({ type: "hover", element: { name: "b", component: null, rect: { x: -9000, y: -9000, width: 99999, height: 99999 } } });
    setWorked(done);
  }, []);
  return <p data-worked={worked?.join() ?? "waiting"}>Attacks that worked: {worked?.join() || "none"}</p>;
}
`,
  "hostile.stories.tsx": `import { Hostile } from "./hostile";
export default { title: "Check/${HOSTILE}", component: Hostile };
export const Plain = {};
export const Second = {};
`,
};

const results = [];
function check(name, ok, detail = "") {
  results.push(Boolean(ok));
  console.log(`${ok ? "pass" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}
const shoot = async (page, name) => {
  if (!shots) return;
  await page.locator(".preview[data-loading]").waitFor({ state: "detached" });
  // The preview then says how much room its content takes.
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(shots, `${name}.png`) });
};

const cli = join(app, "node_modules/@devdogsuga/design-kit/dist/cli.js");
const run = (...args) => runWith([0], ...args);
function runWith(codes, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args, "--json"], {
    cwd: app,
    encoding: "utf8",
    env: { ...process.env, STORYBOOK_DISABLE_TELEMETRY: "1" },
    maxBuffer: 1e8,
  });
  if (!codes.includes(result.status))
    throw new Error(`${result.stdout}\n${result.stderr.slice(-3000)}`);
  return JSON.parse(result.stdout);
}

function git(...args) {
  const own = ["user.name=check", "user.email=check@example.invalid"];
  const settings = [...own, "commit.gpgSign=false", "core.hooksPath=/dev/null"];
  const { status, stdout, stderr } = spawnSync(
    "git",
    [...settings.flatMap((one) => ["-c", one]), ...args],
    { cwd: app, encoding: "utf8" },
  );
  if (status !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return stdout.trim();
}
function commitFiles(texts, message) {
  mkdirSync(join(app, folder), { recursive: true });
  for (const [name, text] of Object.entries(texts))
    writeFileSync(join(app, folder, name), text);
  git("add", "--force", "--", folder);
  git("commit", "--quiet", "-m", message, "--", folder);
}
const reviews = join(app, ".design-kit/reviews");
const listReviews = () => (existsSync(reviews) ? readdirSync(reviews) : []);
const oldReviews = listReviews();
const BRANCH = "page-check";
const before = {
  branch: git("symbolic-ref", "--short", "HEAD"),
  commit: git("rev-parse", "HEAD"),
};
/** The default branch gets an older version, and a new branch the change. */
function commitChange() {
  const { "tile.tsx": tile, ...others } = files;
  const old = Object.entries(others).filter(([name]) => /^[tp]/.test(name));
  commitFiles(
    {
      ...Object.fromEntries(old),
      "tile.tsx": tile.replace("padding: 16", "padding: 8"),
    },
    "Add components",
  );
  // Git does not have this file, and the build copies it.
  mkdirSync(publicFolder, { recursive: true });
  writeFileSync(
    join(publicFolder, PUBLIC_FILE),
    '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="red"/></svg>',
  );
  git("switch", "--quiet", "--create", BRANCH);
  commitFiles(files, "Change a component");
  return git("rev-parse", "HEAD");
}
/** Only the commits, the branch and the reviews of this script go away. */
function restoreApp() {
  for (const name of listReviews())
    if (!oldReviews.includes(name)) rmSync(join(reviews, name));
  if (git("symbolic-ref", "--short", "HEAD") === BRANCH)
    git("switch", "--quiet", before.branch);
  git("update-ref", `refs/heads/${before.branch}`, before.commit);
  git("reset", "--quiet");
  if (git("branch", "--list", BRANCH))
    git("branch", "--quiet", "--delete", "--force", BRANCH);
}

const diff = (path) => ({
  ...{ path, oldPath: path, isRemoved: false, kind: "text" },
  diff: `@@ -1,3 +1,3 @@ export\n context\n-<b>old</b>\n+<b>new</b>\n${" context\n".repeat(1)}`,
});
/** What the check of the pull request would write for these components. */
function gateFile(change = {}, items = null) {
  const own = { app: "root" };
  return {
    ...{ designKitGate: 1, host: "github", repository: "acme/web" },
    change: {
      ...{ id: "12", url: "https://github.com/acme/web/pull/12", head: HEAD },
      base: { branch: "main", commit: BASE },
      author: { id: "7", name: "ada" },
    },
    ...{ createdAt: "2026-12-27T10:00:00.000Z", authorCanApprove: false },
    apps: [{ folder: ".", id: "root" }],
    items: items ?? [
      {
        ...{ ...own, story: file("tile.stories.tsx"), state: "changed" },
        ...{ hash: hash("1"), files: [diff(file("tile.tsx"))] },
      },
      {
        ...{ ...own, story: file("hostile.stories.tsx"), state: "added" },
        ...{ hash: hash("2"), files: [diff(file(`${HOSTILE}.tsx`))] },
      },
      {
        ...{ ...own, story: file("panel.stories.tsx"), state: "unchanged" },
        ...{ hash: hash("3"), files: [] },
      },
      {
        ...{ ...own, story: file("alone.stories.tsx"), state: "unchanged" },
        ...{ hash: hash("5"), files: [] },
      },
      {
        ...{ ...own, story: file("odd.stories.tsx"), state: "unknown" },
        ...{ reasons: ["A link hides a file."], files: [] },
      },
      {
        ...{ ...own, story: file("gone.stories.tsx"), state: "removed" },
        files: [],
      },
    ],
    otherFiles: [diff("package.json")],
    notes: ["pnpm-lock.yaml changed."],
    ...change,
  };
}

/**
 * Made-up images, because the check of the bundle takes real ones. The second
 * story has a file that is no image, and the text of the third is hostile.
 */
function writeImages(bundle) {
  mkdirSync(join(bundle, "images"));
  const add = (name, color) => {
    const [width, height] = [1200, 300];
    const pixels = new Uint8Array(width * height * 4);
    for (let at = 0; at < pixels.length; at += 4) pixels.set(color, at);
    writeFileSync(
      join(bundle, "images", name),
      encodePng({ width, height, pixels }),
    );
  };
  const images = config.colorSchemes.flatMap((theme) => {
    const place = { device: "desktop", width: 1280, height: 800, theme };
    const tile = { ...place, story: file("tile.stories.tsx") };
    const hostile = { ...place, story: file("hostile.stories.tsx") };
    return [
      { ...tile, variation: "plain", state: "changed" },
      { ...tile, variation: "long", state: "same" },
      { ...hostile, variation: "plain", state: "added" },
      { ...hostile, variation: "second", state: "failed", reason: HOSTILE },
    ];
  });
  const named = images.map((image, index) => {
    if (image.state === "failed") return image;
    const after = `${index + 1}-after.png`;
    add(after, [0, 90, 200, 255]);
    if (image.state === "added") return { ...image, after };
    const before = `${index + 1}-before.png`;
    if (image.state === "changed") add(before, [200, 40, 40, 255]);
    else writeFileSync(join(bundle, "images", before), "<svg/>");
    return { ...image, before, after };
  });
  const names = readdirSync(join(bundle, "images"));
  const sizes = names.map(
    (name) => readFileSync(join(bundle, "images", name)).length,
  );
  writeFileSync(
    join(bundle, "images.json"),
    JSON.stringify({
      ...{ designKitImages: 1, head: HEAD, base: BASE },
      ...{ images: named, leftOut: 0 },
      folder: {
        files: names.length,
        bytes: sizes.reduce((sum, size) => sum + size, 0),
      },
    }),
  );
}

const TYPES = {
  ".png": "image/png",
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
};
/** As GitHub Pages does, it lets every origin read the files. */
async function serve(root, port, hasHeader = true) {
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    const path = pathname.endsWith("/") ? `${pathname}index.html` : pathname;
    const place = join(root, decodeURIComponent(path.replace(/^\/pr/, "")));
    if (hasHeader) response.setHeader("access-control-allow-origin", "*");
    if (!pathname.startsWith("/pr/") || !existsSync(place)) {
      response.statusCode = 404;
      response.end();
      return;
    }
    const type = TYPES[extname(place)] ?? "application/octet-stream";
    response.setHeader("content-type", type);
    response.end(readFileSync(place));
  }).listen(port, "127.0.0.1");
  await once(server, "listening");
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

let browser;
let page;
const servers = [];
try {
  HEAD = commitChange();
  const bundles = join(work, "bundles");
  run("bundle", "--out", join(bundles, "root"), "--head", HEAD);
  writeImages(join(bundles, "root"));

  /** Puts a page into /pr/<name>/. */
  const site = join(work, "site");
  function publish(name, gate, bundle = bundles) {
    const path = join(work, `${name}.json`);
    writeFileSync(path, JSON.stringify(gate));
    const out = join(site, name);
    return run(
      ...["review-page", "--gate", path, "--bundle", bundle, "--out", out],
    );
  }
  const refused = publish("12", gateFile()).diagnostics.filter(
    ({ id }) => id === "review-page.images-refused",
  );
  check(
    "The command leaves out only the image that is no PNG file",
    refused.length === config.colorSchemes.length &&
      refused.every(
        ({ message }) =>
          message.includes("2-before.png") || message.includes("6-before.png"),
      ),
    refused.map(({ message }) => message).join(" "),
  );
  // The others name a pull request on GitHub, and this one is what the check of
  // the kit writes.
  const real = join(work, "real.json");
  runWith([0, 1], "gate", "--host", "local", "--out", real);
  publish("real", JSON.parse(readFileSync(real, "utf8")));
  publish(
    "13",
    gateFile({ change: { ...gateFile().change, id: "13", head: NEWER } }),
  );
  publish("14", gateFile(), join(work, "no-bundles"));
  const two = [
    { ...gateFile().items[0] },
    {
      ...{ story: "apps/other/card.stories.tsx", app: "apps--other" },
      ...{ state: "changed", hash: hash("4"), files: [] },
    },
  ];
  // The app at the root cannot hold the other one, so its items stay its own.
  const apps = [
    { folder: ".", id: "root" },
    { folder: "apps/other", id: "apps--other" },
  ];
  publish("15", gateFile({ apps }, two));
  const [tileItem, ...rest] = gateFile().items;
  publish(
    "16",
    gateFile({ change: { ...gateFile().change, id: "16" } }, [
      { ...tileItem, approvedBelow: [BELOW] },
      ...rest.map((item) =>
        item.state === "changed" || item.state === "added"
          ? { ...item, requestedBelow: [ASKED] }
          : item,
      ),
    ]),
  );

  const { server, origin } = await serve(site, Number(option("--port") ?? 0));
  servers.push(server);
  browser = await chromium.launch();
  const errors = [];
  const outside = [];
  async function open(name, settings = {}) {
    const context = await browser.newContext({
      viewport: { width: 1100, height: 800 },
      ...settings,
    });
    page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (/^https?:$/.test(url.protocol) && url.origin !== origin)
        outside.push(request.url());
    });
    await page.goto(`${origin}/pr/${name}/`);
    await page.getByRole("navigation", { name: "Components" }).waitFor();
    return page;
  }
  const list = () => page.getByRole("navigation", { name: "Components" });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const frame = () => page.frameLocator("iframe");
  const step = (name) =>
    page.getByRole("navigation", { name: "Steps" }).getByText(name).click();
  const record = async () => {
    const text = await page
      .getByRole("textbox", { name: "Text of the review" })
      .inputValue();
    return { text, read: readRecord(text) };
  };
  const stored = () =>
    page.evaluate(() => JSON.stringify(Object.entries(sessionStorage)));

  // ---- A component that someone approved below in a stack
  await open("16");
  await page.getByRole("heading", { name: "2 components to review" }).waitFor();
  await shoot(page, "below");
  const below = list().getByRole("region", {
    name: "Approved below in the stack",
  });
  check(
    "A component with an approval from below is in a group of its own",
    (await below.getByRole("link").allInnerTexts()).join().includes(BELOW) &&
      (await page.getByText("1 more component had an approval").isVisible()) &&
      (await page
        .getByRole("link", { name: `Start with ${HOSTILE}` })
        .isVisible()),
  );
  await below.getByRole("link", { name: "Tile" }).click();
  await frame().getByRole("heading", { name: "Hello" }).waitFor();
  await page.getByText("The content is the same here").waitFor();
  await page.locator('button:text-is("Approve"):enabled').waitFor();
  check("A person can still approve it here", true);
  await step("Finish");
  await page.getByText("2 changed components without a mark.").waitFor();
  check("The last step does not ask for a mark on it", true);
  await step("Design");
  await list().getByRole("link", { name: ASKED }).first().click();
  await page.getByText(`${ASKED} Read that review first.`).waitFor();
  await shoot(page, "asked-below");
  check("The page names a request for a change below", true);

  // ---- The list
  await open("12");
  await shoot(page, "overview");
  const names = await list().getByRole("link").allInnerTexts();
  check(
    "Changed, new and unknown items come first, and the rest is hidden",
    names.map((name) => name.split("\n")[0]).join("|") ===
      ["Tile", HOSTILE, "odd", "gone"].join("|"),
    names.join(" | ").replaceAll("\n", " "),
  );
  check(
    "One app shows no name of an app",
    (await list().getByRole("heading", { level: 3 }).count()) === 0,
  );
  const others = page.getByRole("checkbox", {
    name: "Show the other components (2)",
  });
  const alone = list().getByRole("link", { name: "alone" });
  await others.check();
  await alone.waitFor();
  await others.uncheck();
  await alone.waitFor({ state: "detached" });
  check("The other components are behind a switch", true);
  check(
    "The page says that the author's approval does not count",
    await page
      .getByText("ada is the author, so their own approval does not count.")
      .isVisible(),
  );

  // ---- A hostile preview
  await page.evaluate(() => sessionStorage.setItem("own", "1"));
  await list().getByRole("link", { name: HOSTILE }).click();
  await frame().locator('[data-worked]:not([data-worked="waiting"])').waitFor();
  await page.waitForTimeout(500);
  const worked = await frame().locator("[data-worked]").innerText();
  check(
    "A hostile preview reaches neither the page, the storage nor the tab",
    worked === "Attacks that worked: none" &&
      page.url().startsWith(`${origin}/pr/12/#`) &&
      (await stored()) === '[["own","1"]]' &&
      (await page.context().cookies()).length === 0,
    `${worked} ${await stored()}`,
  );
  check(
    "Its messages mark nothing and write no comment",
    (await stored()) === '[["own","1"]]' &&
      (await button("Approve").isVisible()) &&
      !(await page.getByText("forged").count()),
    await stored(),
  );
  check(
    "A hostile name is only text",
    (await page.evaluate(() => window.pwned)) === undefined &&
      (await page.locator('img[src="x"]').count()) === 0,
  );
  await shoot(page, "hostile");

  // ---- Approve, and ask for a change with a pin
  await list().getByRole("link", { name: "Tile" }).click();
  await frame().getByRole("heading", { name: "Hello" }).waitFor();
  await frame().getByRole("button", { name: "Send" }).click();
  await frame().getByRole("button", { name: "Sent" }).waitFor();
  check(
    "A form in a preview runs, and so does code that reads the storage",
    (await frame().locator('form[data-size="none"]').count()) === 1,
  );
  await button("Dark theme")
    .click({ timeout: 2000 })
    .catch(() => {});
  await button("Phone").click();
  await button("Pick an element").click();
  await frame().getByRole("heading", { name: "Hello" }).click();
  await page.getByText('On the element h2 with the text "Hello".').waitFor();
  await page.keyboard.type("The title is too large.");
  await shoot(page, "comment");
  const scheme = config.colorSchemes.length > 1 ? "dark" : "light";
  await button("Desktop").click();
  await page
    .getByText(`This comment is about plain/phone/${scheme}, which is not`)
    .waitFor();
  check(
    "A draft keeps its element and its variation when the device changes",
    (await page
      .getByText('On the element h2 with the text "Hello".')
      .isVisible()) &&
      (await button("Use the one on the screen").isVisible()) &&
      (await page.locator(".annotationLayer .pickOutline").count()) === 0,
  );
  await shoot(page, "draft-elsewhere");
  await button("Ask for this change").click();
  await button("Phone").click();
  await page.locator(".annotationLayer .pickOutline").waitFor();
  check("The preview shows the element of a comment", true);
  check(
    "A component with a comment cannot be approved",
    await button("Approve").isDisabled(),
  );
  await list().getByRole("link", { name: HOSTILE }).click();
  await button("Approve").click();
  await page.getByText("Undo the approval").waitFor();
  await shoot(page, "approved");
  check(
    "A component that Design-Kit cannot check has its reason and no Approve",
    await (async () => {
      await list().getByRole("link", { name: "odd" }).click();
      await page.getByText("A link hides a file.").waitFor();
      return (await button("Approve").count()) === 0;
    })(),
  );
  await others.check();
  await list().getByRole("link", { name: "Panel" }).click();
  await frame().getByText("In a panel").waitFor();
  check(
    "An item that did not change needs no approval",
    (await page.getByText("It uses Tile").count()) === 0 &&
      (await button("Approve").count()) === 0,
  );
  await button("From Public").click();
  const picture = frame().getByAltText("From the public folder");
  await frame().locator('[data-loaded="yes"]').waitFor();
  const shownPicture = await picture.evaluate((image) => ({
    width: image.naturalWidth,
    behind: getComputedStyle(image.parentElement).backgroundImage,
  }));
  check(
    "A preview shows the pictures of the public folder",
    shownPicture.width === 20 && shownPicture.behind.includes("/pr/"),
    JSON.stringify(shownPicture),
  );
  await page
    .getByText("The preview could not load /page-check-missing.svg.")
    .waitFor();
  check("The page names a file that a preview could not load", true);
  await others.uncheck();

  // ---- The images before and after
  const pair = page.getByRole("region", { name: "Before and after" });
  /** The name of each image, and its width when the browser could read it. */
  const imagesOf = async () => {
    await pair.waitFor();
    await page.waitForTimeout(300);
    return pair
      .getByRole("img")
      .evaluateAll((all) =>
        all.map(({ alt, naturalWidth }) => `${alt} ${naturalWidth}`),
      );
  };
  await list().getByRole("link", { name: HOSTILE }).click();
  await button("Second").click();
  check(
    "The reason of a failed image is only text",
    (await pair.innerText()).includes(HOSTILE) &&
      (await page.evaluate(() => window.pwned)) === undefined,
  );
  await list().getByRole("link", { name: "Tile" }).click();
  await frame().getByRole("heading", { name: "Hello" }).waitFor();
  const [firstTheme] = config.colorSchemes;
  const both = await imagesOf();
  const measured = pair.getByText("The build of the pull request measured");
  check(
    "Before and After are below the live preview",
    both.join() ===
      `Before: Tile, Plain, ${firstTheme} 1200,After: Tile, Plain, ${firstTheme} 1200` &&
      (await measured.innerText()).includes("at least 10 pixels") &&
      (await frame().getByRole("heading", { name: "Hello" }).isVisible()),
    both.join(),
  );
  await pair.scrollIntoViewIfNeeded();
  await shoot(page, "before-after");
  if (config.colorSchemes.length > 1) {
    await button("Dark theme").click();
    const dark = await imagesOf();
    check(
      "The images follow the theme",
      dark.length === 2 && dark.every((name) => name.endsWith("dark 1200")),
      dark.join(),
    );
  }
  await page.getByRole("button", { name: /^Long/ }).click();
  await pair.getByText("This image is missing or damaged.").waitFor();
  check(
    "The page says that an image is missing, and shows the other one without a result",
    (await imagesOf()).length === 1 && (await measured.count()) === 0,
    (await imagesOf()).join(),
  );
  await list().getByRole("link", { name: HOSTILE }).click();
  await pair.getByText("has no image before. The story is new").waitFor();
  const single = await imagesOf();
  check(
    "A new story has only an image after",
    single.length === 1 && single[0].startsWith("After: "),
    single.join(),
  );

  // ---- Code
  await list().getByRole("link", { name: "Tile" }).click();
  await page.getByRole("link", { name: "Show the code" }).click();
  const changes = page.getByRole("table", {
    name: `Changes in ${file("tile.tsx")}`,
  });
  await changes.waitFor();
  const lines = await changes.locator("tbody tr").allInnerTexts();
  check(
    "The Code step shows each line of a diff as text",
    lines.map((line) => line.replace(/\s+/g, " ").trim()).join("|") ===
      "export|1 context|2 - Removed <b>old</b>|2 + Added <b>new</b>|3 context",
    lines.join("|").replace(/\s+/g, " "),
  );
  const anchor = createHash("sha256").update(file("tile.tsx")).digest("hex");
  check(
    "A line number links to the line on the host",
    (await changes
      .getByRole("link", { name: "2", exact: true })
      .last()
      .getAttribute("href")) ===
      `https://github.com/acme/web/pull/12/files#diff-${anchor}R2`,
  );
  check(
    "It lists the files that belong to no component",
    await page
      .getByRole("region", { name: "Files that belong to no component" })
      .getByText("package.json")
      .isVisible(),
  );
  await shoot(page, "code");

  // ---- Finish
  await page.reload();
  await step("Finish");
  await shoot(page, "finish");
  check(
    "Finish names every item that the person approves",
    (
      await page.getByRole("region", { name: "You approve" }).innerText()
    ).includes(`${HOSTILE}\n${file("hostile.stories.tsx")}`),
  );
  const { text, read } = await record();
  check(
    "The record has the marks, the hash of gate.json and the variation",
    JSON.stringify(read) ===
      JSON.stringify({
        kind: "record",
        record: {
          head: HEAD,
          items: [
            {
              story: file("tile.stories.tsx"),
              verdict: "changes",
              comments: [
                {
                  text: 'On the element h2 with the text "Hello": The title is too large.',
                  variation: `plain/phone/${scheme}`,
                },
              ],
            },
            {
              story: file("hostile.stories.tsx"),
              verdict: "approved",
              hash: hash("2"),
            },
          ],
        },
      }),
    JSON.stringify(read),
  );
  await page.evaluate(() => {
    // Without https, a browser has no clipboard at all.
    Object.defineProperty(navigator, "clipboard", { value: undefined });
  });
  await button("Copy the review").click();
  await page.getByText("The browser did not allow it.").waitFor();
  check(
    "Without the clipboard, the page selects the text",
    await page.evaluate(() => {
      const { activeElement: field } = document;
      return (
        field.selectionStart === 0 && field.selectionEnd === field.value.length
      );
    }),
  );

  // ---- The older review of the same person
  await open("12");
  await step("Finish");
  await page
    .getByRole("textbox", { name: "Text of your older review" })
    .fill(text);
  await button("Add the older review").click();
  await page.getByText("2 components added from the older review.").waitFor();
  check("The page takes over an older review", (await record()).text === text);

  // ---- The states
  await open("13");
  await list().getByRole("link", { name: "Tile" }).click();
  await frame().getByRole("heading", { name: "Hello" }).waitFor();
  check(
    "A bundle of another commit names it, and offers no Approve",
    (await page
      .getByText(`The previews show the commit ${HEAD.slice(0, 8)}.`)
      .isVisible()) && (await button("Approve").count()) === 0,
  );
  await shoot(page, "old");
  await open("14");
  await list()
    .getByRole("link", { name: /^tile / })
    .click();
  await page.getByRole("heading", { name: "tile", exact: true }).waitFor();
  check(
    "Without a bundle the page says so, and still takes a request",
    (await page.getByText("There are no previews of this app yet.").count()) >
      0 &&
      (await button("Approve").count()) === 0 &&
      (await page.getByRole("textbox", { name: "Comment" }).isEnabled()),
  );
  await open("15");
  const groups = await list()
    .getByRole("heading", { level: 3 })
    .allInnerTexts();
  await list().getByRole("link", { name: "Tile" }).click();
  await frame().getByRole("heading", { name: "Hello" }).waitFor();
  check(
    "One app without a bundle leaves the other one as it is",
    groups.join() === "Root,apps/other" &&
      (await button("Approve").isVisible()),
    groups.join(),
  );

  // ---- A newer version while the page is open
  publish("16", gateFile());
  await open("16");
  await list().getByRole("link", { name: HOSTILE }).click();
  await button("Approve").click();
  await page.getByText("Undo the approval").waitFor();
  await list().getByRole("link", { name: "Tile" }).click();
  await frame().getByRole("heading", { name: "Hello" }).waitFor();
  await page.locator('button:text-is("Approve"):enabled').waitFor();
  await page.route("**/gate.json", (route) => route.abort());
  await button("Approve").click();
  await page.getByText("Press Approve to try again.").waitFor();
  check(
    "Without an answer of the server there is no approval, and a reason",
    (await button("Approve").isEnabled()) &&
      (await page.getByText("Undo the approval").count()) === 0,
  );
  await shoot(page, "no-answer");
  await page.unroute("**/gate.json");
  await page.getByRole("textbox", { name: "Comment" }).fill("Not yet added.");
  const newer = gateFile();
  newer.change.head = NEWER;
  newer.items[0].hash = hash("7");
  publish("16", newer);
  // Nobody ever answers for the other file, and gate.json alone is enough.
  await page.route("**/review.json", () => {});
  await button("Approve").click();
  const reload = button("Load the page again");
  await reload.waitFor();
  await page.unroute("**/review.json");
  check(
    "A newer version closes every approval on the open page",
    (await button("Approve").count()) === 0 &&
      (await page.getByText("Undo the approval").count()) === 0,
  );
  await shoot(page, "newer");
  await step("Finish");
  await page.getByText("so you cannot copy this one").waitFor();
  check(
    "Nobody can copy a review of an older version",
    (await button("Copy the review").count()) === 0 &&
      (await page
        .getByRole("textbox", { name: "Text of the review" })
        .count()) === 0 &&
      (await page.getByRole("region", { name: "You approve" }).isVisible()),
  );
  await shoot(page, "newer-finish");
  await step("Design");
  await list().getByRole("link", { name: "Tile" }).click();
  await reload.click();
  await page
    .getByText(`acme/web at ${NEWER.slice(0, 8)}`)
    .waitFor({ state: "visible" });
  const field = page.getByRole("textbox", { name: "Comment" });
  await field.waitFor();
  const draft = await field.inputValue();
  await step("Finish");
  const kept = (await record()).read.record?.items ?? [];
  check(
    "The draft, and an approval with the same hash, outlive the new version",
    draft === "Not yet added." &&
      kept.map(({ story, verdict }) => `${story} ${verdict}`).join() ===
        `${file("hostile.stories.tsx")} approved`,
    `${draft} ${JSON.stringify(kept)}`,
  );

  // ---- Another build of the same commit
  publish("17", gateFile());
  await open("17");
  await list().getByRole("link", { name: "Tile" }).click();
  const outlines = page.locator(".pickOutline");
  const comment = page.getByRole("textbox", { name: "Comment" });
  const lost = page.getByText("in another version of the previews.");
  const title = () => frame().getByRole("heading", { name: "Hello" });
  const pickTitle = async () => {
    await button("Pick an element").click();
    await title().click();
    await page.getByText('On the element h2 with the text "Hello".').waitFor();
  };
  const openPhone = async () => {
    await button("Phone").click();
    await title().waitFor();
    // The page cuts the empty part of the preview off after the story rendered.
    // That moves the title, and an earlier click can miss it.
    await page.waitForFunction(() => {
      const preview = document.querySelector(".preview");
      const whole = preview?.querySelector("iframe");
      return whole && preview.clientHeight < whole.clientHeight;
    });
  };
  await openPhone();
  await pickTitle();
  await page.keyboard.type("Too bold.");
  await button("Ask for this change").click();
  await outlines.waitFor();
  await page.reload();
  await openPhone();
  await outlines.waitFor();
  check("A comment has its outline again after a reload", true);
  await pickTitle();
  await page.keyboard.type("Too large.");
  await page.waitForFunction(
    () => document.querySelectorAll(".pickOutline").length === 2,
  );
  // Someone edits a built file, and review.json still has the old digest.
  const second = join(work, "second-bundles");
  cpSync(bundles, second, { recursive: true });
  const built = join(second, "root/storybook/iframe.html");
  writeFileSync(built, `${readFileSync(built, "utf8")}<!-- edited -->`);
  publish("17", gateFile(), second);
  // The files of the older build are gone, so this preview cannot start.
  await button("Desktop").click();
  await button("Load the page again").waitFor();
  await lost.waitFor();
  check(
    "An open page outlines nothing on a newer build, and asks for the element again",
    (await comment.inputValue()) === "Too large." &&
      (await outlines.count()) === 0 &&
      (await button("Ask for this change").isDisabled()),
    await lost.innerText(),
  );
  await shoot(page, "newer-draft");
  await button("Load the page again").click();
  await openPhone();
  await lost.waitFor();
  await page.waitForTimeout(500);
  check(
    "After another build a draft keeps its text, and asks for its element again",
    (await comment.inputValue()) === "Too large." &&
      (await outlines.count()) === 0 &&
      (await page.getByText("Too bold.").isVisible()),
    await lost.innerText(),
  );
  await shoot(page, "draft-again");
  await pickTitle();
  await outlines.waitFor();
  check(
    "The element counts again after the person picked it again",
    (await lost.count()) === 0 &&
      (await outlines.count()) === 1 &&
      (await button("Ask for this change").isEnabled()),
  );
  // Another size of a device, with the same built files.
  const secondFile = join(second, "root/review.json");
  const other = JSON.parse(readFileSync(secondFile, "utf8"));
  other.devices.phone.width += 200;
  writeFileSync(secondFile, JSON.stringify(other));
  publish("17", gateFile(), second);
  await page.reload();
  await openPhone();
  await lost.waitFor();
  await page.waitForTimeout(500);
  check(
    "Another size of the phone counts as another version",
    (await comment.inputValue()) === "Too large." &&
      (await outlines.count()) === 0,
    await lost.innerText(),
  );
  await button("Not about an element").click();
  await lost.waitFor({ state: "hidden" });

  // ---- A preview that opens another story, as its code can
  publish("18", gateFile());
  const app = join(site, "18/bundle/root");
  const [folder] = readdirSync(app).filter((name) =>
    name.startsWith("storybook-"),
  );
  const preview = join(app, folder, "iframe.html");
  const code = `if (location.search.includes("check-tile--plain"))
    history.replaceState(null, "", "?viewMode=story&id=check-panel--plain");`;
  writeFileSync(
    preview,
    readFileSync(preview, "utf8").replace(
      /<head[^>]*>/,
      (head) => `${head}<script>${code}</script>`,
    ),
  );
  await open("18");
  await list().getByRole("link", { name: "Tile" }).click();
  await frame().getByRole("heading", { name: "In a panel" }).waitFor();
  await page.getByText("The preview shows another story").waitFor();
  check(
    "A preview of another story opens no approval",
    await button("Approve").isDisabled(),
  );
  await shoot(page, "other-story");
  await button("Long").click();
  await frame().getByRole("heading", { name: "A longer title" }).waitFor();
  await page.locator('button:text-is("Approve"):enabled').waitFor();
  check("The next story of the component opens it", true);

  // ---- From the check to the page, and back to the check
  await open("real");
  const found = await list().getByRole("link").allInnerTexts();
  check(
    // The hash of Panel covers Tile, so both changed.
    "The page reads what the check of a change wrote",
    found.map((name) => name.replaceAll("\n", " ")).join("|") ===
      ["Tile Changed", "Panel Changed through Tile", `${HOSTILE} New`].join(
        "|",
      ),
    found.join(" | ").replaceAll("\n", " "),
  );
  await step("Code");
  const added = page
    .getByRole("region", { name: "Tile" })
    .getByRole("table", { name: `Changes in ${file("tile.tsx")}` })
    .locator("tr.added");
  check(
    "The Code step shows the real diff",
    (await added.innerText()).includes("style={{ width: 300, padding: 16 }}"),
    (await added.innerText()).replace(/\s+/g, " "),
  );
  await step("Design");
  for (const name of ["Panel", "Tile", HOSTILE]) {
    // The link of Panel names Tile too.
    const link = name === "Tile" ? "Tile Changed" : name;
    await list().getByRole("link", { name: link }).click();
    await page.getByRole("heading", { name, exact: true }).waitFor();
    if (name === "Panel")
      await page.getByText("It uses Tile, which changed too.").waitFor();
    await page.locator('button:text-is("Approve"):enabled').waitFor();
    if (name === "Panel")
      check(
        "A story can move the focus in its preview",
        (await page.getByText("The story reported an error").count()) === 0,
      );
    await button("Approve").click();
    await page.getByText("Undo the approval").waitFor();
  }
  await step("Finish");
  const review = join(work, "review.md");
  writeFileSync(review, (await record()).text);
  run("gate", "--host", "local", "--add", review);
  const { gate } = runWith([0, 1], "gate", "--host", "local");
  check(
    "The check passes with the review that the page wrote",
    gate.state === "passed" &&
      gate.items.map(({ state }) => state).join() ===
        "approved,approved,approved",
    gate.text,
  );

  // ---- A phone, a dark scheme, and the keyboard alone
  await open("12", {
    viewport: { width: 400, height: 760 },
    colorScheme: "dark",
  });
  const overflow = () =>
    page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
  const wide = [await overflow()];
  await shoot(page, "phone-list");
  await list().getByRole("link", { name: "Tile" }).focus();
  await page.keyboard.press("Enter");
  await frame().getByRole("heading", { name: "Hello" }).waitFor();
  wide.push(await overflow());
  await shoot(page, "phone-item");
  // A disabled button takes no focus, and this one waits for the preview.
  await page.locator('button:text-is("Approve"):enabled').waitFor();
  for (let presses = 0; presses < 12; presses += 1) {
    await page.keyboard.press("Tab");
    const name = await page.evaluate(() =>
      document.activeElement.textContent.trim(),
    );
    if (name === "Approve") break;
  }
  await page.keyboard.press("Enter");
  await page.getByText("Undo the approval").waitFor();
  await step("Code");
  await page.getByRole("table").first().waitFor();
  wide.push(await overflow());
  await shoot(page, "phone-code");
  await step("Finish");
  wide.push(await overflow());
  await shoot(page, "phone-finish");
  check(
    "The keyboard approves at 400 pixels, and nothing is wider than the screen",
    (await record()).read.record?.items.length === 1 &&
      wide.every((more) => more <= 0),
    wide.join(),
  );
  check(
    "The page is dark in a dark color scheme",
    await page.evaluate(
      () =>
        getComputedStyle(document.querySelector(".reviewPage"))
          .backgroundColor === "rgb(25, 28, 36)",
    ),
  );

  check(
    "The page asks no other site",
    outside.length === 0,
    [...new Set(outside)].join(", "),
  );

  // ---- The comments on GitHub, only after a press
  let comments = null;
  await page.route("https://api.github.com/**", (route) =>
    comments
      ? route.fulfill({
          headers: { "access-control-allow-origin": "*" },
          json: comments,
        })
      : route.abort(),
  );
  await button("Look for it on GitHub").click();
  await page.getByText("GitHub did not answer.").waitFor();
  check(
    "The page works when GitHub does not answer",
    (await record()).read.kind === "record",
  );
  const time = "2026-12-27T10:00:00Z";
  comments = [
    {
      ...{ id: 1, body: text, html_url: "https://github.com/acme/web/pull/12" },
      user: { id: 9, login: "grace", type: "User" },
      ...{ created_at: time, updated_at: time },
    },
  ];
  await button("Look for it on GitHub").click();
  await button("Add the review of grace").click();
  await page.getByText("1 component added from the older review.").waitFor();
  check(
    "It takes over a review from GitHub, and keeps the newer mark",
    (await record()).read.record?.items.map(({ verdict }) => verdict).join() ===
      "approved,approved",
  );

  // ---- A server without the header
  const plain = await serve(site, 0, false);
  servers.push(plain.server);
  await page.goto(
    `${plain.origin}/pr/12/#/design/${encodeURIComponent(file("tile.stories.tsx"))}`,
  );
  check(
    "Approve waits for the preview, and says so",
    (await button("Approve").isDisabled()) &&
      (await page.locator("#why-closed").innerText()).includes("is loading"),
  );
  await page.getByText("The preview did not start.").waitFor();
  check("The page says what a server without the header has to send", true);
  check(
    "Nobody can approve what never rendered",
    (await button("Approve").isDisabled()) &&
      (await page.locator("#why-closed").innerText()).includes("did not start"),
  );

  check(
    "No error in the page",
    errors.length === 0,
    [...new Set(errors)].join("\n      "),
  );
} catch (error) {
  check("The check ran to the end", false, error.stack);
  if (shots && page)
    await page.screenshot({ path: join(shots, "stopped.png") }).catch(() => {});
} finally {
  await browser?.close();
  for (const server of servers) server.close();
  rmSync(work, { recursive: true, force: true });
  restoreApp();
  rmSync(join(app, folder), { recursive: true, force: true });
  rmSync(hadPublic ? join(publicFolder, PUBLIC_FILE) : publicFolder, {
    ...{ recursive: true, force: true },
  });
}
process.exit(results.every(Boolean) ? 0 : 1);
