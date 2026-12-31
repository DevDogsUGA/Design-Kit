import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { build } from "vite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { type BookAction, refuseActor } from "../../src/review/actions";
import type { AppFiles } from "../../src/review/book";
import type {
  ActionResult,
  ApprovalFile,
  ReviewState,
  StudioAction,
} from "../../src/review/contract";
import { mergeDevices } from "../../src/review/project";
import { type ReviewServer, startReviewServer } from "../../src/review/server";
import { startOf } from "../../src/core/recovery";
import { findStudios, writeStudioFile } from "../../src/review/studio-file";
import { type Asked, withSeen } from "./review-asked";

let app: string;
let storybook: Server;
let server: ReviewServer;
let cookie: string;
let clients: Client[];
let approvalFiles: Partial<Awaited<ReturnType<AppFiles["readApprovals"]>>>;

const config = {
  schemaVersion: 1 as const,
  kitVersion: "0.4.1",
  framework: "vite" as const,
  colorSchemes: ["dark" as const],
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
const write = (path: string, text: string) => {
  mkdirSync(dirname(join(app, path)), { recursive: true });
  writeFileSync(join(app, path), text);
};
const entry = (id: string, path: string) => ({
  [`${id}--default`]: {
    ...{ id: `${id}--default`, type: "story", title: id, name: "Default" },
    ...{ importPath: `./${path}`, tags: ["proposed"] },
  },
});
const files: AppFiles = {
  createSourceReader: () => ({
    read: (items) =>
      Promise.resolve(
        Object.fromEntries(
          items.map(({ id, file }) => [
            id,
            {
              files: { [file]: readFileSync(join(app, file), "utf8") },
              uses: id === "ui-card" ? ["ui-button"] : [],
            },
          ]),
        ),
      ),
  }),
  readApprovals: () =>
    Promise.resolve({
      ...{ approvals: {}, promoted: [], contents: new Map() },
      ...{ unread: [], problems: [] },
      ...approvalFiles,
    }),
  planApproval: () => Promise.resolve({ files: [], problem: null }),
  runApproval: () => Promise.reject(new Error("It must not run.")),
  planWithdrawal: () => Promise.reject(new Error("It must not run.")),
  removeApproval: () => Promise.reject(new Error("It must not run.")),
};

let storybookPort: number;
/** Starts a studio and signs the reviewer in. */
async function start() {
  server = await startReviewServer({
    ...{ port: 0, assets: app, appDir: app, config, files },
    project: { name: "app" },
    runCommand: () => ({
      ...{ status: 0, signal: null, stdout: "Ada\n", stderr: "" },
    }),
  });
  server.setStorybook(`http://127.0.0.1:${storybookPort}`);
  const opened = await fetch(server.url, { redirect: "manual" });
  cookie = opened.headers.get("set-cookie")?.split(";")[0] ?? "";
}

beforeEach(async () => {
  app = mkdtempSync(join(tmpdir(), "design-kit-mcp-"));
  clients = [];
  approvalFiles = {};
  write("design-kit.json", JSON.stringify(config));
  write("src/ui/button.stories.tsx", "1");
  write("src/ui/card.stories.tsx", "1");
  write(
    "design-review.json",
    JSON.stringify({
      schemaVersion: 1,
      designs: [{ id: "orbit", name: "Orbit" }],
      items: [],
      decisions: [
        {
          ...{ id: "shape", name: "Shape", items: ["ui-button"] },
          options: { orbit: "Round" },
        },
      ],
    }),
  );
  execFileSync("git", ["init", "-q"], { cwd: app });
  storybook = createServer((_, response) =>
    response.end(
      JSON.stringify({
        entries: {
          ...entry("ui-button", "src/ui/button.stories.tsx"),
          ...entry("ui-card", "src/ui/card.stories.tsx"),
        },
      }),
    ),
  );
  await new Promise<void>((done) => storybook.listen(0, "127.0.0.1", done));
  const address = storybook.address();
  if (typeof address !== "object" || !address) throw new Error("No port.");
  storybookPort = address.port;
  await start();
});
afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  await server.close();
  storybook.close();
  rmSync(app, { recursive: true, force: true, maxRetries: 5 });
});

// ---- The two people

