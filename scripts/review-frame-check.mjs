/* global addEventListener, document, fetch, window */
// Checks the script inside the previews of "design-kit review" in a real app:
//
//   node scripts/review-frame-check.mjs <app directory> <folder for the test component>
//     [--screenshots <folder>]
//
// The app needs Storybook and this build of the kit. The script writes a test
// component, starts Storybook on free ports, and acts as the studio from another
// port. It takes a screenshot of every open page only when a check fails.
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
import { refuseExisting } from "./refuse-existing.mjs";

const app = resolve(process.argv[2]);
const folder = process.argv[3];
const flag = process.argv.indexOf("--screenshots");
const shots = flag === -1 ? null : resolve(process.argv[flag + 1]);
const file = `${folder}/spike.tsx`;
refuseExisting(
  [
    ...["spike.tsx", "spike.stories.tsx", "spike-word", "spike-word.ts"],
    ...["spike-other.tsx", "spike-other.stories.tsx"],
  ].map((name) => join(app, folder, name)),
);
mkdirSync(join(app, folder), { recursive: true });
const component = `import { useState } from "react";
import { createPortal } from "react-dom";

function Heading({ children }: { children: string }) {
  return <h2 data-line="5">{children}</h2>;
}
export function EventRow() {
  const [count, setCount] = useState(0);
  return (
    <section style={{ padding: 20 }}>
      <Heading>Hack night</Heading>
      <ul>
        {["One", "Two"].map((name) => (
          <li key={name}>{name}</li>
        ))}
      </ul>
      <button type="button" onClick={() => setCount(count + 1)}>
        Clicked {count}
      </button>
      {createPortal(<p role="note">In a portal</p>, document.body)}
    </section>
  );
}
export function Faint() {
  return <p style={{ color: "#ccc", background: "#fff", width: 900 }}>Hard to read</p>;
}
`;
writeFileSync(join(app, file), component);
const stories = join(app, `${folder}/spike.stories.tsx`);
writeFileSync(
  stories,
  `import { EventRow, Faint } from "./spike";
export default { title: "Spike", tags: ["proposed"] };
export const Row = { render: () => <EventRow /> };
export const LowContrast = { render: () => <Faint /> };
export const NoAxe = {
  render: () => <Faint />,
  globals: { a11y: { manual: true } },
};
`,
);
// Another component, with a word from a file of its own.
const neighborFiles = {
  "spike-word/index.ts": 'export const word = "Neighbor";\n',
  "spike-other.tsx": `import { word } from "./spike-word";
export function Other() {
  return <p className="p-2">{word}</p>;
}
`,
  "spike-other.stories.tsx": `import { Other } from "./spike-other";
export default { title: "Spike other" };
export const Word = { render: () => <Other /> };
`,
};
const neighborPath = (name) => join(app, folder, name);
mkdirSync(neighborPath("spike-word"));
for (const [name, text] of Object.entries(neighborFiles))
  writeFileSync(neighborPath(name), text);
const lineOf = (text, source = component) =>
  source.slice(0, source.indexOf(text)).split("\n").length;

