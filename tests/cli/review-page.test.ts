import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../../src/cli/index";
import { runReviewPage } from "../../src/cli/review-page";
import { BASE, reviewFile, writeImages } from "../unit/publish-samples";
import { toPosixPath } from "../../src/core/stories";

const GATE = {
  designKitGate: 1,
  host: "local",
  repository: null,
  change: {
    ...{ id: "feat/card", url: null, head: "1".repeat(40), author: null },
    base: { branch: "main", commit: BASE },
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

  describe("the images before and after", () => {
    beforeEach(() => {
      const review = JSON.stringify(reviewFile());
      write("bundle/root/review.json", review);
      writeImages(path("bundle"));
    });

    it("come along", async () => {
      expect((await run()).diagnostics).toEqual([]);
      expect(filesOf("out/bundle/root/images")).toEqual([
        "out/bundle/root/images/1-after.png",
        "out/bundle/root/images/1-before.png",
      ]);
      expect(read("out/bundle/root/images.json")).toBe(
        read("bundle/root/images.json"),
      );
      // The next run knows its own files.
      expect((await run()).ok).toBe(true);
    });

    it("leave out only the one that is wrong, and what nobody named", async () => {
      write("bundle/root/images/1-before.png", "<svg>");
      write("bundle/root/images/9-after.png", "extra");
      expect(await run()).toMatchObject({
        ok: true,
        diagnostics: [
          {
            ...{ id: "review-page.images-refused", severity: "warning" },
            message:
              "The image 1-before.png of the app at the root is left out, because it is no PNG image.",
          },
        ],
      });
      expect(readdirSync(path("out/bundle/root/images"))).toEqual([
        "1-after.png",
      ]);
    });

    it("stay out when they are of another commit", async () => {
      const other = JSON.stringify(reviewFile("", null));
      write("bundle/root/review.json", other);
      expect(await run()).toMatchObject({
        ok: true,
        diagnostics: [
          {
            id: "review-page.images-refused",
            message: expect.stringContaining("it is for another commit"),
          },
        ],
      });
      expect(readdirSync(path("out/bundle/root")).sort()).toEqual([
        ...["review.json", "storybook"],
      ]);
    });

    it.skipIf(process.platform === "win32")("follow no link", async () => {
      write("secret/1-after.png", read("bundle/root/images/1-after.png"));
      write("secret/1-before.png", "secret");
      rmSync(path("bundle/root/images/1-after.png"));
      symlinkSync(
        path("secret/1-after.png"),
        path("bundle/root/images/1-after.png"),
      );
      expect((await run()).diagnostics).toHaveLength(1);
      expect(readdirSync(path("out/bundle/root/images"))).toEqual([
        "1-before.png",
      ]);
      rmSync(path("bundle/root/images"), { recursive: true });
      symlinkSync(path("secret"), path("bundle/root/images"));
      await run();
      expect(existsSync(path("out/bundle/root/images"))).toBe(false);
    });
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
    const second = await run();
    expect(second).toMatchObject({ ok: true, updated: ["out"] });
    expect(readdirSync(path("out/bundle/root/storybook/assets"))).toEqual([
      "b.js",
    ]);
    const old = second.diagnostics.find(
      ({ id }) => id === "review-page.old-output",
    );
    const [kept = ""] = readdirSync(path(".")).filter((name) =>
      name.startsWith(".out.old-"),
    );
    expect(old?.message).toContain(path(kept));
    // A program that had the file open saves it now.
    write(`${kept}/index.html`, "mine");
    expect((await run()).diagnostics).toContainEqual(
      expect.objectContaining({
        ...{ id: "review-page.old-output-changed", severity: "warning" },
        message: expect.stringContaining(path(kept)) as string,
      }),
    );
    expect(read(`${kept}/index.html`)).toBe("mine");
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

  it.each(["index.html", "bundle/root/storybook/assets/a.js"])(
    "refuses a folder where %s has an edit of the same length",
    async (name) => {
      await run();
      const text = read(`out/${name}`).replace(/^./, "X");
      write(`out/${name}`, text);
      expect((await run()).exitCode).toBe(4);
      expect(read(`out/${name}`)).toBe(text);
    },
  );

  it("refuses a folder with a changed list of its files", async () => {
    await run();
    const list = read("out/written-files.json").replace("{", '{"mine":"1",');
    write("out/written-files.json", list);
    expect((await run()).exitCode).toBe(4);
    expect(read("out/written-files.json")).toBe(list);
  });

  it.skipIf(process.platform === "win32")(
    "never walks through a link that leads back",
    async () => {
      symlinkSync(root, path("bundle/root/storybook/up"));
      expect((await run()).diagnostics).toMatchObject([
        { id: "review-page.bundle-refused" },
      ]);
      symlinkSync(root, path("out/up"));
      expect((await run()).diagnostics).toMatchObject([
        {
          id: "review-page.folder-not-empty",
          message: expect.stringContaining('"up"'),
        },
      ]);
    },
  );

  it("leaves out an app whose folder is a file, and goes on", async () => {
    rmSync(path("bundle/root"), { recursive: true });
    write("bundle/root", "No folder.");
    expect(await run()).toMatchObject({
      ok: true,
      diagnostics: [{ id: "review-page.bundle-refused" }],
    });
    expect(readdirSync(path("out/bundle"))).toEqual(["apps--web"]);
  });

  it("does not read a review.json that is over the limit", async () => {
    // The file has no content on the disk, and only its size counts.
    write("bundle/root/review.json", "");
    truncateSync(path("bundle/root/review.json"), 60_000_001);
    expect(await run()).toMatchObject({
      ok: true,
      diagnostics: [
        {
          id: "review-page.bundle-refused",
          message: expect.stringContaining("too large"),
        },
      ],
    });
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

  it.skipIf(process.platform === "win32")(
    "finds the bundles behind a link too",
    async () => {
      symlinkSync(root, path("link"));
      expect(await run({ out: "link/bundle/root/out" })).toMatchObject({
        exitCode: 2,
        diagnostics: [{ id: "review-page.folders-overlap" }],
      });
    },
  );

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
