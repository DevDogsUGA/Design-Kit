import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  digestOfPart,
  formatBundle,
  hashFiles,
  replaceFolder,
} from "../../src/bundle/output-folder";
import { runCli } from "../../src/cli/index";
import { runReviewPage } from "../../src/cli/review-page";
import type { CommandResult } from "../../src/core/cli-types";
import {
  BASE,
  publishedStorybook,
  reviewFile,
  writeImages,
} from "../unit/publish-samples";
import { toPosixPath } from "../../src/core/stories";
import { readShown } from "../../src/review/page/shown";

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
/** A path in the Storybook of the app at the root, in the page. */
const inPage = (name = "") =>
  join(publishedStorybook(path("out/bundle/root")), name);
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

const copyFolder = (from: string, to: string) =>
  cpSync(from, to, { recursive: true, verbatimSymlinks: true });
const run = (
  change: { gate?: string; bundle?: string; out?: string } = {},
  copy = copyFolder,
  hash = hashFiles,
  longestWait?: number,
) =>
  runReviewPage({
    ...{ cwd: root, yes: false, json: true, dryRun: false, copy, hash },
    ...(longestWait !== undefined && { longestWait }),
    gate: path(change.gate ?? "gate.json"),
    bundle: path(change.bundle ?? "bundle"),
    out: path(change.out ?? "out"),
    assets: path("assets"),
  });
/** Writes the `review.json` of the root app, with the digests of its files. */
const describeBuild = (head?: string | null) =>
  write(
    "bundle/root/review.json",
    formatBundle(path("bundle/root"), reviewFile("", head)),
  );
