import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findStudios } from "../../src/review/studio-file";
import { runCli } from "../../src/cli/index";
import { findStorybook, startStorybook } from "../../src/review/storybook";

let app: string;
let printed: string;

beforeEach(() => {
  app = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-review-")));
  printed = "";
  vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", "1");
  vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    printed += String(text);
    return true;
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(app, { recursive: true, force: true, maxRetries: 5 });
});

function write(path: string, text: string) {
  mkdirSync(dirname(join(app, path)), { recursive: true });
  writeFileSync(join(app, path), text);
}
function writeProject() {
  write("package.json", '{ "name": "app" }');
  write("src/app.css", ":root { --background: white; }");
  write(
    "design-kit.json",
    JSON.stringify({
      schemaVersion: 1,
      kitVersion: "0.4.1",
      framework: "vite",
      colorSchemes: ["light"],
      paths: {
        draft: "src/components/ui-draft",
        ui: "src/components/ui",
        components: "src/components",
        routes: "src/routes",
        hooks: "src/hooks",
        theme: "src/app.css",
        foundations: "src/design",
      },
    }),
  );
  write(
    "components.json",
    JSON.stringify({
      style: "new-york",
      tailwind: { css: "src/app.css" },
      aliases: {
        components: "@/components",
        ui: "@/components/ui",
        utils: "@/lib/utils",
      },
    }),
  );
  write(
    "tsconfig.json",
    '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }',
  );
}
/** Installs a program in the place of Storybook. */
function writeStorybook(program: string) {
  write(
    "node_modules/storybook/package.json",
    JSON.stringify({
      name: "storybook",
      exports: { "./internal/bin/dispatcher": "./bin.cjs" },
    }),
  );
  write("node_modules/storybook/bin.cjs", program);
}
const review = async (...flags: string[]) => {
  const code = await runCli([
    "review",
    "--cwd",
    app,
    "--json",
    "--no-open",
    ...flags,
  ]);
  return { code, result: JSON.parse(printed) as Record<string, unknown> };
};

describe("design-kit review", () => {
  it("needs a design-kit.json", async () => {
    expect(await review()).toMatchObject({
      code: 2,
      result: { command: "review", diagnostics: [{ id: "config.invalid" }] },
    });
  });
  it("needs Storybook", async () => {
    writeProject();
    expect(await review()).toMatchObject({
      code: 2,
      result: { diagnostics: [{ id: "review.no-storybook" }] },
    });
  });
  it.skipIf(process.platform === "win32")(
    "does not open the review of another app through a link",
    async () => {
      writeProject();
      writeStorybook("");
      write("other/review.json", "{}");
      symlinkSync(join(app, "other"), join(app, ".design-kit"));
      expect(await review()).toMatchObject({
        code: 2,
        result: { diagnostics: [{ id: "review.state-linked" }] },
      });
      expect(readdirSync(join(app, "other"))).toEqual(["review.json"]);
    },
  );
  it("reports a port that the user chose and that is in use", async () => {
    writeProject();
    writeStorybook("");
    const other = createServer();
    await new Promise<void>((done) => other.listen(0, "127.0.0.1", done));
    const address = other.address();
    if (typeof address !== "object" || !address) throw new Error("No port");
    try {
      expect(await review("--port", String(address.port))).toMatchObject({
        code: 2,
        result: { diagnostics: [{ id: "review.port-in-use" }] },
      });
    } finally {
      other.close();
    }
  });
  it("shows Storybook's output when it does not start", async () => {
    writeProject();
    writeStorybook('console.error("The config is broken."); process.exit(1);');
    expect(await review()).toMatchObject({
      code: 3,
      result: {
        diagnostics: [
          {
            id: "review.storybook-failed",
            message: expect.stringContaining("The config is broken."),
          },
        ],
      },
    });
  });
  it("tells agents where it runs, until it stops", async () => {
    writeProject();
    writeStorybook(`
const { readdirSync, readFileSync, writeFileSync } = require("node:fs");
const [name] = readdirSync(".design-kit").filter((name) => /^studio-\\d+\\.json$/.test(name));
writeFileSync("seen.json", readFileSync(".design-kit/" + name));
process.exit(1);
`);
    expect((await review()).code).toBe(3);
    const seen = JSON.parse(readFileSync(join(app, "seen.json"), "utf8")) as {
      url: string;
    };
    expect(seen.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(await findStudios(app)).toEqual([]);
  });
  it("refuses a webhook that is no web address", async () => {
    writeProject();
    writeStorybook("");
    vi.stubEnv("DESIGN_KIT_WEBHOOK_URL", "file:///x");
    vi.stubEnv("DESIGN_KIT_WEBHOOK_SECRET", "s");
    try {
      expect(await review()).toMatchObject({
        code: 2,
        result: { diagnostics: [{ id: "review.webhook-invalid" }] },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each(["0", "65536", "4.5", "x"])("rejects port %s", async (port) => {
    expect((await review("--port", port)).code).toBe(2);
  });
});

describe("startStorybook", () => {
  /** Serves an index, and starts a process that outlives a plain kill. */
  const server = `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
require("node:http").createServer((_, response) => response.end("{}")).listen(port, "127.0.0.1", () => {
  writeFileSync("started.json", JSON.stringify({ child: child.pid, origin: process.env.DESIGN_KIT_REVIEW_ORIGIN }));
});
process.on("SIGTERM", () => {});
`;
  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  it("starts with the studio's origin, and stops every process", async () => {
    write("package.json", "{}");
    writeStorybook(server);
    const running = await startStorybook({
      appDir: app,
      program: findStorybook(app)!,
      studioOrigin: "http://127.0.0.1:4400",
      signal: new AbortController().signal,
    });
    await vi.waitFor(() => readFileSync(join(app, "started.json"), "utf8"));
    const { child, origin } = JSON.parse(
      readFileSync(join(app, "started.json"), "utf8"),
    ) as { child: number; origin: string };
    expect(origin).toBe("http://127.0.0.1:4400");
    expect((await fetch(running.origin)).ok).toBe(true);
    expect(isAlive(child)).toBe(true);
    await running.stop();
    await vi.waitFor(() => expect(isAlive(child)).toBe(false));
    await expect(fetch(running.origin)).rejects.toThrow();
  }, 20_000);
  it("stops while it starts", async () => {
    write("package.json", "{}");
    writeStorybook("setInterval(() => {}, 1000);");
    const stopping = new AbortController();
    const started = startStorybook({
      appDir: app,
      program: findStorybook(app)!,
      studioOrigin: "http://127.0.0.1:4400",
      signal: stopping.signal,
    });
    setTimeout(() => stopping.abort(), 100);
    await expect(started).rejects.toThrow("was stopped");
  });
});
