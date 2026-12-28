/* global addEventListener, document, window */
// Builds the bundle of a real app and opens it from a subfolder, as a page for
// reviews does:
//
//   node scripts/review-bundle-check.mjs <app directory> [--screenshots <folder>]
//     [--port <number>]
//
// The app needs a design-kit.json, an installed Storybook with its story tests
// and Chromium, and this build of the kit. The script writes a component with
// its stories, and removes it at the end. The builds go to a temporary folder.
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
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

const { readBundle } = (
  await runnerImport(join(kit, "src/bundle/bundle-file.ts"))
).module;
const { readImages } = (
  await runnerImport(join(kit, "src/bundle/images-file.ts"))
).module;
const { decodePng } = (await runnerImport(join(kit, "src/bundle/png.ts")))
  .module;
const config = JSON.parse(readFileSync(join(app, "design-kit.json"), "utf8"));
const folder = posix.join(config.paths.components, "bundle-check");
if (existsSync(join(app, folder)))
  throw new Error(`${join(app, folder)} exists. Remove it first.`);
const work = mkdtempSync(join(tmpdir(), "design-kit-bundle-check-"));

const files = {
  "notice.tsx": `interface Props {
  /** Color of the notice. */
  tone?: "calm" | "loud";
  title: string;
}
export function Notice({ tone = "calm", title }: Props) {
  return (
    <section data-tone={tone} style={{ width: 300, padding: 16 }}>
      <h2>{title}</h2>
    </section>
  );
}
`,
  "notice.stories.tsx": `import { Notice } from "./notice";
export default { title: "Check/Notice", component: Notice, tags: ["proposed"] };
export const Plain = { args: { title: "Hello" } };
export const Broken = {
  args: { title: "Broken" },
  play: () => {
    throw new Error("The play function failed on purpose.");
  },
};
`,
};
const CALM = Array.from({ length: 19 }, (_, index) => `Calm${index + 1}`);
/**
 * A component before and after a change of one color and with a new story. Its
 * time, random number and animation must make no difference, and `site` must get
 * no request.
 */
const cardFiles = (isAfter, site) => ({
  "card.tsx": `import { useEffect } from "react";
export function Card({ tone }: { tone: "calm" | "loud" | "broken" }) {
  useEffect(() => {
    void fetch("${site}/spy").catch(() => {});
  }, []);
  if (tone === "broken") throw new Error("The story failed on purpose.");
  const background = tone === "loud" ? "${isAfter ? "#0000ff" : "#ff0000"}" : "#cccccc";
  return (
    <section style={{ width: 300, padding: 40, background }}>
      <style>{"@keyframes check-move { to { transform: translateX(90px); } }"}</style>
      <p style={{ animation: "check-move 1s infinite alternate" }}>Moves</p>
      <p>{new Date().toISOString()} {Math.random()}</p>
    </section>
  );
}
`,
  "card.stories.tsx": `import { Card } from "./card";
export default { title: "Check/Card", component: Card };
export const Loud = { args: { tone: "loud" } };
${isAfter ? 'export const Added = { args: { tone: "calm" } };' : ""}
export const Broken = { args: { tone: "broken" } };
${CALM.map((name) => `export const ${name} = { args: { tone: "calm" } };`).join("\n")}
`,
});
const BASE = "b".repeat(40);
const STORY = "check-notice--plain";
const HEAD = "a".repeat(40);
/** Storybook puts a dash before the number. */
const slugOf = (name) => name.toLowerCase().replace(/(\d+)$/, "-$1");
const stateOf = (slug) =>
  ({ loud: "changed", added: "added", broken: "failed" })[slug] ?? "same";
/** The place of the bundle on the server. */
const PLACE = "/pr/12/bundle";
const CHANNEL = "design-kit-review";

