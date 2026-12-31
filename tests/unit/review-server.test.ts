import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DesignKitConfig } from "../../src/core/config";
import type { AppFiles } from "../../src/review/book";
import type { ReviewState } from "../../src/review/contract";
import { PREVIEW_FILES_PATH } from "../../src/review/frame-messages";
import { type ReviewServer, startReviewServer } from "../../src/review/server";
import { readSettings } from "../../src/review/settings";
import { REVIEW_PROPS_PATH } from "../../src/storybook/review-settings";

/** The page of the button has not said what it loaded. */
let isPageSilent = false;
const index = {
  entries: {
    "ui-button--default": {
      id: "ui-button--default",
      type: "story",
      title: "ui/Button",
      name: "Default",
      importPath: "./src/ui/button.stories.tsx",
      tags: ["proposed"],
    },
  },
};
const config: DesignKitConfig = {
  schemaVersion: 1,
  kitVersion: "0.4.1",
  framework: "vite",
  colorSchemes: ["dark"],
  paths: {
    draft: "src/draft",
    ui: "src/ui",
    components: "src/components",
    routes: "src/routes",
    hooks: "src/hooks",
    theme: "src/app.css",
    foundations: "src/design",
  },
};
let app: string;
let assets: string;
let server: ReviewServer;
let storybook: Server;
let broken = false;
let cookie = "";

/** The routes do not depend on how the app's files are read. */
const files: AppFiles = {
  createSourceReader: () => ({
    read: (items) =>
      Promise.resolve(
        Object.fromEntries(
          items.map(({ id, file }) => [
            id,
            {
              files: { [file]: readFileSync(join(app, file), "utf8") },
              uses: [],
            },
          ]),
        ),
      ),
  }),
  readApprovals: () =>
    Promise.resolve({
      ...{ approvals: {}, promoted: [], contents: new Map() },
      ...{ unread: [], problems: [] },
    }),
  planApproval: (_, { id }) =>
    Promise.resolve({
      files: [{ path: `design-approvals/${id}.json`, change: "create" }],
      problem: null,
    }),
  runApproval: () => Promise.resolve({ ok: false, error: "Not in this test." }),
  planWithdrawal: () => Promise.reject(new Error("It must not run.")),
  removeApproval: () => Promise.resolve(null),
};
const options = (port: number) => ({
  port,
  assets,
  appDir: app,
  config,
  project: { name: "app" },
  siteProgram: join(assets, "site.mjs"),
  files,
  runCommand: () => ({ status: 0, signal: null, stdout: "Ada\n", stderr: "" }),
});

beforeAll(async () => {
  assets = mkdtempSync(join(tmpdir(), "design-kit-review-"));
  app = mkdtempSync(join(tmpdir(), "design-kit-app-"));
  writeFileSync(join(app, "design-kit.json"), JSON.stringify(config));
  mkdirSync(join(app, "src/ui"), { recursive: true });
  writeFileSync(join(app, "src/ui/button.stories.tsx"), "export default {};");
  writeFileSync(join(assets, "studio.js"), "// studio");
  writeFileSync(join(assets, "secret.txt"), "secret");
  writeFileSync(
    join(assets, "site.mjs"),
    'import { createServer } from "node:http"; createServer((_, r) => r.end("page")).listen(JSON.parse(process.argv[2]).port, "127.0.0.1");',
  );
  mkdirSync(join(app, "src/routes"), { recursive: true });
  writeFileSync(
    join(app, "src/routes/events.$id.tsx"),
    'import { Button } from "../ui/button"; export const Route = createFileRoute("/events/$id")({ component: Button });',
  );
  writeFileSync(join(app, "src/ui/button.tsx"), "export const Button = 1;");
  storybook = createServer((incoming, response) => {
    if (broken) {
      response.statusCode = 500;
      response.end("Two stories have the same id.");
    } else if (incoming.url === "/index.json")
      response.end(JSON.stringify(index));
    else if (incoming.url === `${REVIEW_PROPS_PATH}?id=ui-button%26x`)
      response.end('{"argTypes":{}}');
    else if (incoming.url === PREVIEW_FILES_PATH)
      response.end(
        JSON.stringify({
          ...{ events: [], extensions: [] },
          files: isPageSilent
            ? []
            : [
                {
                  file: join(app, "src/ui/button.stories.tsx"),
                  stories: ["ui-button--default"],
                },
              ],
        }),
      );
    else response.end("not json");
  });
  await new Promise<void>((done) => storybook.listen(0, "127.0.0.1", done));
  server = await startReviewServer(options(0));
});
afterAll(async () => {
  await server.close();
  storybook.close();
  rmSync(assets, { recursive: true });
  rmSync(app, { recursive: true, maxRetries: 5 });
});

