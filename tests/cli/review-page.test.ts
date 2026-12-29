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
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/index";
import { runReviewPage } from "../../src/cli/review-page";
import { toPosixPath } from "../../src/core/stories";

const GATE = {
  designKitGate: 1,
  host: "local",
  repository: null,
  change: {
    ...{ id: "feat/card", url: null, head: "1".repeat(40), author: null },
    base: { branch: "main", commit: "2".repeat(40) },
  },
  createdAt: "2026-12-27T10:00:00.000Z",
  authorCanApprove: false,
  apps: [
    { folder: ".", id: "root" },
    { folder: "apps/web", id: "apps--web" },
  ],
  ...{ items: [], otherFiles: [], notes: [] },
};
const PAGE = ["index.html", "page.css", "page.js", "studio.css"];

let root: string;
const path = (name: string) => join(root, name);
const read = (name: string) => readFileSync(path(name), "utf8");
function write(name: string, text: string) {
  mkdirSync(dirname(path(name)), { recursive: true });
  writeFileSync(path(name), text);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-page-")));
  for (const name of PAGE) write(`assets/${name}`, name);
  write("gate.json", JSON.stringify(GATE));
  write("bundle/root/review.json", "{}");
  write("bundle/root/storybook/assets/a.js", "a");
  write("bundle/apps--web/review.json", "{}");
  write("bundle/apps--web/storybook/iframe.html", "b");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const run = (change: { gate?: string; bundle?: string; out?: string } = {}) =>
  runReviewPage({
    ...{ cwd: root, yes: false, json: true, dryRun: false },
    gate: path(change.gate ?? "gate.json"),
    bundle: path(change.bundle ?? "bundle"),
    out: path(change.out ?? "out"),
    assets: path("assets"),
  });
const filesOf = (folder: string) =>
  readdirSync(path(folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .map(toPosixPath)
    .sort();

describe("design-kit review-page", () => {
  it("puts the page, gate.json and the bundle of each app together", async () => {
    write("bundle/root/notes.txt", "Not from Design-Kit.");
    write("bundle/other/review.json", "No app of gate.json.");
    const result = await run();
    expect(result).toMatchObject({
      ...{ command: "review-page", ok: true, exitCode: 0, diagnostics: [] },
      created: ["out"],
      nextSteps: [expect.stringContaining("Access-Control-Allow-Origin")],
    });
    expect(filesOf("out")).toEqual(
      [
        ...PAGE,
        "gate.json",
        "written-files.json",
        "bundle/apps--web/review.json",
        "bundle/apps--web/storybook/iframe.html",
        "bundle/root/review.json",
        "bundle/root/storybook/assets/a.js",
      ]
        .map((name) => `out/${name}`)
        .sort(),
    );
    expect(read("out/gate.json")).toBe(read("gate.json"));
  });

  it("leaves out an app without a bundle, and says so", async () => {
    rmSync(path("bundle/root"), { recursive: true });
    expect(await run()).toMatchObject({
      ok: true,
      diagnostics: [
        {
          id: "review-page.no-bundle",
          severity: "warning",
          message: expect.stringContaining("root"),
        },
      ],
    });
    expect(readdirSync(path("out/bundle"))).toEqual(["apps--web"]);
  });

  it.skipIf(process.platform === "win32")(
    "follows no link in a bundle",
    async () => {
      write("secret.txt", "secret");
      symlinkSync(path("secret.txt"), path("bundle/root/storybook/link.txt"));
      rmSync(path("bundle/apps--web/review.json"));
      symlinkSync(path("secret.txt"), path("bundle/apps--web/review.json"));
      const { diagnostics } = await run();
      expect(diagnostics.map(({ id }) => id)).toEqual([
        "review-page.bundle-refused",
        "review-page.bundle-refused",
      ]);
      expect(existsSync(path("out/bundle/root"))).toBe(false);
      expect(existsSync(path("out/bundle/apps--web"))).toBe(false);
    },
  );

  it("replaces its own files, with those of the new run only", async () => {
    await run();
    rmSync(path("bundle/root/storybook/assets/a.js"));
    write("bundle/root/storybook/assets/b.js", "bb");
    expect(await run()).toMatchObject({ ok: true, updated: ["out"] });
    expect(readdirSync(path("out/bundle/root/storybook/assets"))).toEqual([
      "b.js",
    ]);
  });

  it.each([
    ["a file of someone else", "out/notes.txt"],
    ["a file of someone else in a folder", "out/bundle/root/notes.txt"],
    ["a changed file", "out/index.html"],
  ])("refuses a folder with %s", async (_, name) => {
    await run();
    write(name, "mine, and longer than before");
    const before = filesOf("out");
    expect(await run()).toMatchObject({
      ...{ ok: false, exitCode: 4 },
      diagnostics: [{ id: "review-page.folder-not-empty" }],
    });
    expect(filesOf("out")).toEqual(before);
    expect(read(name)).toContain("mine");
  });

  it("refuses a folder that it never wrote", async () => {
    write("out/index.html", "mine");
    expect((await run()).exitCode).toBe(4);
    expect(read("out/index.html")).toBe("mine");
  });

  it("takes an empty folder", async () => {
    mkdirSync(path("out"));
    expect((await run()).ok).toBe(true);
  });

  it("refuses to write into the bundles, or to delete them", async () => {
    await run();
    for (const [bundle, out] of [
      ["bundle", "bundle/root/out"],
      ["bundle", "bundle"],
      ["out/bundle", "out"],
    ])
      expect(await run({ bundle, out })).toMatchObject({
        exitCode: 2,
        diagnostics: [{ id: "review-page.folders-overlap" }],
      });
    expect(existsSync(path("out/bundle/root/review.json"))).toBe(true);
    expect(existsSync(path("bundle/root/review.json"))).toBe(true);
  });

  it("refuses a gate.json that the page could not read", async () => {
    write("gate.json", '{ "designKitGate": 1 }');
    expect(await run()).toMatchObject({
      exitCode: 2,
      diagnostics: [{ id: "review-page.gate-invalid" }],
    });
    expect(await run({ gate: "none.json" })).toMatchObject({
      exitCode: 2,
      diagnostics: [{ id: "review-page.gate-invalid" }],
    });
    expect(existsSync(path("out"))).toBe(false);
  });

  it("leaves nothing after a failure", async () => {
    rmSync(path("assets/page.js"));
    await expect(run()).rejects.toThrow("page.js");
    expect(existsSync(path("out"))).toBe(false);
  });

  it("needs its three flags", async () => {
    vi.stubEnv("DESIGN_KIT_NO_UPDATE_CHECK", "1");
    let printed = "";
    vi.spyOn(process.stdout, "write").mockImplementation((text) => {
      printed += String(text);
      return true;
    });
    expect(await runCli(["review-page", "--json", "--out", path("out")])).toBe(
      2,
    );
    expect(JSON.parse(printed)).toMatchObject({
      command: "review-page",
      diagnostics: [{ id: "cli.invalid-arguments" }],
    });
  });
});