const filesOf = (folder: string) =>
  readdirSync(path(folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .map(toPosixPath)
    .map((file) => file.replace(/storybook-[0-9a-f]{16}/, "storybook-*"))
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
        "shown.json",
        "written-files.json",
        "bundle/apps--web/review.json",
        "bundle/apps--web/storybook-*/iframe.html",
        "bundle/root/review.json",
        "bundle/root/storybook-*/assets/a.js",
      ]
        .map((name) => `out/${name}`)
        .sort(),
    );
    expect(read("out/gate.json")).toBe(read("gate.json"));
  });

  describe("a bundle that something replaces meanwhile", () => {
    /** Puts a whole build in the place of the bundle, as `bundle` does. */
    function build(text: string) {
      rmSync(path("bundle/root"), { recursive: true, force: true });
      write("bundle/root/storybook/iframe.html", text);
      write("bundle/root/storybook/index.html", text);
      describeBuild();
    }
    /** What the page got of each part. `items` has the name of the build. */
    const got = () => [
      ...["iframe.html", "index.html"].map((name) =>
        readFileSync(inPage(name), "utf8"),
      ),
      JSON.parse(read("out/bundle/root/review.json")).digests.storybook ===
        JSON.parse(read("bundle/root/review.json")).digests.storybook,
    ];
    /** Copies one file, runs `then`, and copies the rest. */
    const interrupt = (then: () => void) => (from: string, to: string) => {
      if (!from.includes(join("bundle", "root"))) return copyFolder(from, to);
      mkdirSync(to, { recursive: true });
      cpSync(join(from, "iframe.html"), join(to, "iframe.html"));
      then();
      cpSync(join(from, "index.html"), join(to, "index.html"));
    };
    beforeEach(() => build("1"));

    it("is copied again when a new build came", async () => {
      let times = 0;
      const copy = interrupt(() => {
        times += 1;
        if (times === 1) build("2");
      });
      expect(await run({}, copy)).toMatchObject({ ok: true, diagnostics: [] });
      expect(times).toBe(2);
      expect(got()).toEqual(["2", "2", true]);
    });

    it("is copied again when it was gone for a moment", async () => {
      let times = 0;
      const copy = interrupt(() => {
        times += 1;
        if (times > 1) return;
        rmSync(path("bundle/root"), { recursive: true });
        setTimeout(() => build("2"), 100);
      });
      expect(await run({}, copy)).toMatchObject({ ok: true, diagnostics: [] });
      expect(got()).toEqual(["2", "2", true]);
    });

    /** A run of `bundle` that has moved the old output away. `end` ends it. */
    async function startRun() {
      let end = () => {};
      let hasMoved = () => {};
      const moved = new Promise<void>((done) => (hasMoved = done));
      const waiting = new Promise<void>((done) => (end = done));
      const run = replaceFolder({
        out: path("bundle/root"),
        refusal: () => null,
        async write(folder) {
          rmSync(path("bundle/root"), { recursive: true });
          hasMoved();
          await waiting;
          cpSync(path("next"), folder, { recursive: true });
          return null;
        },
      });
      await moved;
      return { end, run };
    }

    it("is waited for while its run is at work, however long that takes", async () => {
      build("2");
      copyFolder(path("bundle/root"), path("next"));
      build("1");
      const { end, run: other } = await startRun();
      let result: CommandResult | null = null;
      const page = run().then((answer) => (result = answer));
      // Much longer than the pause between two looks.
      await sleep(1500);
      expect(result).toBeNull();
      end();
      await other;
      expect(await page).toMatchObject({ ok: true, diagnostics: [] });
      expect(got()).toEqual(["2", "2", true]);
    });

    describe("while nobody can tell if its run still works, as on Windows", () => {
      /** The work folder of a process whose start the system does not tell. */
      let work: string;
      beforeEach(async () => {
        const { end, run: other } = await startRun();
        const [name = ""] = readdirSync(path("bundle")).filter((entry) =>
          entry.startsWith(".design-kit-"),
        );
        work = `bundle/${name.replace(/-\d+-[0-9a-f]{8}-/, `-${process.ppid}-00000000-`)}`;
        mkdirSync(path(work));
        mkdirSync(path("next"));
        end();
        await other;
        rmSync(path("bundle/root"), { recursive: true });
      });

      it("is waited for", async () => {
        const page = run();
        await sleep(600);
        build("2");
        rmSync(path(work), { recursive: true });
        expect(await page).toMatchObject({ ok: true, diagnostics: [] });
        expect(got()).toEqual(["2", "2", true]);
      });

      it("is left out after a while, because the run can be long gone", async () => {
        expect(await run({}, copyFolder, hashFiles, 300)).toMatchObject({
          ok: true,
          diagnostics: [{ id: "review-page.no-bundle" }],
        });
      });
    });

    it("is waited for only until a stop signal", async () => {
      const { end, run: other } = await startRun();
      const page = run();
      await sleep(50);
      process.emit("SIGTERM");
      expect(await page).toMatchObject({
        ...{ ok: false, exitCode: 1 },
        diagnostics: [{ id: "review-page.stopped", severity: "error" }],
      });
      expect(existsSync(path("out"))).toBe(false);
      expect(
        readdirSync(root).filter((name) => name.startsWith(".design-kit-")),
      ).toEqual([]);
      mkdirSync(path("next"));
      end();
      await other;
    });

    it("is copied again when a mixed copy fits a mixed look at it", async () => {
      let copies = 0;
      // The command has the review.json of build 1, and gets the files of 2.
      const copy = (from: string, to: string) => {
        if (from.includes(join("bundle", "root"))) copies += 1;
        if (copies === 1) build("2");
        copyFolder(from, to);
      };
      let looks = 0;
      const hash = (folder: string) => {
        if (folder !== path("bundle/root")) return hashFiles(folder);
        looks += 1;
        if (looks > 1) return hashFiles(folder);
        build("1");
        const file = hashFiles(folder).get("review.json") ?? null;
        build("2");
        return new Map([...hashFiles(folder), ["review.json", file]]);
      };
      expect(await run({}, copy, hash)).toMatchObject({
        ...{ ok: true, diagnostics: [] },
      });
      expect(looks).toBe(1);
      expect(got()).toEqual(["2", "2", true]);
    });

    it("stops the command when it never stands still", async () => {
      await run();
      const before = filesOf("out");
      let times = 1;
      const copy = interrupt(() => {
        times += 1;
        build(String(times));
      });
      expect(await run({}, copy)).toMatchObject({
        ...{ ok: false, exitCode: 1, created: [], updated: [] },
        diagnostics: [
          {
            ...{ id: "review-page.bundle-changing", severity: "error" },
            message: expect.stringContaining("parts of two builds"),
          },
        ],
      });
      // The page of the run before stays.
      expect(filesOf("out")).toEqual(before);
      expect(readFileSync(inPage("index.html"), "utf8")).toBe("1");
    });

    it("comes along with a warning when someone edited it before", async () => {
      write("bundle/root/storybook/index.html", "edited");
      expect(await run()).toMatchObject({
        ok: true,
        diagnostics: [
          {
            ...{ id: "review-page.bundle-changed", severity: "warning" },
            message: expect.stringContaining("the app at the root"),
          },
        ],
      });
      expect(readFileSync(inPage("index.html"), "utf8")).toBe("edited");
    });

    it("has a digest of the files that the page got, whatever it says", async () => {
      const shown = () => readShown(read("out/shown.json"));
      const claimed = () =>
        JSON.parse(read("out/bundle/root/review.json")).digests.storybook;
      await run();
      const first = claimed();
      expect([...shown().keys()]).toEqual(["root", "apps--web"]);
      expect(shown().get("root")).toBe(first);
      write("bundle/root/storybook/index.html", "edited");
      expect((await run()).ok).toBe(true);
      expect(claimed()).toBe(first);
      expect(shown().get("root")).not.toBe(first);
      expect(shown().get("root")).toBe(
        digestOfPart(hashFiles(path("bundle/root")), "storybook"),
      );
      // The page shows no previews of an app without a bundle.
      rmSync(path("bundle/root"), { recursive: true });
      expect((await run()).ok).toBe(true);
      expect([...shown().keys()]).toEqual(["apps--web"]);
    });
  });

  describe("the images before and after", () => {
    beforeEach(() => {
      writeImages(path("bundle"));
      describeBuild();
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
      describeBuild(null);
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
        ...["review.json", basename(inPage())],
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
    expect(readdirSync(inPage("assets"))).toEqual(["b.js"]);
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

  it("refuses a folder with an empty folder of someone else", async () => {
    mkdirSync(path("bundle/root/storybook/empty"));
    await run();
    // The copy leaves that one out, so each empty folder is of a person.
    expect(existsSync(inPage("empty"))).toBe(false);
    expect((await run()).ok).toBe(true);
    mkdirSync(path("out/mine"));
    expect(await run()).toMatchObject({
      exitCode: 4,
      diagnostics: [{ message: expect.stringContaining('"mine"') }],
    });
    expect(existsSync(path("out/mine"))).toBe(true);
  });

  it("puts the page back that a killed run moved away", async () => {
    let work = "";
    await run({}, (from, to) => {
      work =
        readdirSync(root).find((name) => /^\.design-kit-/.test(name)) ?? "";
      copyFolder(from, to);
    });
    const { pid } = spawnSync(process.execPath, ["--version"]);
    const left = work.replace(/-\d+-[0-9a-f]{8}-/, `-${pid}-00000000-`);
    expect(left).not.toBe(work);
    mkdirSync(path(left));
    renameSync(path("out"), path(`${left}/old`));
    expect(await run()).toMatchObject({
      ...{ ok: true, created: [], updated: ["out"] },
      diagnostics: [
        { id: "review-page.output-restored", severity: "info" },
        { id: "review-page.old-output" },
      ],
    });
    expect(existsSync(path(left))).toBe(false);
  });

  it.runIf(process.platform === "linux")(
    "says that a mount point cannot be the output",
    async () => {
      const result = await runReviewPage({
        ...{ cwd: root, yes: false, json: true, dryRun: false },
        ...{ gate: path("gate.json"), bundle: path("bundle"), out: "/proc" },
        assets: path("assets"),
      });
      expect(result).toMatchObject({
        exitCode: 2,
        diagnostics: [
          {
            id: "review-page.out-is-mount-point",
            fix: "Pass a folder inside it, such as --out /proc/review-page.",
          },
        ],
      });
    },
  );

  it.each(["the page", "a preview"])(
    "refuses a folder where %s has an edit of the same length",
    async (part) => {
      await run();
      const file =
        part === "the page" ? path("out/index.html") : inPage("assets/a.js");
      const text = readFileSync(file, "utf8").replace(/^./, "X");
      writeFileSync(file, text);
      expect((await run()).exitCode).toBe(4);
      expect(readFileSync(file, "utf8")).toBe(text);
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