const get = (path: string, headers: Record<string, string> = { cookie }) =>
  fetch(server.origin + path, { headers, redirect: "manual" });

const studio = () => ({ cookie, origin: server.origin });
const post = (action: unknown, headers: Record<string, string> = {}) =>
  fetch(`${server.origin}/_design-kit/review`, {
    method: "POST",
    headers: { ...studio(), "content-type": "application/json", ...headers },
    body: JSON.stringify(action),
  });

/** fetch cannot send another Host header. */
function statusForHost(host: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    request(server.origin, { headers: { host, cookie } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    })
      .on("error", reject)
      .end();
  });
}

describe("the review server", () => {
  it("shows nothing private without the private link", async () => {
    const wrong = `design_kit_review_${new URL(server.origin).port}=wrong`;
    const visitors: Record<string, string>[] = [{}, { cookie: wrong }];
    for (const headers of visitors) {
      for (const path of [
        ...["project", "review", "review/approval", "review/withdrawal"],
        "props",
        ...["settings", "settings/reopened", "site", "storybook"],
      ]) {
        const closed = await get(`/_design-kit/${path}`, headers);
        expect(closed.status).toBe(401);
        expect(await closed.json()).toEqual({
          error: expect.stringMatching(/^Open the private link first\./),
        });
      }
      // The page loads, and shows that sentence.
      for (const path of ["/", "/library/ui-button", "/assets/studio.js"])
        expect((await get(path, headers)).status).toBe(200);
    }
    expect((await get("/open/wrong", {})).status).toBe(401);
  });
  it("signs in and goes to the page that was asked for", async () => {
    const path = new URL(server.url).pathname;
    const response = await get(`${path}/library/ui-button?screen=phone`, {});
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "/library/ui-button?screen=phone",
    );
    const set = response.headers.get("set-cookie") ?? "";
    expect(set).toContain("HttpOnly");
    expect(set).toContain("SameSite=Lax");
    // A cookie has no port, so only its path keeps it from Storybook.
    expect(set).toMatch(/; Path=\/_design-kit\/$/);
    expect(REVIEW_PROPS_PATH.startsWith("/_design-kit/")).toBe(false);
    cookie = set.split(";")[0]!;
  });
  it("never sends the browser to another site", async () => {
    const path = new URL(server.url).pathname;
    const response = await get(`${path}//example.com/library/`, {});
    expect(response.headers.get("location")).toBe("/");
  });
  it("answers only its own name, and only GET", async () => {
    expect(await statusForHost("example.com")).toBe(403);
    expect(await statusForHost(new URL(server.origin).host)).toBe(200);
    const post = await fetch(server.origin, {
      method: "POST",
      headers: { cookie },
    });
    expect(post.status).toBe(405);
  });
  it("waits for Storybook", async () => {
    expect((await get("/_design-kit/project")).status).toBe(503);
    const address = storybook.address();
    if (typeof address !== "object" || !address) throw new Error("No port");
    server.setStorybook(`http://127.0.0.1:${address.port}`);
  });
  it("serves the page for every studio address", async () => {
    for (const path of ["/", "/library/ui-button?story=a"]) {
      const response = await get(path);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("/assets/studio.js");
      expect(response.headers.get("content-security-policy")).toContain(
        "frame-src http://127.0.0.1:",
      );
    }
  });
  it("serves the two studio files and nothing else from the folder", async () => {
    expect(await (await get("/assets/studio.js")).text()).toBe("// studio");
    for (const path of [
      "/assets/secret.txt",
      "/assets/..%2Fpackage.json",
      "/x",
    ])
      expect((await get(path)).status).toBe(404);
  });
  it("says what never changes, and passes on the prop types", async () => {
    expect(await (await get("/_design-kit/project")).json()).toEqual({
      name: "app",
      storybook: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
      mcpCommand: "npx --no -- design-kit mcp",
    });
    // The id is one value, so it cannot add a parameter.
    const props = await get("/_design-kit/props?id=ui-button%26x");
    expect(await props.json()).toEqual({ argTypes: {} });
    expect((await get("/_design-kit/props?id=ui-button")).status).toBe(502);
  });
  it("gives no error for the prop types of an item that is gone", async () => {
    // The studio can ask for an item that left the app during a restart.
    const props = await get("/_design-kit/props?id=ui-gone");
    expect(props.status).toBe(200);
    expect(await props.json()).toEqual({ argTypes: {} });
  });
  it("gives the review, and nothing when it did not change", async () => {
    const response = await get("/_design-kit/review");
    expect(response.status).toBe(200);
    const state = (await response.json()) as ReviewState;
    expect(state).toMatchObject({
      reviewer: "Ada",
      project: {
        colorSchemes: ["dark"],
        devices: { phone: { width: 375, height: 812 } },
        items: [{ id: "ui-button", group: "UI components" }],
      },
      items: { "ui-button": { status: "ready" } },
      problems: [],
    });
    const same = await get(`/_design-kit/review?revision=${state.revision}`);
    expect([same.status, await same.text()]).toEqual([204, ""]);
    writeFileSync(join(app, "src/ui/button.stories.tsx"), "export default 1;");
    const next = await get(`/_design-kit/review?revision=${state.revision}`);
    expect(((await next.json()) as ReviewState).revision).toBeGreaterThan(
      state.revision,
    );
  });
  it("runs an action from the studio", async () => {
    const before = (await (
      await get("/_design-kit/review")
    ).json()) as ReviewState;
    const action = {
      type: "mark-variations",
      item: "ui-button",
      source: before.items["ui-button"]?.source,
      variations: ["default/phone/dark"],
      isApproved: true,
    };
    const run = { "x-design-kit-run": "0" };
    const response = await post(action, run);
    expect(response.status).toBe(200);
    const result = (await response.json()) as {
      ok: boolean;
      state: ReviewState;
    };
    expect(result.ok).toBe(true);
    expect(
      result.state.items["ui-button"]?.variations
        .filter(({ isApproved }) => isApproved)
        .map(({ key }) => key),
    ).toEqual(["default/phone/dark"]);
    // A refusal by the rules is an answer, not an HTTP error.
    const refused = await post({ ...action, item: "x" }, run);
    expect(refused.status).toBe(200);
    expect(await refused.json()).toMatchObject({
      ok: false,
      error: 'There is no item "x".',
      state: { reviewer: "Ada" },
    });
  });
  it("counts nothing from a preview of the Storybook before a restart", async () => {
    const state = async () => {
      const response = await get("/_design-kit/review");
      return (await response.json()) as ReviewState;
    };
    const run = async () => (await get("/_design-kit/storybook")).json();
    const about = async () => ({
      item: "ui-button",
      source: (await state()).items["ui-button"]?.source,
    });
    const mark = {
      type: "mark-variations",
      variations: ["default/phone/dark"],
    };
    const seen = [
      { ...mark, ...(await about()), isApproved: true },
      {
        ...{ type: "report-checks", ...(await about()) },
        results: [{ variation: "default/phone/dark", issues: [] }],
      },
      { type: "approve", ...(await about()), plan: "x" },
    ];
    const send = (action: unknown, run: string) =>
      post(action, { "x-design-kit-run": run });
    expect(await run()).toEqual({ run: 0, isStarting: false });
    expect((await send(seen[0], "0")).status).toBe(200);

    const { storybook: address } = (await (
      await get("/_design-kit/project")
    ).json()) as { storybook: string };
    server.restartStorybook();
    expect(await run()).toEqual({ run: 1, isStarting: true });
    // While Storybook starts again, actions that depend on previews are refused
    // for the new run and without the header; taking back checks or marks stays allowed.
    const headerSets: Record<string, string>[] = [
      { "x-design-kit-run": "1" },
      {},
    ];
    for (const action of seen) {
      for (const headers of headerSets) {
        const refused = await post(action, headers);
        expect(refused.status).toBe(200);
        expect(await refused.json()).toEqual({
          ok: false,
          error: expect.stringMatching(/^Storybook started again/),
          isFromOldPreview: true,
        });
      }
    }
    const takeBackCheck = {
      type: "report-checks",
      ...(await about()),
      results: [
        {
          variation: "default/phone/dark",
          issues: [{ rule: "unchecked", text: "The code just changed." }],
        },
      ],
    };
    expect(await (await send(takeBackCheck, "1")).json()).toMatchObject({
      ok: true,
    });
    for (const isRunning of [false, true]) {
      if (isRunning) server.setStorybook(address);
      for (const action of seen) {
        const refused = await send(action, "0");
        expect(refused.status).toBe(200);
        expect(await refused.json()).toEqual({
          ok: false,
          error: expect.stringMatching(/^Storybook started again/),
          isFromOldPreview: true,
        });
      }
      // The rest of the review goes on. Taking back is always safe.
      expect((await state()).items["ui-button"]).toBeDefined();
      const back = { ...mark, ...(await about()), isApproved: false };
      expect((await send(back, "0")).status).toBe(200);
    }
    expect(await run()).toEqual({ run: 1, isStarting: false });
    const again = { ...mark, ...(await about()), isApproved: true };
    expect((await send(again, "1")).status).toBe(200);
  });
  it("refuses an action from another page or without the cookie", async () => {
    const action = { type: "send-feedback", comments: [], changes: [] };
    expect((await post(action)).status).toBe(200);
    expect((await post(action, { cookie: "" })).status).toBe(401);
    for (const origin of ["http://127.0.0.1:1", "null", ""])
      expect((await post(action, { origin })).status).toBe(403);
    expect((await post(action, { "content-type": "text/plain" })).status).toBe(
      415,
    );
    expect(
      (
        await post(action, {
          "content-type": "application/json; charset=utf-8",
        })
      ).status,
    ).toBe(200);
    for (const method of ["PUT", "DELETE"])
      expect(
        (
          await fetch(`${server.origin}/_design-kit/review`, {
            method,
            headers: { cookie, origin: server.origin },
          })
        ).status,
      ).toBe(405);
  });
  it("refuses a body that is too large or is no action", async () => {
    const large = await post({ type: "x".repeat(1024 * 1024) });
    expect(large.status).toBe(413);
    expect(await large.json()).toEqual({
      error: "The action must be smaller than 1 MB.",
    });
    const almost = await post({ type: "x".repeat(1024 * 1024 - 100) });
    expect(almost.status).toBe(400);
    const broken = await fetch(`${server.origin}/_design-kit/review`, {
      method: "POST",
      headers: { ...studio(), "content-type": "application/json" },
      body: "{",
    });
    expect(broken.status).toBe(400);
    const wrong = await post({ type: "approve", item: 4 });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toEqual({ error: '"item" must be an id.' });
  });
  it("shows what an approval would do", async () => {
    expect(
      await (await get("/_design-kit/review/approval?item=ui-button")).json(),
    ).toEqual({
      files: [{ path: "design-approvals/ui-button.json", change: "create" }],
      problem: null,
      version: expect.stringMatching(/./),
    });
    expect((await get("/_design-kit/review/approval?item=x")).status).toBe(404);
    expect((await get("/_design-kit/review/approval")).status).toBe(404);
  });
  it("shows what a withdrawal would do", async () => {
    const path = "/_design-kit/review/withdrawal";
    expect(await (await get(`${path}?item=ui-button`)).json()).toEqual({
      files: [],
      problem: expect.stringContaining("has no approval to withdraw"),
      version: "",
    });
    expect((await get(`${path}?item=x`)).status).toBe(404);
    expect((await get(path)).status).toBe(404);
  });
  describe("the settings", () => {
    const read = async () => {
      const response = await get("/_design-kit/settings");
      const file = readSettings(app);
      expect(await response.json()).toEqual(file);
      return file;
    };
    const send = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${server.origin}/_design-kit/settings`, {
        method: "POST",
        headers: {
          ...studio(),
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });
    const text = () => readFileSync(join(app, "design-kit.json"), "utf8");
    const sizes = { phone: { width: 402, height: 874 } };

    it("can only be read and saved by the browser of the reviewer", async () => {
      const before = text();
      const { version } = await read();
      const body = { version, changes: { sizes } };
      const agent = { authorization: `Bearer ${server.agentToken}` };
      expect((await send(body, { cookie: "" })).status).toBe(401);
      expect((await send(body, { cookie: "", ...agent })).status).toBe(401);
      expect((await get("/_design-kit/settings", agent)).status).toBe(401);
      for (const origin of ["http://127.0.0.1:1", "null", ""])
        expect((await send(body, { origin })).status).toBe(403);
      const plain = { "content-type": "text/plain" };
      expect((await send(body, plain)).status).toBe(415);
      const large = { ...body, version: "x".repeat(1024 * 1024) };
      expect((await send(large)).status).toBe(413);
      for (const wrong of [
        {},
        { version },
        { version, changes: { kitVersion: "9" } },
      ])
        expect((await send(wrong)).status).toBe(400);
      expect(text()).toBe(before);
    });
    it("apply without a restart, also while Storybook has an error", async () => {
      const { version } = await read();
      broken = true;
      const response = await send({ version, changes: { sizes } });
      broken = false;
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ kind: "saved" });
      expect(JSON.parse(text())).toEqual({
        ...config,
        review: { breakpoints: sizes },
      });
      const state = await (await get("/_design-kit/review")).json();
      expect(state).toMatchObject({ project: { devices: sizes } });
      // The page still has the version from before this save.
      const old = await send({ version, changes: { sizes: {} } });
      expect(await old.json()).toMatchObject({ kind: "changed" });
    });
    it("say how much other sizes open again", async () => {
      const ask = async (phone: string) =>
        (
          await get(
            `/_design-kit/settings/reopened?desktop=1280x800&tablet=768x1024&phone=${phone}`,
          )
        ).json();
      expect(await ask("402x874")).toEqual({
        reopened: { variations: 0, items: 0 },
      });
      expect(await ask("2x874")).toEqual({ reopened: null });
    });
  });
  describe("the site", () => {
    const read = async () => (await get("/_design-kit/site")).json();
    const send = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${server.origin}/_design-kit/site`, {
        method: "POST",
        headers: {
          ...studio(),
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });

    it("can only be started by the browser of the reviewer", async () => {
      const agent = { authorization: `Bearer ${server.agentToken}` };
      const start = { type: "start" };
      expect((await get("/_design-kit/site", agent)).status).toBe(401);
      expect((await send(start, { cookie: "", ...agent })).status).toBe(401);
      for (const origin of ["http://127.0.0.1:1", "null", ""])
        expect((await send(start, { origin })).status).toBe(403);
      expect((await send(start, { "content-type": "text/plain" })).status).toBe(
        415,
      );
      for (const wrong of [null, {}, { type: "restart" }, "start"])
        expect((await send(wrong)).status).toBe(400);
      expect(await read()).toEqual({
        ...{ status: "off", origin: null, error: null },
        pages: [
          {
            ...{ route: "/events/$id", name: "$id", path: null, item: null },
            ignoresCase: true,
            file: "src/routes/events.$id.tsx",
            uses: ["ui-button"],
          },
        ],
      });
    });

    it("shows in the frames that the page allowed before it started", async () => {
      const page = await get("/site/events/42?screen=phone");
      expect(page.status).toBe(200);
      const policy = page.headers.get("content-security-policy") ?? "";
      expect(await (await send({ type: "start" })).json()).toMatchObject({
        status: "starting",
      });
      let state: { status: string; origin: string | null };
      do state = await read();
      while (state.status === "starting");
      expect(state).toMatchObject({
        status: "ready",
        origin: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
      });
      const [, sources = ""] = /frame-src ([^;]+)/.exec(policy) ?? [];
      expect(sources.split(" ")).toContain(state.origin);
      expect(await (await send({ type: "stop" })).json()).toMatchObject({
        status: "off",
      });
    });
  });
  it("passes on Storybook's error", async () => {
    broken = true;
    const response = await get("/_design-kit/review");
    broken = false;
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining("same id"),
    });
  });
  it("rejects a port that is in use", async () => {
    const port = Number(new URL(server.origin).port);
    await expect(startReviewServer(options(port))).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
  });
  it("takes back every saved check and mark after an installed package changes", async () => {
    const storybookAddress = storybook.address();
    if (!storybookAddress || typeof storybookAddress === "string")
      throw new Error("Storybook did not listen.");
    const address = `http://127.0.0.1:${storybookAddress.port}`;
    const installed = join(app, "node_modules/dep/index.js");
    mkdirSync(join(app, "node_modules/dep"), { recursive: true });
    writeFileSync(installed, "1");
    const following = await startReviewServer({
      ...options(0),
      followPreviews: true,
    });
    try {
      const entered = await fetch(following.url, { redirect: "manual" });
      const signedIn = entered.headers.get("set-cookie")?.split(";")[0] ?? "";
      const send = async (action: object, run?: string) => {
        const answer = await fetch(`${following.origin}/_design-kit/review`, {
          method: "POST",
          headers: {
            ...{ cookie: signedIn, origin: following.origin },
            "content-type": "application/json",
            ...(run !== undefined && { "x-design-kit-run": run }),
          },
          body: JSON.stringify(action),
        });
        return answer.json();
      };
      const item = "ui-button";
      const variation = "default/phone/dark";
      const variationOf = ({ items }: ReviewState) =>
        items[item]?.variations.find(({ key }) => key === variation);
      await following.beforeStart();
      following.setStorybook(address);
      const state = await following.book.readState();
      const source = state.items[item]?.source ?? "";
      const mark = {
        ...{ type: "mark-variations", item, source, isApproved: true },
        variations: [variation],
      };
      // The studio always knows the run. Nobody can say what another one saw.
      expect(await send(mark)).toMatchObject({ isFromOldPreview: true });
      expect(await send(mark, "0")).toMatchObject({ ok: true });
      const checks = {
        ...{ type: "report-checks", item, source },
        results: [{ variation, issues: [] }],
      };
      expect(await send(checks, "0")).toMatchObject({ ok: true });
      const marked = { isApproved: true, issues: [] };
      const before = await following.book.readState();
      expect(variationOf(before)).toMatchObject(marked);

      // A restart alone changes nothing that the previews show.
      following.restartStorybook();
      await following.beforeStart();
      following.setStorybook(address);
      expect(variationOf(await following.book.readState())).toMatchObject(
        marked,
      );

      writeFileSync(installed, "2.0");
      expect(await send(mark, "1")).toMatchObject({
        ...{ ok: false, isStale: true },
        error: expect.stringContaining("node_modules/dep changed"),
      });
      following.restartStorybook();
      await following.beforeStart();
      following.setStorybook(address);
      const after = await following.book.readState();
      expect(after.items[item]?.source).toBe(source);
      expect(variationOf(after)).toMatchObject({
        isApproved: false,
        issues: null,
      });
      expect(await send(mark, "2")).toMatchObject({ ok: true });

      // Storybook ends while the click waits for the page. The page runs a check
      // again only when the answer has no state.
      isPageSilent = true;
      const late = send(checks, "2");
      await wait(300);
      following.restartStorybook();
      expect(await late).toEqual({
        ok: false,
        error: expect.stringMatching(/^Storybook started again/),
        isFromOldPreview: true,
      });
    } finally {
      isPageSilent = false;
      await following.close();
    }
  });
  it("restarts only for an item that needs a result", async () => {
    const address = storybook.address();
    if (!address || typeof address === "string")
      throw new Error("Storybook did not listen.");
    const restarts = vi.fn();
    const following = await startReviewServer({
      ...options(0),
      followPreviews: true,
      onRestart: restarts,
    });
    const entered = await fetch(following.url, { redirect: "manual" });
    const cookie = entered.headers.get("set-cookie")?.split(";")[0] ?? "";
    const item = "ui-button";
    const story = join(app, "src/ui/button.stories.tsx");
    const before = readFileSync(story, "utf8");
    const src = join(app, "src");
    const replace = (file: string, text: string) => {
      const temp = join(src, ".new-file");
      writeFileSync(temp, text);
      renameSync(temp, file);
    };
    const poll = async (shown = "") => {
      const query = new URLSearchParams({ studio: "one", item: shown });
      const response = await fetch(
        `${following.origin}/_design-kit/storybook?${query}`,
        {
          headers: { cookie },
        },
      );
      return response.json();
    };
    try {
      await following.beforeStart();
      following.setStorybook(`http://127.0.0.1:${address.port}`);
      async function send(type: "mark-variations" | "report-checks") {
        const { items } = await following.book.readState();
        const variation = "default/phone/dark";
        const answer = await fetch(`${following.origin}/_design-kit/review`, {
          method: "POST",
          headers: {
            cookie,
            origin: following.origin,
            "content-type": "application/json",
            "x-design-kit-run": "0",
          },
          body: JSON.stringify({
            ...{ item, type, source: items[item]?.source },
            ...(type === "mark-variations"
              ? { isApproved: true, variations: [variation] }
              : { results: [{ variation, issues: [] }] }),
          }),
        });
        return answer.json();
      }
      await poll(item);
      for (const version of [1, 2]) {
        replace(join(src, "card.tsx"), `export const Card = ${version};`);
        replace(join(src, "card.css"), `.card { order: ${version}; }`);
        replace(join(src, "utils.ts"), `export const util = ${version};`);
        expect(await send("mark-variations")).toMatchObject({ ok: true });
        await wait(1000);
        expect(restarts).not.toHaveBeenCalled();
        await poll(item);
      }
      await poll();
      replace(story, before + "// edited off screen");
      await wait(1600);
      expect(restarts).not.toHaveBeenCalled();
      // The studio keeps this result until the restart.
      expect(await send("report-checks")).toMatchObject({
        ok: false,
        isStale: true,
      });
      await vi.waitFor(() => expect(restarts).toHaveBeenCalledOnce(), {
        timeout: 2000,
      });
      expect(await poll(item)).toMatchObject({ run: 1, isStarting: true });
    } finally {
      await following.close();
      writeFileSync(story, before);
      for (const path of ["card.tsx", "card.css", "utils.ts"])
        rmSync(join(src, path), { force: true });
    }
  }, 10_000);
});