const results = [];
function check(name, ok, detail = "") {
  results.push(Boolean(ok));
  console.log(`${ok ? "pass" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}

const listFiles = (root) =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
function describeSize(root) {
  const all = listFiles(root);
  const bytes = all.reduce((sum, file) => sum + statSync(file).size, 0);
  return `${all.length} files, ${(bytes / 1e6).toFixed(2)} MB`;
}
/** Files that name the script or its place in the page. */
const filesWithScript = (root) =>
  listFiles(root).filter((file) =>
    /design-kit-(review|bundle)/.test(readFileSync(file, "utf8")),
  );

/** Vite sets NODE_ENV in this process, and no build may depend on that. */
function run(args, NODE_ENV = undefined) {
  const start = Date.now();
  const result = spawnSync(process.execPath, args, {
    cwd: app,
    encoding: "utf8",
    env: { ...process.env, STORYBOOK_DISABLE_TELEMETRY: "1", NODE_ENV },
    maxBuffer: 1e8,
  });
  return { ...result, seconds: ((Date.now() - start) / 1000).toFixed(1) };
}
function bundle(out, ...flags) {
  const cli = join(app, "node_modules/@devdogsuga/design-kit/dist/cli.js");
  // A shell can have this value, and the bundle still gets a production build.
  const args = [cli, "bundle", "--json", "--out", out, ...flags];
  const result = run(args, "development");
  if (result.status !== 0)
    throw new Error(`${result.stdout}\n${result.stderr.slice(-3000)}`);
  return { seconds: result.seconds, output: JSON.parse(result.stdout) };
}

const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
};
/** Serves an empty page, and the folder of `root()` below `PLACE`. */
async function serve(root, port = 0) {
  const missing = [];
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    if (pathname === "/pr/12/") {
      response.setHeader("content-type", "text/html");
      response.end("<!doctype html><title>Review</title><body></body>");
      return;
    }
    const file = join(root(), decodeURIComponent(pathname.slice(PLACE.length)));
    if (!pathname.startsWith(`${PLACE}/`) || !existsSync(file)) {
      if (pathname !== "/favicon.ico") missing.push(pathname);
      response.statusCode = 404;
      response.end();
      return;
    }
    const type = TYPES[extname(file)] ?? "application/octet-stream";
    response.setHeader("content-type", type);
    response.end(readFileSync(file));
  }).listen(port, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { server, origin, missing };
}

let browser;
let page;
const servers = [];
try {
  mkdirSync(join(app, folder), { recursive: true });
  for (const [name, text] of Object.entries(files))
    writeFileSync(join(app, folder, name), text);

  // ---- The builds
  const storybook = createRequire(join(app, "package.json")).resolve(
    "storybook/internal/bin/dispatcher",
  );
  const plain = join(work, "plain");
  const built = run([storybook, "build", "--output-dir", plain]);
  if (built.status !== 0) throw new Error(built.stderr.slice(-3000));
  const inPlain = filesWithScript(plain);
  check(
    "A normal build has nothing of the script",
    inPlain.length === 0,
    inPlain.join(", ") || `${describeSize(plain)}, ${built.seconds} s`,
  );

  const report = join(work, "report.json");
  const tests = run([
    createRequire(join(app, "package.json"))
      .resolve("vitest/package.json")
      .replace(/package\.json$/, "vitest.mjs"),
    ...["run", "--project", "storybook", "--reporter=json"],
    ...[`--outputFile=${report}`, folder],
  ]);
  if (!existsSync(report)) throw new Error(tests.stderr.slice(-3000));

  const own = join(work, "own");
  const first = bundle(own, "--head", HEAD, "--story-tests", report);
  const reading = readBundle(readFileSync(join(own, "review.json"), "utf8"));
  if (reading.kind !== "read") throw new Error(reading.error);
  const item = reading.bundle.items.find(({ id }) => id === "check-notice");
  check(
    "The bundle has the item with its files, props and test results",
    reading.bundle.head === HEAD &&
      item?.story === `${folder}/notice.stories.tsx` &&
      item.status === "proposed" &&
      item.stories.length === 2 &&
      `${folder}/notice.tsx` in item.files &&
      item.props?.tone?.type?.value?.join() === "calm,loud" &&
      item.props.tone.description === "Color of the notice." &&
      reading.bundle.storyTests
        ?.map(({ story, result }) => `${story} ${result}`)
        .sort()
        .join() === `check-notice--broken failed,${STORY} passed`,
    `${describeSize(own)}, ${first.seconds} s`,
  );
  check(
    "Nothing is missing in the bundle",
    reading.bundle.problems.length === 0,
    reading.bundle.problems.join("\n      "),
  );
  check(
    "Only one script of the bundle has the review script",
    filesWithScript(join(own, "storybook")).length === 2,
    filesWithScript(join(own, "storybook"))
      .map((file) => posix.basename(file))
      .join(", "),
  );

  // ---- The page
  let served = own;
  const site = await serve(() => served, Number(option("--port") ?? 0));
  const other = await serve(() => served);
  servers.push(site, other);
  const base = `${site.origin}${PLACE}/storybook`;
  browser = await chromium.launch();
  const errors = [];

  /** Opens a page on `origin` that shows the story in a frame. */
  async function open(origin) {
    page = await browser.newPage({ viewport: { width: 900, height: 600 } });
    page.setDefaultTimeout(15_000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${origin}/pr/12/`);
    await page.evaluate(
      ({ src, channel }) => {
        window.answers = [];
        addEventListener("message", ({ data }) => {
          if (data?.channel === channel) window.answers.push(data);
        });
        const frame = document.createElement("iframe");
        frame.style.cssText = "width:700px;height:500px";
        frame.src = src;
        document.body.append(frame);
      },
      {
        src: `${base}/iframe.html?viewMode=story&id=${STORY}`,
        channel: CHANNEL,
      },
    );
    const frame = page.frameLocator("iframe");
    await frame.getByText("Hello").waitFor();
    return frame;
  }
  const send = (message) =>
    page.evaluate(
      (data) =>
        document.querySelector("iframe").contentWindow.postMessage(data, "*"),
      message,
    );
  const answers = () => page.evaluate(() => window.answers);
  async function pick(frame) {
    await send({ channel: CHANNEL, type: "inspect", active: true });
    // Without an answer there is nothing to wait for.
    await page.waitForTimeout(300);
    await frame.getByRole("heading").click();
    await page.waitForTimeout(500);
    return (await answers()).find(({ type }) => type === "pick");
  }

  const frame = await open(site.origin);
  await send(
    JSON.stringify({
      key: "storybook-channel",
      event: {
        type: "updateStoryArgs",
        args: [
          {
            storyId: STORY,
            updatedArgs: { title: "Changed", tone: "loud" },
          },
        ],
        from: "review-bundle-check",
      },
    }),
  );
  await frame.locator('[data-tone="loud"]', { hasText: "Changed" }).waitFor();
  check("The page changes a prop", true);
  const picked = await pick(frame);
  check(
    "Inspect answers a page with the origin of the bundle",
    picked?.element.name === "h2" &&
      picked.element.text === "Changed" &&
      picked.element.html.includes("Changed") &&
      picked.element.path.includes("h2") &&
      picked.storyId === STORY,
    JSON.stringify(picked?.element),
  );
  check(
    "Inspect names no line of a built file as the source",
    picked?.element.sources.length === 0 && picked.parts.length === 0,
    JSON.stringify(picked?.element.sources),
  );
  if (shots) await page.screenshot({ path: join(shots, "inspect.png") });
  await page.close();

  const foreign = await pick(await open(other.origin));
  check(
    "The script does not answer a page with another origin",
    foreign === undefined && (await answers()).length === 0,
  );
  await page.close();

  page = await browser.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${base}/index.html?path=/story/${STORY}`);
  const preview = page.frameLocator("#storybook-preview-iframe");
  await preview.getByText("Hello").waitFor();
  check(
    "Storybook's own page works, and the script stays off in it",
    (await preview.locator("html[data-design-kit-review]").count()) === 0,
  );
  if (shots) await page.screenshot({ path: join(shots, "storybook.png") });
  await page.close();

  // ---- A bundle for a page with another origin
  const named = join(work, "named");
  bundle(named, "--page-origin", other.origin);
  const again = bundle(named, "--page-origin", other.origin);
  check(
    "A second run replaces the bundle",
    again.output.updated.length === 2,
    JSON.stringify(again.output.updated),
  );
  served = named;
  check(
    "Inspect answers the origin of --page-origin",
    (await pick(await open(other.origin)))?.element.text === "Hello",
  );
  await page.close();
  const now = await pick(await open(site.origin));
  check(
    "It then does not answer the origin of the bundle",
    now === undefined && (await answers()).length === 0,
  );
  await page.close();

  // ---- The images before and after
  const asked = [];
  const spy = createServer((request, response) => {
    asked.push(request.url);
    response.end();
  }).listen(0, "127.0.0.1");
  await once(spy, "listening");
  servers.push({ server: spy, missing: [] });
  const spyOrigin = `http://127.0.0.1:${spy.address().port}`;
  const writeCard = (isAfter) => {
    for (const [name, text] of Object.entries(cardFiles(isAfter, spyOrigin)))
      writeFileSync(join(app, folder, name), text);
  };
  const before = join(work, "before");
  writeCard(false);
  bundle(before, "--head", BASE);
  writeCard(true);
  const after = join(work, "after");
  const commits = ["--head", HEAD, "--base", BASE];
  /** The pictures of a run, with the seconds that they took. */
  const take = () => {
    const { output } = bundle(
      after,
      ...[...commits, "--images", "--base-bundle", before],
    );
    const list = join(after, "images.json");
    if (!existsSync(list)) throw new Error(JSON.stringify(output.diagnostics));
    const read = readImages(readFileSync(list, "utf8"));
    if (read.kind !== "read") throw new Error(read.error);
    const names = readdirSync(join(after, "images")).sort();
    const fileOf = (name) => readFileSync(join(after, "images", name));
    return {
      ...{ ...read.images, output },
      pictures: new Map(names.map((name) => [name, fileOf(name)])),
      seconds:
        (statSync(list).mtimeMs - statSync(join(after, "images")).birthtimeMs) /
        1000,
    };
  };
  const taken = take();
  const schemes = config.colorSchemes;
  const expected = ["loud", "added", "broken", ...CALM.map(slugOf)].flatMap(
    (slug) => schemes.map((theme) => `${slug} ${theme} ${stateOf(slug)}`),
  );
  check(
    "The images show the changed color, the new story and those without a difference",
    taken.images
      .map(({ variation, theme, state }) => `${variation} ${theme} ${state}`)
      .join() === expected.slice(0, 20).join() &&
      taken.leftOut === expected.length - 20,
    `${taken.images.length} pairs, ${taken.leftOut} left out, ${taken.seconds.toFixed(1)} s`,
  );
  const loud = taken.images[0];
  const colorOf = (name) => {
    const { width, height, pixels } = decodePng(taken.pictures.get(name));
    // Near the corner, where the card has no text.
    const at = ((Math.min(height, 30) - 1) * width + 30) * 4;
    return [...pixels.subarray(at, at + 3)].join();
  };
  check(
    "The image before has the old color, and the image after the new one",
    loud?.state === "changed" &&
      colorOf(loud.before) === "255,0,0" &&
      colorOf(loud.after) === "0,0,255",
    loud?.state === "changed"
      ? `${colorOf(loud.before)} and ${colorOf(loud.after)}`
      : JSON.stringify(loud),
  );
  const same = taken.images.filter(({ state }) => state === "same");
  const isEqual = (one, two) => Boolean(one && two && one.equals(two));
  check(
    "Two builds of the same story give the same image, to the byte",
    same.length > 0 &&
      same.every((image) =>
        isEqual(
          taken.pictures.get(image.before),
          taken.pictures.get(image.after),
        ),
      ),
    `${same.length} pairs`,
  );
  check(
    "One broken story is a warning and stops nothing",
    taken.output.diagnostics.some(
      ({ id, severity, message }) =>
        id === "bundle.images-incomplete" &&
        severity === "warning" &&
        message.includes("broken"),
    ),
    taken.images.find(({ state }) => state === "failed")?.reason,
  );
  const second = take();
  check(
    "A second run gives the same images, to the byte",
    second.pictures.size === taken.pictures.size &&
      [...taken.pictures].every(([name, file]) =>
        isEqual(file, second.pictures.get(name)),
      ),
    `${second.pictures.size} images, ${second.seconds.toFixed(1)} s`,
  );
  check("No story reached another site", asked.length === 0, asked.join(", "));
  if (shots)
    for (const [name, file] of taken.pictures)
      writeFileSync(join(shots, `image-${name}`), file);

  const missing = servers.flatMap((entry) => entry.missing);
  check("The page finds every file", missing.length === 0, missing.join(", "));
  check(
    "No error in a page",
    errors.length === 0,
    [...new Set(errors)].join("\n      "),
  );
} catch (error) {
  check("The check ran to the end", false, error.stack);
  if (shots && page)
    await page.screenshot({ path: join(shots, "stopped.png") }).catch(() => {});
} finally {
  await browser?.close();
  for (const { server } of servers) server.close();
  rmSync(work, { recursive: true, force: true });
  rmSync(join(app, folder), { recursive: true, force: true });
}
process.exit(results.every(Boolean) ? 0 : 1);
