import {
  existsSync,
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
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findStudios } from "../../src/review/studio-file";
import { runCli } from "../../src/cli/index";
import { findStorybook, startStorybook } from "../../src/review/storybook";

/** The waits after a start that did not work add up to 36 seconds. */
vi.mock("../../src/review/storybook", async (original) =>
  Object.assign({}, await original(), { START_WAITS_MS: [50, 50, 50] }),
);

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
  /** `body` runs when Storybook answers. `start` is 1 for the first process. */
  const runs = (
    body: string,
    before = "",
    head = '<script data-design-kit-page="0"></script>',
  ) => `
const { appendFileSync, readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
appendFileSync("starts.txt", port + "\\n");
const events = [];
/** As the watcher, a long time ago. The button is stale, and its file is quiet. */
const change = (file = "button.tsx") =>
  events.push({ kind: "change", file: resolve("src/components/ui", file), at: 1 });
const answers = {
  "/index.json": () => ({
    entries: {
      "ui-button--default": {
        ...{ id: "ui-button--default", type: "story", tags: [], title: "ui/Button" },
        ...{ name: "Default", importPath: "./src/components/ui/button.stories.tsx" },
      },
    },
  }),
  "/__design-kit/edits": () => ({ edits: [] }),
  "/__design-kit/files": () => ({
    files: [{ file: resolve("src/components/ui/button.tsx"), stories: ["ui-button--default"] }],
    ...{ events, extensions: [] },
  }),
};
const start = readFileSync("starts.txt", "utf8").trim().split("\\n").length;
${before}
require("node:http").createServer((request, response) => {
  response.setHeader("x-design-kit-token", process.env.DESIGN_KIT_REVIEW_TOKEN ?? "");
  if (request.url === "/iframe.html") return response.end(${JSON.stringify(head)});
  response.end(JSON.stringify(answers[request.url.split("?")[0]]?.() ?? {}));
}).listen(port, "127.0.0.1", () => { ${body} });
`;
  const starts = () =>
    readFileSync(join(app, "starts.txt"), "utf8").trim().split("\n");
  const stopped = (message: string) => ({
    code: 3,
    result: {
      diagnostics: [
        {
          id: "review.storybook-stopped",
          message: expect.stringContaining(message),
        },
      ],
    },
  });
  function writeButton() {
    writeProject();
    write("src/components/ui/button.css", "");
    write(
      "src/components/ui/button.tsx",
      'import "./button.css";\nexport const Button = () => null;\n',
    );
    write(
      "src/components/ui/button.stories.tsx",
      'import { Button } from "./button";\nexport default { component: Button };\nexport const Default = {};\n',
    );
  }
  /** A studio with the button on the screen, until the review ends. */
  async function reviewButton() {
    let isOver = false;
    const watch = async () => {
      let link: string | undefined;
      while (!link && !isOver) {
        await sleep(50);
        link = vi
          .mocked(console.error)
          .mock.calls.flatMap(([text]) =>
            /Review studio: (\S+)/.exec(String(text))?.slice(1),
          )
          .find((found) => found !== undefined);
      }
      if (!link) return;
      const entered = await fetch(link, { redirect: "manual" });
      const cookie = entered.headers.get("set-cookie")?.split(";")[0] ?? "";
      const address = `${new URL(link).origin}/_design-kit/storybook?studio=one&item=ui-button`;
      while (!isOver) {
        await fetch(address, { headers: { cookie } }).catch(() => null);
        await sleep(100);
      }
    };
    const studio = watch();
    try {
      return await review();
    } finally {
      isOver = true;
      await studio;
    }
  }
  it("reports when a custom previewHead drops the addon script", async () => {
    writeProject();
    writeStorybook(
      runs("setTimeout(() => process.exit(1), 500);", "", "<p>App head</p>"),
    );
    expect(await review()).toMatchObject(stopped("previewHead"));
  });

  it("starts Storybook again on the same port when the item on the screen is stale", async () => {
    writeButton();
    writeStorybook(
      runs(`
        if (start < 3) return change();
        console.error("End of " + start);
        setTimeout(() => process.exit(1), 500);`),
    );
    expect(await reviewButton()).toMatchObject(stopped("End of 3"));
    expect(starts()).toHaveLength(3);
    expect(new Set(starts()).size).toBe(1);
  }, 20_000);
  it("starts nothing again while no studio shows the item", async () => {
    writeButton();
    writeStorybook(
      runs(`
        change();
        console.error("End of " + start);
        setTimeout(() => process.exit(1), 1500);`),
    );
    expect(await review()).toMatchObject(stopped("End of 1"));
    expect(starts()).toHaveLength(1);
  }, 20_000);
  it("ends when Storybook stops for another reason", async () => {
    writeProject();
    writeStorybook(
      runs(`setTimeout(() => {
        console.error("It crashed.");
        process.exit(1);
      }, 500);`),
    );
    expect(await review()).toMatchObject(stopped("It crashed."));
    expect(starts()).toHaveLength(1);
  }, 20_000);
  it("ends the old Storybook before it starts the next one", async () => {
    writeButton();
    writeStorybook(
      runs(
        `
          if (start === 1) return change();
          console.error("End of " + start);
          setTimeout(() => process.exit(1), 500);`,
        `appendFileSync("pids.txt", process.pid + "\\n");
if (start === 2) {
  const [old] = readFileSync("pids.txt", "utf8").split("\\n");
  try { process.kill(Number(old), 0); appendFileSync("alive.txt", old); } catch {}
}`,
      ),
    );
    expect(await reviewButton()).toMatchObject(stopped("End of 2"));
    expect(existsSync(join(app, "alive.txt"))).toBe(false);
  }, 20_000);
  it("says why the previews do not work after four starts in a row", async () => {
    writeButton();
    writeStorybook(
      runs(
        "change();",
        `if (start > 1) {
  require("node:http").createServer((request, response) => {
    response.setHeader("x-design-kit-token", process.env.DESIGN_KIT_REVIEW_TOKEN ?? "");
    response.statusCode = request.url === "/index.json" ? 200 : 500;
    response.end('{"error":"The builder has no adapter."}');
  }).listen(port, "127.0.0.1");
  return;
}`,
      ),
    );
    expect(await reviewButton()).toMatchObject(
      stopped("4 times in a row. The builder has no adapter."),
    );
    expect(starts()).toHaveLength(5);
  }, 20_000);
  it("ends when Storybook does not come back four times in a row", async () => {
    writeButton();
    writeStorybook(
      runs(
        "change();",
        'if (start > 1) { console.error("The config is broken."); process.exit(1); }',
      ),
    );
    const ended = await reviewButton();
    expect(ended).toMatchObject(stopped("4 times in a row."));
    expect(ended).toMatchObject(stopped("The config is broken."));
    expect(starts()).toHaveLength(5);
  }, 20_000);
  it("goes on when one of the next three starts works, each time", async () => {
    writeButton();
    writeStorybook(
      runs(
        `
          if (start < 9) return change();
          console.error("End of " + start);
          setTimeout(() => process.exit(1), 500);`,
        "if (start % 4 !== 1) process.exit(1);",
      ),
    );
    expect(await reviewButton()).toMatchObject(stopped("End of 9"));
    expect(starts()).toHaveLength(9);
  }, 20_000);
  it("never ends for the number of restarts, for one file or for two in turn (S1, G1, G2)", async () => {
    writeButton();
    writeStorybook(
      runs(`
        if (start < 6) return change();
        if (start < 9) return change(start % 2 ? "button.tsx" : "button.css");
        console.error("End of " + start);
        setTimeout(() => process.exit(1), 500);`),
    );
    expect(await reviewButton()).toMatchObject(stopped("End of 9"));
    expect(starts()).toHaveLength(9);
  }, 30_000);
  it("stops during a restart", async () => {
    writeButton();
    writeStorybook(
      runs(
        "change();",
        "if (start === 2) { setInterval(() => {}, 1000); return; }",
      ),
    );
    const before = process.listeners("SIGINT");
    const running = reviewButton();
    await vi.waitFor(() => expect(starts()).toHaveLength(2), 15_000);
    const [stop] = process
      .listeners("SIGINT")
      .filter((listener) => !before.includes(listener));
    stop?.("SIGINT");
    expect(await running).toMatchObject({
      code: 0,
      result: { diagnostics: [] },
    });
  }, 20_000);
  it("names the line that an app of its own Storybook config needs", async () => {
    writeProject();
    writeStorybook(`
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
require("node:http").createServer((_, response) => response.end("<p>")).listen(port, "127.0.0.1", () => {
  console.log("Local: http://127.0.0.1:" + port + "/");
});
`);
    expect(await review()).toMatchObject({
      code: 3,
      result: {
        diagnostics: [
          {
            id: "review.addon-missing",
            fix: 'Add "@devdogsuga/design-kit/storybook/preset" to addons in .storybook/main.ts.',
          },
        ],
      },
    });
  }, 20_000);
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
  console.log("Local: http://127.0.0.1:" + port + "/");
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
