import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ReviewServer, startReviewServer } from "../../src/review/server";
import { REVIEW_PROPS_PATH } from "../../src/storybook/review-plugin";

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
let assets: string;
let server: ReviewServer;
let storybook: Server;
let broken = false;
let cookie = "";

const options = (port: number) => ({
  port,
  assets,
  project: { name: "app", colorSchemes: ["dark" as const] },
  paths: {
    draft: "src/draft",
    ui: "src/ui",
    components: "src/components",
    routes: "src/routes",
    foundations: "src/design",
  },
});

beforeAll(async () => {
  assets = mkdtempSync(join(tmpdir(), "design-kit-review-"));
  writeFileSync(join(assets, "studio.js"), "// studio");
  writeFileSync(join(assets, "secret.txt"), "secret");
  storybook = createServer((incoming, response) => {
    if (broken) {
      response.statusCode = 500;
      response.end("Two stories have the same id.");
    } else if (incoming.url === "/index.json")
      response.end(JSON.stringify(index));
    else if (incoming.url === `${REVIEW_PROPS_PATH}?id=ui-button%26x`)
      response.end('{"argTypes":{}}');
    else response.end("not json");
  });
  await new Promise<void>((done) => storybook.listen(0, "127.0.0.1", done));
  server = await startReviewServer(options(0));
});
afterAll(async () => {
  await server.close();
  storybook.close();
  rmSync(assets, { recursive: true });
});

const get = (path: string, headers: Record<string, string> = { cookie }) =>
  fetch(server.origin + path, { headers, redirect: "manual" });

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
  it("stays closed without the private link", async () => {
    for (const path of [
      "/",
      "/library/ui-button",
      "/api/project",
      "/assets/studio.js",
    ])
      expect((await get(path, {})).status).toBe(401);
    expect((await get("/open/wrong", {})).status).toBe(401);
    const wrong = `design_kit_review_${new URL(server.origin).port}=wrong`;
    expect((await get("/api/project", { cookie: wrong })).status).toBe(401);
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
    expect((await get("/api/project")).status).toBe(503);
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
  it("lists the items and passes on the prop types", async () => {
    expect(await (await get("/api/project")).json()).toMatchObject({
      name: "app",
      colorSchemes: ["dark"],
      items: [{ id: "ui-button", group: "UI components" }],
    });
    // The id is one value, so it cannot add a parameter.
    const props = await get("/api/props?id=ui-button%26x");
    expect(await props.json()).toEqual({ argTypes: {} });
    expect((await get("/api/props?id=other")).status).toBe(502);
  });
  it("passes on Storybook's error", async () => {
    broken = true;
    const response = await get("/api/project");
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
});