const results = [];
function check(name, ok, detail = "") {
  results.push(ok);
  console.log(`${ok ? "pass" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}

/** An interrupted check must not leave Storybook behind. */
const running = new Set();
function stopAll() {
  for (const { pid } of running)
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // It has ended.
    }
}
for (const name of ["SIGINT", "SIGTERM"])
  process.once(name, () => {
    stopAll();
    process.exit(1);
  });

async function host() {
  const server = createServer((_, response) => {
    response.setHeader("content-type", "text/html");
    response.end("<!doctype html><body style='margin:0'></body>");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}
/** As `design-kit review` does, this starts Storybook again when the addon asks. */
const RESTART_EXIT_CODE = 86;
async function storybook(port, origin, more = {}) {
  let restarts = 0;
  let current = await startStorybook(port, origin, more);
  let isStopped = false;
  function follow({ child }) {
    child.once("exit", (code) => {
      if (isStopped || code !== RESTART_EXIT_CODE) return;
      current = startStorybook(port, origin, more).then((next) => {
        restarts += 1;
        current = next;
        follow(next);
        return next;
      });
      current.catch((error) => check("Storybook starts again", false, error));
    });
  }
  follow(current);
  return {
    url: current.url,
    restarts: () => restarts,
    /** Waits until it has started again after `before` restarts. */
    async restarted(before) {
      for (let i = 0; restarts <= before; i += 1) {
        if (i === 600) throw new Error("Storybook did not start again.");
        await sleep(100);
      }
    },
    async stop() {
      isStopped = true;
      await (await current).stop();
    },
  };
}
async function startStorybook(port, origin, more) {
  const env = { ...process.env, STORYBOOK_DISABLE_TELEMETRY: "1", ...more };
  if (origin) env.DESIGN_KIT_REVIEW_ORIGIN = origin;
  const child = spawn(
    process.execPath,
    [
      "node_modules/storybook/dist/bin/dispatcher.js",
      ...["dev", "--ci", "--exact-port", "--host", "127.0.0.1", "-p", port],
    ],
    { cwd: app, env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  running.add(child);
  child.once("exit", () => running.delete(child));
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (text) => (output += text));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 200; i += 1) {
    if (child.exitCode !== null) throw new Error(output);
    if ((await fetch(url + "/index.json").catch(() => null))?.ok)
      return {
        ...{ url, child },
        async stop() {
          process.kill(-child.pid, "SIGKILL");
          await once(child, "exit");
        },
      };
    await sleep(250);
  }
  throw new Error(`Storybook did not start.\n${output}`);
}

const studio = await host();
const stranger = await host();
async function freePort() {
  const { server, origin } = await host();
  server.close();
  await once(server, "close");
  return new URL(origin).port;
}
const ports = [await freePort(), await freePort(), await freePort()];
const browser = await chromium.launch();
try {
  const [linked, plain] = await Promise.all([
    storybook(ports[0], studio.origin),
    storybook(ports[1]).catch((error) => error),
  ]);

  async function open(origin, url, story, { scale = 1, width = 700 } = {}) {
    const page = await browser.newPage({
      viewport: { width: 1300, height: 900 },
    });
    page.setDefaultTimeout(30_000);
    await page.goto(origin);
    await page.evaluate(
      ({ src, scale, width }) => {
        window.messages = [];
        window.events = [];
        addEventListener("message", (event) => {
          if (event.data?.channel === "design-kit-review") {
            window.messages.push(event.data);
            return;
          }
          let data = event.data;
          try {
            if (typeof data === "string") data = JSON.parse(data);
          } catch {
            return;
          }
          if (data?.event) window.events.push(data.event);
        });
        const frame = document.createElement("iframe");
        frame.id = "frame";
        frame.style.cssText = `width:${width}px;height:600px;border:0;transform-origin:0 0;transform:scale(${scale})`;
        frame.src = src;
        document.body.append(frame);
      },
      { src: `${url}/iframe.html?viewMode=story&id=${story}`, scale, width },
    );
    const frame = page.frameLocator("#frame");
    const send = (message) =>
      page.evaluate(
        (message) =>
          document
            .getElementById("frame")
            .contentWindow.postMessage(
              { channel: "design-kit-review", ...message },
              "*",
            ),
        message,
      );
    const next = async (type, act) => {
      const from = await page.evaluate(() => window.messages.length);
      await act();
      const handle = await page.waitForFunction(
        ({ type, from }) =>
          window.messages.slice(from).findLast((m) => m.type === type),
        { type, from },
      );
      return handle.jsonValue();
    };
    return { page, frame, send, next };
  }

  // On a first start Vite reloads the page when it finds new dependencies. A
  // reloaded page cannot find its studio. The studio then opens a new frame,
  // and this page does not.
  const first = await open(studio.origin, linked.url, "spike--row");
  await first.frame.getByText("Hack night").waitFor();
  await first.page.waitForLoadState("networkidle");
  await first.page.close();

  const row = await open(studio.origin, linked.url, "spike--row", {
    scale: 0.5,
  });
  await row.frame.getByText("Hack night").waitFor();
  const count = row.frame.getByRole("button", { name: /Clicked/ });
  await row.page.waitForFunction(() =>
    window.messages.some((m) => m.type === "ready"),
  );
  check("The frame reports to the studio on another port", true);

  await row.send({ type: "inspect", active: true });
  await sleep(100);
  const pick = async (locator) =>
    (await row.next("pick", () => locator.click())).element;
  const heading = await pick(row.frame.getByText("Hack night"));
  console.log("      raw sources:", JSON.stringify(heading.sources));
  const at = (element, name, line) =>
    element.sources.some(
      (s) => s.file?.endsWith(file) && s.component === name && s.line === line,
    );
  check(
    "Component names and lines, in a scaled frame",
    heading.name === "h2" &&
      at(heading, "Heading", lineOf("<h2")) &&
      at(heading, "EventRow", lineOf("<Heading>")),
  );
  const second = await pick(row.frame.getByText("Two"));
  check(
    "A repeated element has its own path",
    (await row.frame.locator(second.path).count()) === 1 &&
      (await row.frame.locator(second.path).innerText()) === "Two",
    second.path,
  );
  const note = await pick(row.frame.getByRole("note"));
  check("An element in a portal", at(note, "EventRow", lineOf("<p role")));
  await pick(count);
  check(
    "Inspect keeps the click from the app",
    (await count.innerText()) === "Clicked 0",
  );
  await row.send({ type: "inspect", active: false });
  await count.click();
  check(
    "The app works with Inspect off",
    (await count.innerText()) === "Clicked 1",
  );

  // The pin must match the element's real place after its frame changes size.
  const before = await row.next("pins", () =>
    row.send({ type: "track", pins: [{ id: "a", path: second.path }] }),
  );
  const moved = await row.next("pins", () =>
    row.frame
      .locator("section")
      .evaluate((node) => (node.style.paddingTop = "90px")),
  );
  const box = await row.frame.locator(second.path).boundingBox();
  check(
    "A pin follows its element",
    moved.pins[0].rect.y - before.pins[0].rect.y === 70 &&
      Math.abs(moved.pins[0].rect.y * 0.5 - box.y) < 1,
  );

  // Move the code down two lines. The reported line must move too.
  const later = `// one\n// two\n${component}`;
  writeFileSync(join(app, file), later);
  await sleep(2500);
  check(
    "Storybook reports a hot update",
    await row.page.evaluate(() =>
      window.events.some(({ type }) => type === "storyHotUpdated"),
    ),
  );
  await row.send({ type: "inspect", active: true });
  await sleep(100);
  const edited = await pick(row.frame.getByText("Hack night"));
  check(
    "Lines are right after an edit with hot reload",
    at(edited, "Heading", lineOf("<h2", later)),
    JSON.stringify(edited.sources[0]),
  );
  writeFileSync(join(app, file), component);
  await row.send({ type: "inspect", active: false });

  // An edit makes only those pages old that have loaded the file.
  const updates = ({ page }) =>
    page.evaluate(
      () => window.messages.filter(({ type }) => type === "updated").length,
    );
  const neighbor = await open(studio.origin, linked.url, "spike-other--word");
  await neighbor.frame.getByText("Neighbor").waitFor();
  await sleep(2500);
  const own = await updates(row);
  const counts = [];
  for (const [name, text] of [
    ["spike-word/index.ts", 'export const word = "Next door";\n'],
    ["spike-other.tsx", `${neighborFiles["spike-other.tsx"]}// One\n`],
    [
      "spike-other.stories.tsx",
      `${neighborFiles["spike-other.stories.tsx"]}// One\n`,
    ],
  ]) {
    writeFileSync(neighborPath(name), text);
    await sleep(1500);
    counts.push(await updates(neighbor));
  }
  check(
    "An edit is reported to the pages that have loaded the file",
    own === 2 && counts.join() === "1,2,3" && (await updates(row)) === own,
    `${own} for its own two, ${counts.join()} for the neighbor`,
  );

  // A new file takes over the import of a file that does not change.
  const takeOver = neighborPath("spike-word.ts");
  const wordOf = async ({ frame }) =>
    (await frame.locator(".p-2").innerText()).trim();
  /** A page that finds such a file itself waits for the next Storybook. */
  const openWord = async (app) => {
    for (;;) {
      const before = app.restarts();
      const opened = await open(studio.origin, app.url, "spike-other--word");
      const shown = opened.frame.locator(".p-2").waitFor();
      const isShown = await Promise.race([
        shown.then(() => true),
        app.restarted(before).then(() => false),
      ]);
      shown.catch(() => {});
      if (isShown) return opened;
      await opened.page.close();
    }
  };
  writeFileSync(takeOver, 'export const word = "Taken over";\n');
  await linked.restarted(0);
  const taken = await openWord(linked);
  const takenWord = await wordOf(taken);
  rmSync(takeOver);
  await linked.restarted(1);
  const givenBack = await openWord(linked);
  // The studio opens each page again after a restart.
  const rowAgain = await open(studio.origin, linked.url, "spike--row");
  await rowAgain.frame.getByText("Hack night").waitFor();
  await sleep(1500);
  const givenWord = await wordOf(givenBack);
  check(
    "A new page follows a file that takes over an import, and its removal",
    takenWord === "Taken over" && givenWord === "Next door",
    `${takenWord}, then ${givenWord}`,
  );
  // Some editors save a file under another name first.
  const saved = `${join(app, file)}.new`;
  writeFileSync(saved, component);
  renameSync(saved, join(app, file));
  await sleep(1500);
  check(
    "Files that a page did not load leave it alone",
    (await updates(givenBack)) === 0 && (await updates(rowAgain)) === 1,
    `${await updates(givenBack)} and ${await updates(rowAgain)} updates`,
  );
  check(
    "Each of the two files starts Storybook again once",
    linked.restarts() === 2,
    `${linked.restarts()} times`,
  );
  for (const { page } of [neighbor, taken, givenBack, rowAgain])
    await page.close();

  const axe = async (story) => {
    const { page, send, next } = await open(studio.origin, linked.url, story, {
      width: 375,
    });
    const event = await page.waitForFunction(() =>
      window.events.find((e) => e.type === "storyFinished"),
    );
    const { reporters } = (await event.jsonValue()).args[0];
    const report = reporters?.find((r) => r.type === "a11y");
    await page.waitForFunction(() =>
      window.messages.some((m) => m.type === "ready"),
    );
    const { overflow } = await next("measured", () =>
      send({ type: "measure" }),
    );
    const globals = await page.evaluate(
      () =>
        window.events.findLast(({ type }) => type === "globalsUpdated").args[0],
    );
    return { report, overflow, globals };
  };
  const [good, bad, off] = await Promise.all([
    axe("spike--row"),
    axe("spike--low-contrast"),
    axe("spike--no-axe"),
  ]);
  check(
    "Storybook says whether axe is installed, and whether a story turned it off",
    Object.hasOwn(good.globals.globals, "a11y") &&
      good.globals.userGlobals.a11y.manual === false &&
      off.globals.storyGlobals.a11y.manual === true &&
      off.report === undefined,
    JSON.stringify(off.globals.storyGlobals),
  );
  check(
    "Storybook sends axe results to the studio",
    Boolean(good.report?.result) &&
      Boolean(
        bad.report?.result?.violations.some((v) => v.id === "color-contrast"),
      ),
    JSON.stringify({
      good: good.report?.status,
      bad: bad.report?.status,
      rules: bad.report?.result?.violations.map((v) => v.id),
    }),
  );
  check(
    "Overflow at the real width",
    good.overflow === 0 && bad.overflow > 400,
    `${good.overflow} and ${bad.overflow} px`,
  );

  // A page on any other port gets nothing, even if it asks.
  const other = await open(stranger.origin, linked.url, "spike--row");
  await other.frame.getByText("Hack night").waitFor();
  await sleep(1500);
  await other.send({ type: "inspect", active: true });
  await sleep(200);
  await other.frame.getByRole("button", { name: /Clicked/ }).click();
  await sleep(300);
  check(
    "Another origin gets no answer",
    (await other.page.evaluate(() => window.messages.length)) === 0 &&
      (await other.frame.getByRole("button", { name: "Clicked 1" }).count()) ===
        1,
  );
  if (plain.url) {
    const html = await (await fetch(plain.url + "/iframe.html")).text();
    check(
      "No script without the variable",
      !html.includes("design-kit-review"),
    );
  } else
    check(
      "Storybook without the variable starts",
      false,
      plain.message.slice(0, 300),
    );

  // A watcher that looks only every 8 seconds. The two Storybooks have the same
  // cache folder, so they cannot run at once.
  await linked.stop();
  const late = await storybook(ports[2], studio.origin, {
    CHOKIDAR_USEPOLLING: "1",
    CHOKIDAR_INTERVAL: "8000",
  });
  const words = [await wordOf(await openWord(late))];
  await sleep(1500);
  writeFileSync(takeOver, 'export const word = "Taken over";\n');
  words.push(await wordOf(await openWord(late)));
  rmSync(takeOver);
  words.push(await wordOf(await openWord(late)));
  const early = await open(studio.origin, late.url, "spike--row");
  await early.frame.getByText("Hack night").waitFor();
  await sleep(1500);
  // The watcher sees this edit at some point, and looks again 8 seconds later.
  // So it does not look during the next edit.
  writeFileSync(join(app, file), component.replace("Hack night", "Next night"));
  await early.frame.getByText("Next night").waitFor({ timeout: 20_000 });
  await sleep(300);
  const known = await updates(early);
  writeFileSync(join(app, file), component.replace("Hack night", "Late night"));
  const after = await open(studio.origin, late.url, "spike--row");
  // The new page waits for the watcher, so the old one still has the old code.
  const oldTitle = await early.frame.getByRole("heading").innerText();
  const title = await after.frame.getByRole("heading").innerText();
  await early.page.waitForFunction(
    (known) =>
      window.messages.filter(({ type }) => type === "updated").length > known,
    known,
  );
  // The hot update came before the new page opened, so it gets none.
  await sleep(1500);
  check(
    "A new page has the new code before Vite's watcher sees the edit",
    title === "Late night" && oldTitle === "Next night",
    `${title}, while the old page has ${oldTitle}`,
  );
  check(
    "A new page follows an added and a deleted file before Vite sees them",
    words.join() === "Next door,Taken over,Next door",
    words.join(),
  );
  check(
    "The late hot update makes only the old page old",
    (await updates(after)) === 0,
  );
} catch (error) {
  check("The check ran to the end", false, error.stack);
} finally {
  if (shots && !results.every(Boolean)) {
    mkdirSync(shots, { recursive: true });
    const pages = browser.contexts().flatMap((context) => context.pages());
    for (const [index, page] of pages.entries())
      await page
        .screenshot({ path: join(shots, `page-${index + 1}.png`) })
        .catch(() => {});
  }
  await browser.close();
  stopAll();
  studio.server.close();
  stranger.server.close();
  rmSync(join(app, file));
  rmSync(stories);
  rmSync(neighborPath("spike-word.ts"), { force: true });
  for (const name of Object.keys(neighborFiles)) rmSync(neighborPath(name));
  rmdirSync(neighborPath("spike-word"));
}
process.exit(results.every(Boolean) ? 0 : 1);