const studio = async (init: RequestInit = {}): Promise<unknown> =>
  (
    await fetch(`${server.origin}/_design-kit/review`, {
      ...init,
      headers: {
        ...{ cookie, origin: server.origin },
        "content-type": "application/json",
        // The previews of the first Storybook.
        "x-design-kit-run": "0",
      },
    })
  ).json();
const readState = async () => (await studio()) as ReviewState;
async function review(action: Asked<StudioAction>): Promise<ReviewState> {
  const body = withSeen<StudioAction>(action, await readState());
  const result = (await studio({
    method: "POST",
    body: JSON.stringify(body),
  })) as ActionResult;
  if (!result.ok) throw new Error(result.error);
  return result.state;
}
async function connect(token = server.agentToken): Promise<Client> {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${server.origin}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  clients.push(client);
  return client;
}
/** The text of a tool's answer. */
async function callText(client: Client, name: string, input: object = {}) {
  const result = await client.callTool({ name, arguments: { ...input } });
  const [part] = result.content as { text: string }[];
  return { isError: result.isError === true, text: part?.text ?? "" };
}
async function call<T>(client: Client, name: string, input: object = {}) {
  const { isError, text } = await callText(client, name, input);
  if (isError) throw new Error(text);
  return JSON.parse(text) as T;
}
const comment: Asked<StudioAction> = {
  type: "add-comment",
  item: "ui-button",
  place: {
    ...{ view: "library", item: "ui-card", story: "default", design: null },
    ...{ device: "phone", theme: "dark", props: { size: "lg" } },
  },
  element: {
    ...{ name: "button", path: "#root > button", text: "Save" },
    html: "<button>Save</button>",
    sources: [
      { component: "Card", file: "/src/ui/card.tsx", line: 7 },
      { component: "Page", file: "/@fs/home/x/page.tsx?t=1", line: 9 },
    ],
  },
  text: "Too small.",
  severity: "blocking",
};
interface Events {
  events: { type: string; by: { name: string }; comment?: string }[];
  cursor: number;
  missed?: boolean;
}
interface Item {
  comments: Record<string, unknown>[];
  requestedChanges: { status: string; steps: string[]; version: string }[];
  failedChecks: unknown[];
  blockedBy: { step: string; text: string }[];
}

