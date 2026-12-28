import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createSiteProcess,
  type SiteProcess,
} from "../../src/review/site-process";

/** Stands in for the program that runs the app's Vite. */
const PROGRAM = `import { spawn } from "node:child_process";
import { createServer } from "node:http";
const { port, appDir, remoteBindings } = JSON.parse(process.argv[2]);
if (appDir.endsWith("broken")) {
  console.error("The config has an error.");
  process.exit(1);
}
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
createServer((request, response) => {
  if (request.url === "/helper") return response.end(String(helper.pid));
  if (request.url === "/remote") return response.end(String(remoteBindings));
  response.end(process.env.FROM_THE_COMMAND);
  if (request.url === "/crash") process.exit(1);
}).listen(port, "127.0.0.1");
`;

let dir: string;
let site: SiteProcess;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "design-kit-site-"));
  writeFileSync(join(dir, "program.mjs"), PROGRAM);
  process.env.FROM_THE_COMMAND = "yes";
});
afterEach(async () => {
  await site.close();
  delete process.env.FROM_THE_COMMAND;
  rmSync(dir, { recursive: true, maxRetries: 5 });
});

const create = async (
  appDir = dir,
  options: { allowsRemoteBindings?: () => boolean } = {},
) => {
  site = await createSiteProcess({
    ...options,
    ...{ appDir, studioOrigin: "http://127.0.0.1:4400" },
    program: join(dir, "program.mjs"),
    script: join(dir, "script.js"),
  });
  return site;
};
async function settled() {
  while (site.state().status === "starting")
    await new Promise((resolve) => setTimeout(resolve, 20));
  return site.state();
}
function isRunning(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}
function isFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

it("starts only when it is asked, on the port that it kept", async () => {
  const { origin } = await create();
  const port = Number(new URL(origin).port);
  expect(site.state()).toEqual({ status: "off", origin: null, error: null });
  expect(await isFree(port)).toBe(false);
  site.start();
  site.start();
  expect(site.state().status).toBe("starting");
  expect(await settled()).toEqual({ status: "ready", origin, error: null });
  // The app needs the same environment as the command.
  expect(await (await fetch(origin)).text()).toBe("yes");

  await site.stop();
  expect(site.state().status).toBe("off");
  expect(await isFree(port)).toBe(false);
  site.start();
  expect((await settled()).origin).toBe(origin);
  await site.close();
  expect(await isFree(port)).toBe(true);
});

it("shows the last output of a server that failed, and starts again", async () => {
  mkdirSync(join(dir, "broken"));
  await create(join(dir, "broken"));
  site.start();
  expect(await settled()).toMatchObject({
    ...{ status: "failed", origin: null },
    error: expect.stringContaining("The config has an error."),
  });
  site.start();
  expect(site.state()).toMatchObject({ status: "starting", error: null });
});

it("allows remote bindings only when the project does, and asks at each start", async () => {
  const answers = [false, true];
  const { origin } = await create(dir, {
    allowsRemoteBindings() {
      const answer = answers.shift();
      if (answer === undefined) throw new Error("The config is not valid.");
      return answer;
    },
  });
  for (const answer of ["false", "true"]) {
    site.start();
    await settled();
    expect(await (await fetch(`${origin}/remote`)).text()).toBe(answer);
    await site.stop();
  }
  site.start();
  expect(await settled()).toMatchObject({
    ...{ status: "failed", error: "The config is not valid." },
  });
});

it("notices a server that stops by itself, and ends what it started", async () => {
  const { origin } = await create();
  site.start();
  await settled();
  const helper = Number(await (await fetch(`${origin}/helper`)).text());
  expect(isRunning(helper)).toBe(true);
  await fetch(`${origin}/crash`).then(
    (response) => response.text(),
    () => {},
  );
  while (site.state().status === "ready")
    await new Promise((resolve) => setTimeout(resolve, 20));
  expect(site.state().status).toBe("failed");
  await vi.waitFor(() => expect(isRunning(helper)).toBe(false));
});