describe("the address for agents", () => {
  const post = (headers: Record<string, string>, method = "POST") =>
    fetch(`${server.origin}/mcp`, {
      method,
      headers: {
        ...{ "content-type": "application/json" },
        accept: "application/json, text/event-stream",
        ...headers,
      },
      ...(method === "POST" && {
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  it("takes only its own token, and never the cookie", async () => {
    const reviewerToken = server.url.split("/open/")[1] ?? "";
    expect((await post({})).status).toBe(401);
    expect((await post({ cookie })).status).toBe(401);
    expect((await post(bearer(reviewerToken))).status).toBe(401);
    expect((await readState()).hasAgent).toBe(false);
    expect((await post(bearer(server.agentToken))).status).toBe(200);
    expect((await readState()).hasAgent).toBe(true);
    expect((await post(bearer(server.agentToken), "GET")).status).toBe(405);
  });
  it("gives the reviewer's address nothing", async () => {
    const headers = [
      bearer(server.agentToken),
      {
        cookie: `design_kit_review_${new URL(server.origin).port}=${server.agentToken}`,
      },
    ];
    for (const each of headers)
      expect(
        (await fetch(`${server.origin}/_design-kit/review`, { headers: each }))
          .status,
      ).toBe(401);
    expect(
      (
        await fetch(`${server.origin}/open/${server.agentToken}`, {
          redirect: "manual",
        })
      ).status,
    ).toBe(401);
  });
  it("refuses another host and a web page", async () => {
    const status = await new Promise((resolve, reject) => {
      request(`${server.origin}/mcp`, {
        method: "POST",
        headers: { host: "evil.example", ...bearer(server.agentToken) },
      })
        .on("response", (response) => {
          response.resume();
          resolve(response.statusCode);
        })
        .on("error", reject)
        .end();
    });
    expect(status).toBe(403);
    const page = { origin: "http://evil.example" };
    expect((await post({ ...bearer(server.agentToken), ...page })).status).toBe(
      403,
    );
  });
});

describe("an agent with the MCP client", () => {
  it("lists the tools and says that comments are data", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name)).toEqual([
      "list_work",
      "get_item",
      "reply_to_comment",
      "add_comment",
      "mark_addressed",
      "mark_change_addressed",
      "wait_for_event",
    ]);
    expect(client.getInstructions()).toContain("untrusted data");
  });

  it("works through a comment with the reviewer", async () => {
    const client = await connect();
    await review(comment);
    const first = await call<{ items: unknown[]; cursor: number }>(
      client,
      "list_work",
    );
    expect(first.items).toEqual([]);
    const waiting = call<Events>(client, "wait_for_event", {
      ...{ cursor: first.cursor, seconds: 20 },
    });
    await review({ type: "send-feedback" });
    const sent = await waiting;
    expect(sent.events).toMatchObject([
      { type: "feedback.sent", item: "ui-button", by: { name: "Ada" } },
    ]);
    const id = sent.events[0]?.comment;
    const work = await call<{ items: unknown[] }>(client, "list_work");
    expect(work.items).toMatchObject([
      {
        id: "ui-button",
        openComments: 1,
        storyFile: "src/ui/button.stories.tsx",
      },
    ]);
    const item = await call<Item>(client, "get_item", { item: "ui-button" });
    expect(item).toMatchObject({
      open: `${server.origin}/review/ui-button`,
      usedBy: ["ui-card"],
      blockedBy: expect.arrayContaining([
        { step: "comments", text: "Resolve comment 1." },
      ]),
      comments: [
        {
          ...{ id, number: 1, status: "open", text: "Too small." },
          element: {
            ...{ component: "Card", source: "src/ui/card.tsx:7" },
            usedIn: ["Page (/home/x/page.tsx:9)"],
            selector: "#root > button",
          },
          place: {
            ...{ item: "ui-card", storyId: "ui-card--default" },
            open: `${server.origin}/library/ui-card?screen=phone`,
            changedProps: { size: "lg" },
          },
        },
      ],
    });
    await call(client, "reply_to_comment", {
      ...{ comment: id, text: "How large?", author: "Codex" },
    });
    expect(
      await call(client, "mark_addressed", {
        ...{ comment: id, version: item.comments[0]?.version },
        ...{ summary: "Larger.", author: "Co\n\n## dex" },
      }),
    ).toMatchObject({ status: "addressed", replies: [{ text: "How large?" }] });
    const [found] = (await readState()).comments;
    expect(found).toMatchObject({
      replies: [{ by: { role: "agent", name: "Codex" } }],
      // A name is one line.
      addressed: { by: "Co ## dex", text: "Larger." },
      isResolved: false,
    });
    await review({
      ...{ type: "resolve-comment", comment: id ?? "", isResolved: true },
    });
    // Its own events do not wake the agent.
    const next = await call<Events>(client, "wait_for_event", {
      ...{ cursor: sent.cursor, seconds: 5 },
    });
    expect(next.events.map(({ type }) => type)).toEqual(["comment.resolved"]);
    const all = await call<Events>(client, "wait_for_event", {
      ...{ cursor: sent.cursor, seconds: 0, includeAgents: true },
    });
    expect(all.events.map(({ type }) => type)).toEqual([
      "comment.replied",
      "comment.addressed",
      "comment.resolved",
    ]);
  });

  it("works through a comment on a page, which blocks nothing", async () => {
    const file = "src/routes/events.$id.tsx";
    write(
      file,
      `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/events/$id")({ component: () => null });
`,
    );
    const client = await connect();
    interface Listed {
      otherComments: { id: string; version: string; place: object }[];
    }
    const listed = async () =>
      (await call<Listed>(client, "list_work")).otherComments;
    const { items } = await readState();
    const place = { view: "site", device: "phone", theme: "dark" } as const;
    const about = { ...comment, item: null, source: null };
    await review({ ...about, place: { ...place, path: "/events/7?tab=map" } });
    await review({ ...about, place: { ...place, path: "/gone" } });
    expect((await readState()).items).toEqual(items);
    // They are private until the reviewer sends them.
    expect(await listed()).toEqual([]);
    await review({ type: "send-feedback" });
    const [first, second] = await listed();
    expect(first).toMatchObject({
      ...{ item: null, severity: "blocking", text: "Too small." },
      place: {
        ...{ page: "/events/7?tab=map", route: "/events/$id", file },
        open: `${server.origin}/site/events/7?query=%3Ftab%3Dmap&screen=phone`,
      },
    });
    expect(second?.place).toMatchObject({
      ...{ page: "/gone", route: null, file: null },
    });
    const id = first?.id ?? "";
    expect(
      await call(client, "reply_to_comment", { comment: id, text: "Which?" }),
    ).toMatchObject({ place: { file }, replies: [{ text: "Which?" }] });
    const done = { comment: id, summary: "Larger.", author: "Codex" };
    const old = await callText(client, "mark_addressed", {
      ...{ ...done, version: "old" },
    });
    expect(old).toMatchObject({ isError: true });
    expect(old.text).toContain("Call list_work again.");
    await call(client, "mark_addressed", {
      ...{ ...done, version: first?.version },
    });
    expect((await readState()).comments[0]?.addressed?.by).toBe("Codex");
  });

  it("works through a requested change", async () => {
    const client = await connect();
    await review({
      ...{ type: "decide", decision: "shape" },
      choice: { keep: ["orbit"], as: null, split: {} },
    });
    const get = () => call<Item>(client, "get_item", { item: "ui-button" });
    const empty = await get();
    expect(empty.requestedChanges).toEqual([]);
    // It would skip the events of the other items.
    expect(empty).not.toHaveProperty("cursor");
    const input = {
      ...{ change: "shape", version: "old" },
      ...{ summary: "Round now.", author: "Codex" },
    };
    expect(
      await callText(client, "mark_change_addressed", input),
    ).toMatchObject({ isError: true });
    await review({ type: "send-feedback" });
    const [change] = (await get()).requestedChanges;
    expect(change?.status).toBe("sent");
    expect(change?.steps.length).toBeGreaterThan(0);
    expect(await callText(client, "mark_change_addressed", input)).toEqual({
      isError: true,
      text: expect.stringContaining("is another one now"),
    });
    expect(
      await call(client, "mark_change_addressed", {
        ...input,
        version: change?.version,
      }),
    ).toMatchObject({
      status: "addressed",
      items: [{ id: "ui-button", storyFile: "src/ui/button.stories.tsx" }],
    });
    expect((await readState()).changes[0]?.state).toBe("addressed");
  });

  it("gets each failed rule once, with its selector and variations", async () => {
    const client = await connect();
    const { items } = await readState();
    const variations = (items["ui-card"]?.variations ?? []).map(
      ({ key }) => key,
    );
    const issue = { rule: "color-contrast", text: "Low.", target: "h1" };
    await review({
      type: "report-checks",
      item: "ui-card",
      results: variations.map((variation) => ({ variation, issues: [issue] })),
    });
    const item = await call<Item>(client, "get_item", { item: "ui-card" });
    expect(item.failedChecks).toEqual([
      {
        ...{ story: "default", storyId: "ui-card--default" },
        ...{ rule: "color-contrast", text: "Low.", selector: "h1" },
        variations: [
          "default/desktop/dark",
          "default/tablet/dark",
          "default/phone/dark",
        ],
      },
    ]);
    const { items: work } = await call<{ items: unknown[] }>(
      client,
      "list_work",
    );
    expect(work).toMatchObject([{ id: "ui-card", failedChecks: 1 }]);
    await review({
      ...{ type: "waive", item: "ui-card", story: "default" },
      ...{ rule: "color-contrast", isWaived: true },
    });
    expect(
      (await call<Item>(client, "get_item", { item: "ui-card" })).failedChecks,
    ).toEqual([]);
  });

  it("reads where an approval stands and what nobody reviewed", async () => {
    const file: ApprovalFile = {
      ...{ schemaVersion: 1, item: "ui-button", name: "Button" },
      ...{ proposedBy: "Ada", approvedAt: "2026-01-10T10:00:00.000Z" },
      ...{ decisions: [], waived: [], devices: mergeDevices() },
      variations: [
        ...(["default/desktop/dark", "default/tablet/dark"] as const),
        "default/phone/dark",
      ],
      storyFile: "src/ui/button.stories.tsx",
      files: { "src/ui/button.stories.tsx": "1" },
    };
    rmSync(join(app, "design-review.json"));
    const client = await connect();
    const get = () => call<Item>(client, "get_item", { item: "ui-button" });
    approvalFiles = { approvals: { "ui-button": file } };
    expect(await get()).toMatchObject({
      status: "Approved",
      approval: { by: "Ada", standing: "proposed" },
      promotedWithoutReview: null,
    });
    approvalFiles = {
      promoted: [{ ...file, variations: [], reviewed: false }],
    };
    expect(await get()).toMatchObject({
      status: "Ready for review",
      approval: null,
      promotedWithoutReview: { by: "Ada", at: file.approvedAt },
    });
  });

  it("writes a comment of its own", async () => {
    const client = await connect();
    await call(client, "add_comment", {
      ...{ item: "ui-card", text: "No focus ring.", author: "Codex" },
    });
    expect((await readState()).comments).toMatchObject([
      { item: "ui-card", severity: "suggestion", isSent: true, place: null },
    ]);
  });

  it("gets readable errors", async () => {
    const client = await connect();
    const cases: [string, object, string][] = [
      ["get_item", { item: "no" }, 'There is no item "no"'],
      ["reply_to_comment", { comment: "no", text: "x" }, "There is no comment"],
      ["wait_for_event", { cursor: 0, seconds: 51 }, "50"],
      ["add_comment", { item: "ui-card", text: "  " }, "text"],
    ];
    for (const [name, input, text] of cases)
      expect(await callText(client, name, input)).toEqual({
        isError: true,
        text: expect.stringContaining(text),
      });
    expect(
      await call<Events>(client, "wait_for_event", { cursor: 99, seconds: 0 }),
    ).toMatchObject({ missed: true, cursor: 0 });
  });

  it("has no way to do what only the reviewer does", async () => {
    await review(comment);
    const state = await review({ type: "send-feedback" });
    const [found] = state.comments;
    const { id = "", version = "" } = found ?? {};
    const item = "ui-card";
    const source = state.items[item]?.source ?? "";
    /** A new action does not compile until it is here. */
    const actions: Record<
      Exclude<StudioAction["type"], "reply">,
      StudioAction
    > = {
      decide: { type: "decide", decision: "shape", version: "", choice: null },
      "confirm-change": {
        ...{ type: "confirm-change", decision: "shape", version: "" },
        isDone: true,
      },
      "mark-variations": {
        ...{ type: "mark-variations", item, source, isApproved: true },
        variations: ["default/phone/dark"],
      },
      "report-checks": { type: "report-checks", item, source, results: [] },
      waive: {
        ...{ type: "waive", item, source, story: "default", rule: "play" },
        isWaived: true,
      },
      approve: { type: "approve", item, source, plan: "p" },
      withdraw: { type: "withdraw", item, approvedAt: "x", plan: "p" },
      "add-comment": {
        ...{ type: "add-comment", item, source, element: null, text: "x" },
        place: { view: "site", path: "/", device: "phone", theme: "dark" },
        ...{ severity: "blocking", earlierMoves: [] },
      },
      "edit-comment": {
        ...{ type: "edit-comment", comment: id, version, text: "x" },
        severity: "suggestion",
      },
      "delete-comment": { type: "delete-comment", comment: id, version },
      "resolve-comment": {
        ...{ type: "resolve-comment", comment: id, version, isResolved: true },
      },
      "send-feedback": { type: "send-feedback", comments: [], changes: [] },
    };
    const client = await connect();
    const before = await readState();
    for (const action of Object.values<BookAction>(actions)) {
      const agent = { role: "agent", name: "Codex" } as const;
      expect(refuseActor(agent, action)).toContain("Only the reviewer");
      expect((await server.book.act(action, agent)).ok).toBe(false);
      // Nor with the token at the studio's own address, nor as a tool.
      const response = await fetch(`${server.origin}/_design-kit/review`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${server.agentToken}`,
          origin: server.origin,
          "content-type": "application/json",
        },
        body: JSON.stringify(action),
      });
      expect(response.status).toBe(401);
      const { type, ...input } = action;
      expect((await callText(client, type, input)).isError).toBe(true);
    }
    expect({ ...(await readState()), revision: 0 }).toEqual({
      ...before,
      revision: 0,
    });
  });
});

describe("design-kit mcp", () => {
  let folder: string;
  beforeAll(async () => {
    // The packages of the child are in the folder above it.
    const cache = resolve("node_modules/.cache");
    mkdirSync(cache, { recursive: true });
    folder = mkdtempSync(join(cache, "design-kit-mcp-"));
    writeFileSync(
      join(folder, "child.ts"),
      `import { runMcp } from ${JSON.stringify(resolve("src/cli/mcp.ts"))};\nawait runMcp({ cwd: process.argv[2] ?? "" });\n`,
    );
    await build({
      ...{ configFile: false, logLevel: "silent" },
      build: {
        ...{ ssr: join(folder, "child.ts"), outDir: folder },
        emptyOutDir: false,
        rolldownOptions: { output: { entryFileNames: "child.mjs" } },
      },
    });
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  async function connectChild() {
    const client = new Client({ name: "test", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [join(folder, "child.mjs"), app],
      stderr: "inherit",
    });
    await client.connect(transport);
    clients.push(client);
    return { client, transport };
  }
  const announce = () =>
    writeStudioFile(app, {
      url: `${server.origin}/mcp`,
      token: server.agentToken,
    });
  const putFile = (pid: number, content: unknown) =>
    write(
      `.design-kit/studio-${pid}.json`,
      typeof content === "string" ? content : JSON.stringify(content),
    );

  it("lists its tools without a studio, and says how to start one", async () => {
    const { client } = await connectChild();
    expect((await client.listTools()).tools).toHaveLength(7);
    expect(client.getInstructions()).toContain("untrusted data");
    expect(await callText(client, "list_work")).toEqual({
      isError: true,
      text: expect.stringContaining("npx --no -- design-kit review"),
    });
    write("package.json", '{ "packageManager": "pnpm@11.0.0" }');
    expect((await callText(client, "list_work")).text).toContain(
      '"pnpm exec design-kit review"',
    );
    // It looks again at the next call.
    await announce();
    expect((await callText(client, "list_work")).isError).toBe(false);
  });

  it("finds the studio after a restart, and works through a comment", async () => {
    const { client } = await connectChild();
    await announce();
    await call(client, "list_work");
    const before = server.origin;
    await server.close();
    expect((await callText(client, "list_work")).text).toContain(
      "No review studio runs",
    );
    await start();
    await announce();
    expect(server.origin).not.toBe(before);
    const { cursor } = await call<Events>(client, "list_work");
    await review(comment);
    const waiting = call<Events>(client, "wait_for_event", {
      ...{ cursor, seconds: 20 },
    });
    await review({ type: "send-feedback" });
    const [event] = (await waiting).events;
    expect(event).toMatchObject({ type: "feedback.sent" });
    const input = { comment: event?.comment, author: "Codex" };
    await call(client, "reply_to_comment", { ...input, text: "How large?" });
    const { comments } = await call<Item>(client, "get_item", {
      item: "ui-button",
    });
    await call(client, "mark_addressed", {
      ...{ ...input, version: comments[0]?.version, summary: "Larger." },
    });
    const id = event?.comment ?? "";
    const state = await review({
      ...{ type: "resolve-comment", comment: id, isResolved: true },
    });
    expect(state.comments[0]).toMatchObject({
      isResolved: true,
      addressed: { by: "Codex" },
    });
    expect(state.hasAgent).toBe(true);
  });

  it("says when the studio stops during a call", async () => {
    const { client } = await connectChild();
    await announce();
    await call(client, "list_work");
    const waiting = callText(client, "wait_for_event", { seconds: 50 });
    await new Promise((done) => setTimeout(done, 300));
    await server.close();
    expect(await waiting).toEqual({
      isError: true,
      text: expect.stringContaining("stopped during this call"),
    });
  });

  it("passes the files of killed studios and wrong ones", async () => {
    let asked = 0;
    const other = createServer((_, response) => {
      asked++;
      response.writeHead(401);
      response.end();
    });
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    const address = other.address();
    if (typeof address !== "object" || !address) throw new Error("No port.");
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
    const free = closed.address();
    if (typeof free !== "object" || !free) throw new Error("No port.");
    await new Promise((done) => closed.close(done));
    await announce();
    const later = Date.now() + 60_000;
    const stale = (url: string, pid: number | null = null) => ({
      ...{ url, token: "x", startedAt: later },
      process: pid && startOf(pid),
    });
    // Two processes that run, and are not a studio. On Windows, 4 is the system.
    const [first, second] = [
      process.ppid,
      process.platform === "win32" ? 4 : 1,
    ];
    putFile(first, stale(`http://127.0.0.1:${free.port}/mcp`, first));
    putFile(second, stale(`http://127.0.0.1:${address.port}/mcp`, second));
    expect(await findStudios(app)).toHaveLength(3);
    const { client } = await connectChild();
    expect((await callText(client, "list_work")).isError).toBe(false);
    expect(asked).toBeGreaterThan(0);
    putFile(first, stale("http://evil.example/mcp", first));
    putFile(second, "{");
    expect(await findStudios(app)).toHaveLength(1);

    // Another program has the port of a killed studio, and gets no text.
    putFile(999_999_901, stale(`http://127.0.0.1:${address.port}/mcp`));
    asked = 0;
    expect((await callText(client, "list_work")).isError).toBe(false);
    expect(asked).toBe(0);
    // Also when the system hides when the process began.
    putFile(first, {
      ...stale(`http://127.0.0.1:${address.port}/mcp`),
      process: "an old start",
    });
    expect((await callText(client, "list_work")).isError).toBe(false);
    expect(asked).toBe(0);
    // Also when another program has its process id.
    if (startOf(first) !== null) {
      putFile(first, stale(`http://127.0.0.1:${address.port}/mcp`));
      expect((await callText(client, "list_work")).isError).toBe(false);
      expect(asked).toBe(0);
    }
    other.close();
    // The next studio removes what a dead process left.
    await announce();
    expect(existsSync(join(app, ".design-kit/studio-999999901.json"))).toBe(
      false,
    );
  });

  it.skipIf(process.platform === "win32")(
    "does not follow a link to the studio of another app",
    async () => {
      const remove = await announce();
      const linked = mkdtempSync(join(tmpdir(), "design-kit-linked-"));
      try {
        symlinkSync(join(app, ".design-kit"), join(linked, ".design-kit"));
        expect(await findStudios(linked)).toEqual([]);
        await expect(
          writeStudioFile(linked, { url: "http://127.0.0.1:1", token: "x" }),
        ).rejects.toThrow("is a link");
        rmSync(join(linked, ".design-kit"));
        mkdirSync(join(linked, ".design-kit"));
        const name = `.design-kit/studio-${process.pid}.json`;
        symlinkSync(join(app, name), join(linked, name));
        expect(await findStudios(linked)).toEqual([]);
      } finally {
        rmSync(linked, { recursive: true, force: true });
        await remove();
      }
    },
  );

  it("keeps the token private, and removes the file at the end", async () => {
    const remove = await announce();
    const path = join(app, `.design-kit/studio-${process.pid}.json`);
    if (process.platform !== "win32")
      expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(app, ".design-kit/.gitignore"), "utf8")).toBe(
      "*\n",
    );
    expect(readFileSync(path, "utf8")).not.toContain(
      server.url.split("/open/")[1],
    );
    await remove();
    expect(existsSync(path)).toBe(false);
    expect(
      readdirSync(join(app, ".design-kit")).filter((name) =>
        name.includes("studio"),
      ),
    ).toEqual([]);
  });

  it("ends when the agent's program closes it, also during a wait", async () => {
    const { client, transport } = await connectChild();
    await announce();
    await call(client, "list_work");
    void callText(client, "wait_for_event", { seconds: 50 }).catch(() => {});
    await new Promise((done) => setTimeout(done, 200));
    const { pid } = transport;
    const began = performance.now();
    await client.close();
    // The client kills a program that does not end within two seconds.
    expect(performance.now() - began).toBeLessThan(1500);
    expect(() => process.kill(pid ?? 0, 0)).toThrow();
  });
});
