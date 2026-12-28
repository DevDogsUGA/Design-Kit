import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReviewBundle } from "../../src/bundle/bundle-file";
import {
  describeKept,
  describeRecovered,
  digestOfFiles,
  findEmptyFolder,
  formatBundle,
  hashFiles,
  isInside,
  isMountPoint,
  findRunAtWork,
  measureFolder,
  overlap,
  recoverOutput,
  refusalOfFolder,
  replaceFolder,
} from "../../src/bundle/output-folder";

let root: string;
const path = (name: string) => join(root, name);
const read = (name: string) => readFileSync(path(name), "utf8");
function write(name: string, text: string) {
  mkdirSync(dirname(path(name)), { recursive: true });
  writeFileSync(path(name), text);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-output-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const onUnix = it.skipIf(process.platform === "win32");

describe("the files of a folder", () => {
  it("have a digest over their paths and their content", () => {
    write("a/one.txt", "1");
    write("a/sub/two.txt", "2");
    const before = digestOfFiles(hashFiles(path("a")));
    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(digestOfFiles(hashFiles(path("a")))).toBe(before);
    // The same number of bytes.
    write("a/sub/two.txt", "3");
    expect(digestOfFiles(hashFiles(path("a")))).not.toBe(before);
    write("a/sub/two.txt", "2");
    renameSync(path("a/one.txt"), path("a/uno.txt"));
    expect(digestOfFiles(hashFiles(path("a")))).not.toBe(before);
  });

  it("have the usual SHA-256, also when they are read in parts", () => {
    write("a/large.txt", "0123456789".repeat(300_000));
    write("a/empty.txt", "");
    const files = hashFiles(path("a"));
    for (const name of ["large.txt", "empty.txt"])
      expect(files.get(name)).toBe(
        createHash("sha256")
          .update(readFileSync(path(`a/${name}`)))
          .digest("hex"),
      );
  });

  // The file has a hole, so it needs no space on the disk. On Windows it does.
  onUnix(
    "can be larger than what Node reads at once",
    { timeout: 60_000 },
    () => {
      write("a/film.mp4", "");
      truncateSync(path("a/film.mp4"), 2 ** 31 + 1);
      expect(hashFiles(path("a")).get("film.mp4")).toMatch(/^[0-9a-f]{64}$/);
    },
  );

  onUnix("are never those behind a link", () => {
    write("a/one.txt", "1");
    write("a/sub/two.txt", "2");
    symlinkSync(root, path("a/sub/up"));
    symlinkSync("loop", path("a/loop"));
    const files = hashFiles(path("a"));
    expect([...files.keys()].sort()).toEqual([
      ...["loop", "one.txt", "sub/two.txt", "sub/up"],
    ]);
    expect([files.get("loop"), files.get("sub/up")]).toEqual([null, null]);
    expect(digestOfFiles(files)).toBeNull();
    expect(measureFolder(path("a"))).toBeNull();
  });
});

describe("the folder of a bundle", () => {
  const writeBundle = () => {
    write("out/storybook/index.html", "<html>");
    const bundle = {
      ...{ designKitBundle: 1, kitVersion: "0.6.0", head: null, base: null },
      ...{ app: { name: "web", path: "" }, colorSchemes: ["light" as const] },
      devices: {
        desktop: { width: 1280, height: 800 },
        tablet: { width: 768, height: 1024 },
        phone: { width: 390, height: 844 },
      },
      ...{ items: [], design: null, storyTests: null, problems: [] },
      storybook: { files: 1, bytes: 6 },
      digests: { file: "", storybook: "", images: null },
    } satisfies ReviewBundle;
    write("out/review.json", formatBundle(path("out"), bundle));
  };

  it("can be replaced as long as nobody changed it", () => {
    writeBundle();
    expect(refusalOfFolder(path("out"))).toBeNull();
    write("out/images/mine.png", "mine");
    expect(refusalOfFolder(path("out"))).toContain("Something changed");
  });

  it("cannot when someone added an empty folder", () => {
    writeBundle();
    mkdirSync(path("out/storybook/mine"));
    expect(refusalOfFolder(path("out"))).toContain('"storybook/mine"');
    expect(existsSync(path("out/storybook/mine"))).toBe(true);
  });

  onUnix("cannot when it has a link, also where the bundle had nothing", () => {
    writeBundle();
    write("out/images/mine.png", "mine");
    symlinkSync("mine.png", path("out/images/link.png"));
    expect(refusalOfFolder(path("out"))).toContain('"images/link.png"');
    rmSync(path("out/images"), { recursive: true });
    symlinkSync(root, path("out/images"));
    expect(refusalOfFolder(path("out"))).toContain('"images"');
    rmSync(path("out/images"));
    symlinkSync("index.html", path("out/storybook/link.html"));
    expect(refusalOfFolder(path("out"))).toContain('"storybook/link.html"');
  });
});

describe("where a folder is", () => {
  it("is inside another one by whole names", () => {
    expect(isInside("/a/b", "/a")).toBe(true);
    expect(isInside("/a", "/a")).toBe(true);
    expect(isInside("/a/..b", "/a")).toBe(true);
    expect(isInside("/ab", "/a")).toBe(false);
    expect(isInside("/a", "/a/b")).toBe(false);
  });

  it("ignores the case on Windows", () => {
    expect(isInside("c:\\work\\Out\\x", "C:\\Work\\out", win32)).toBe(true);
    expect(isInside("D:\\work", "C:\\work", win32)).toBe(false);
  });

  onUnix("follows a link, also when the end does not exist yet", () => {
    mkdirSync(path("real/bundles"), { recursive: true });
    symlinkSync(path("real"), path("link"));
    expect(overlap(path("link/bundles/new/out"), path("real/bundles"))).toBe(
      true,
    );
    expect(overlap(path("real/bundles"), path("link"))).toBe(true);
    expect(overlap(path("link/other"), path("real/bundles"))).toBe(false);
  });
});

describe("replaceFolder", () => {
  const allow = () => null;
  const put =
    (text: string, problem: string | null = null) =>
    (folder: string) => {
      writeFileSync(join(folder, "a.txt"), text);
      return Promise.resolve(problem);
    };
  /** The name of a kept output with only the file `name`. */
  const keptName = (text: string, name = "a.txt") => {
    const hash = createHash("sha256").update(text).digest("hex");
    return `.out.old-${digestOfFiles(new Map([[name, hash]]))?.slice(0, 16)}`;
  };
  /** What is in `root`. A leftover of a run would be there too. */
  const names = () => readdirSync(root).sort();

  it("writes next to the output, and keeps the old one there", async () => {
    write("out/old.txt", "old");
    const answer = await replaceFolder({
      out: path("out"),
      refusal: allow,
      write: async (folder) => {
        expect(dirname(dirname(folder))).toBe(root);
        expect(read("out/old.txt")).toBe("old");
        return put("new")(folder);
      },
    });
    expect(answer).toEqual({
      kind: "written",
      kept: { replaced: path(keptName("old", "old.txt")), changed: [] },
    });
    expect(readdirSync(path("out"))).toEqual(["a.txt"]);
    expect(names()).toEqual([keptName("old", "old.txt"), "out"]);
  });

  it("keeps nothing of an empty folder", async () => {
    mkdirSync(path("out"));
    const options = { out: path("out"), refusal: allow, write: put("new") };
    expect(await replaceFolder(options)).toEqual({
      kind: "written",
      kept: { replaced: null, changed: [] },
    });
    expect(names()).toEqual(["out"]);
  });

  describe("with the output of earlier runs", () => {
    /** Only the text "mine" is of a person. */
    const refusal = (folder: string) =>
      existsSync(folder) &&
      readdirSync(folder).some(
        (name) => readFileSync(join(folder, name), "utf8") === "mine",
      )
        ? "Mine."
        : null;
    const run = (text: string, rename?: (from: string, to: string) => void) =>
      replaceFolder({
        ...{ out: path("out"), refusal, write: put(text) },
        ...(rename && { rename }),
      });

    it("keeps only the last one when nobody changed it", async () => {
      for (const text of ["1", "2", "3", "4"]) await run(text);
      expect(names()).toEqual([keptName("3"), "out"]);
      expect(read(`${keptName("3")}/a.txt`)).toBe("3");
      expect(read("out/a.txt")).toBe("4");
    });

    it("keeps one when two runs write the same", async () => {
      for (const text of ["1", "1", "1"]) await run(text);
      expect(names()).toEqual([keptName("1"), "out"]);
    });

    onUnix("keeps a save through a file that was open", async () => {
      await run("1");
      const file = openSync(path("out/a.txt"), "r+");
      expect(await run("2")).toMatchObject({ kind: "written" });
      writeSync(file, "mine", 0);
      closeSync(file);
      const changed = [path(keptName("1"))];
      expect(await run("3")).toEqual({
        ...{ kind: "written" },
        kept: { replaced: path(keptName("2")), changed },
      });
      expect(await run("4")).toEqual({
        ...{ kind: "written" },
        kept: { replaced: path(keptName("3")), changed },
      });
      expect(read(`${keptName("1")}/a.txt`)).toBe("mine");
      expect(names()).toEqual([keptName("1"), keptName("3"), "out"].toSorted());
    });

    it("keeps a save right after the last look at the old output", async () => {
      await run("1");
      await run("2", (from, to) => {
        if (to === path("out"))
          writeFileSync(join(dirname(from), "old/a.txt"), "mine");
        renameSync(from, to);
      });
      const changed = [path(keptName("1"))];
      expect(await run("3")).toEqual({
        ...{ kind: "written" },
        kept: { replaced: path(keptName("2")), changed },
      });
      expect(read(`${keptName("1")}/a.txt`)).toBe("mine");
    });

    it("keeps one that someone changes right before its move", async () => {
      await run("1");
      await run("2");
      const answer = await run("3", (from, to) => {
        if (from === path(keptName("1")))
          write(`${keptName("1")}/a.txt`, "mine");
        renameSync(from, to);
      });
      // It goes back to where the person had it.
      const changed = [path(keptName("1"))];
      expect(answer).toEqual({
        kind: "written",
        kept: { replaced: path(keptName("2")), changed },
      });
      expect(names()).toEqual([keptName("1"), keptName("2"), "out"].toSorted());
      expect(read(`${keptName("1")}/a.txt`)).toBe("mine");
    });

    it("says where one is that it cannot move back", async () => {
      await run("1");
      await run("2");
      const answer = await run("3", (from, to) => {
        if (from === path(keptName("1")))
          write(`${keptName("1")}/a.txt`, "mine");
        if (to === path(keptName("1"))) throw new Error("It is locked.");
        renameSync(from, to);
      });
      const [work = ""] = names();
      expect(answer).toMatchObject({
        kept: {
          replaced: path(keptName("2")),
          changed: [path(`${work}/${keptName("1")}`)],
        },
      });
      expect(read(`${work}/${keptName("1")}/a.txt`)).toBe("mine");
    });

    it("leaves one that it cannot move to the next run", async () => {
      await run("1");
      await run("2");
      const answer = await run("3", (from, to) => {
        if (from === path(keptName("1"))) throw new Error("It is locked.");
        renameSync(from, to);
      });
      expect(answer).toMatchObject({
        kept: { replaced: path(keptName("2")), changed: [] },
      });
      await run("4");
      expect(names()).toEqual([keptName("3"), "out"]);
    });

    it.each(["before the look", "right before the move"])(
      "keeps one that got an empty folder %s",
      async (when) => {
        const mine = `${keptName("1")}/mine`;
        await run("1");
        await run("2");
        if (when === "before the look") mkdirSync(path(mine));
        const answer = await run("3", (from, to) => {
          if (from === path(keptName("1")) && !existsSync(path(mine)))
            mkdirSync(path(mine));
          renameSync(from, to);
        });
        expect(answer).toMatchObject({
          kept: { changed: [path(keptName("1"))] },
        });
        expect(existsSync(path(mine))).toBe(true);
      },
    );

    onUnix(
      "keeps a link in its place, and what the link leads to",
      async () => {
        await run("1");
        await run("2");
        renameSync(path(keptName("1")), path("archive"));
        symlinkSync(path("archive"), path(keptName("1")));
        expect(await run("3")).toMatchObject({
          kept: { changed: [path(keptName("1"))] },
        });
        expect(readlinkSync(path(keptName("1")))).toBe(path("archive"));
        expect(read("archive/a.txt")).toBe("1");
      },
    );

    it("does not say that a folder with such a name is an old output", () => {
      const [found] = describeKept("bundle", {
        ...{ replaced: null, changed: [path("a")] },
      });
      expect(found).toMatchObject({
        ...{ id: "bundle.old-output-changed", severity: "warning" },
        message: expect.stringContaining(path("a")),
      });
      expect(found?.message).toContain("may be yours");
      expect(found?.message).not.toContain("changed the output");
    });

    it("says where the old one is when it cannot move it", async () => {
      await run("1");
      const answer = await run("2", (from, to) => {
        if (to === path(keptName("1"))) throw new Error("It is locked.");
        renameSync(from, to);
      });
      const [work = ""] = names();
      const kept = { replaced: path(`${work}/old`), changed: [] };
      expect(answer).toEqual({ kind: "written", kept });
      expect(read(`${work}/old/a.txt`)).toBe("1");
      expect(read("out/a.txt")).toBe("2");
    });

    it("never touches a folder of a person with a similar name", async () => {
      const others = [".out.old", ".out.old-2", ".out.old-0123456789abcdef"];
      for (const name of others) write(`${name}/a.txt`, "1");
      for (const text of ["1", "2", "3"]) await run(text);
      expect(names()).toEqual([...others, keptName("2"), "out"].toSorted());
      for (const name of others) expect(read(`${name}/a.txt`)).toBe("1");
    });
  });

  it("creates the folders above a new output", async () => {
    const out = path("x/y/out");
    await replaceFolder({ out, refusal: allow, write: put("new") });
    expect(read("x/y/out/a.txt")).toBe("new");
  });

  it("leaves the old output after a problem or an error", async () => {
    write("out/old.txt", "old");
    const out = path("out");
    expect(
      await replaceFolder({ out, refusal: allow, write: put("new", "No.") }),
    ).toEqual({ kind: "failed", problem: "No." });
    const failing = () => Promise.reject(new Error("The disk is full."));
    await expect(
      replaceFolder({ out, refusal: allow, write: failing }),
    ).rejects.toThrow("full");
    expect(readdirSync(out)).toEqual(["old.txt"]);
    expect(names()).toEqual(["out"]);
  });

  it("checks the old output again before it replaces it", async () => {
    write("out/old.txt", "old");
    const answer = await replaceFolder({
      out: path("out"),
      refusal: () => (existsSync(path("out/mine.txt")) ? "Mine." : null),
      write: async (folder) => {
        write("out/mine.txt", "mine");
        return put("new")(folder);
      },
    });
    expect(answer).toEqual({ kind: "refused", reason: "Mine." });
    expect(read("out/mine.txt")).toBe("mine");
    expect(names()).toEqual(["out"]);
  });

  describe("with an edit between the last look and the first move", () => {
    const refusal = (folder: string) =>
      readFileSync(join(folder, "old.txt"), "utf8") === "old" ? null : "Mine.";
    /** Saves the edit right before the first move. Then `fails` moves fail. */
    const editFirst = (fails: number) => {
      let moves = 0;
      return (from: string, to: string) => {
        moves += 1;
        if (moves === 1) write("out/old.txt", "mine");
        else if (moves <= 1 + fails) throw new Error("It is locked.");
        renameSync(from, to);
      };
    };
    const replace = (rename: (from: string, to: string) => void) =>
      replaceFolder({ out: path("out"), refusal, write: put("new"), rename });

    it("moves the old output back and refuses", async () => {
      write("out/old.txt", "old");
      expect(await replace(editFirst(0))).toEqual({
        ...{ kind: "refused", reason: "Mine." },
      });
      expect(readdirSync(path("out"))).toEqual(["old.txt"]);
      expect(read("out/old.txt")).toBe("mine");
      expect(names()).toEqual(["out"]);
    });

    it("keeps the old output, and says where, when it cannot move back", async () => {
      write("out/old.txt", "old");
      const error: unknown = await replace(editFirst(1)).catch(
        (reason: unknown) => reason,
      );
      const [left = ""] = names();
      expect(names()).toHaveLength(1);
      expect(read(`${left}/old/old.txt`)).toBe("mine");
      expect(String(error)).toContain(join(root, left, "old"));
      expect(String(error)).toContain("Mine.");
    });

    it("moves the old output back when nobody can read it", async () => {
      write("out/old.txt", "old");
      let looks = 0;
      const failing = () => {
        looks += 1;
        if (looks > 1) throw new Error("It is unreadable.");
        return null;
      };
      await expect(
        replaceFolder({
          out: path("out"),
          refusal: failing,
          write: put("new"),
        }),
      ).rejects.toThrow("unreadable");
      expect(read("out/old.txt")).toBe("old");
      expect(names()).toEqual(["out"]);
    });
  });

  describe("after a run that was killed", () => {
    /** Only the text "mine" is of a person. */
    const refusal = (folder: string) =>
      existsSync(folder) &&
      readdirSync(folder).some(
        (name) => readFileSync(join(folder, name), "utf8") === "mine",
      )
        ? "Mine."
        : null;
    /** The name of the work folder that a run of now has. */
    let work = "";
    const run = (text: string, out = "out") =>
      replaceFolder({
        ...{ out: path(out), refusal },
        write: (folder) => {
          work = basename(dirname(folder));
          return put(text)(folder);
        },
      });
    const recover = (out = "out") => recoverOutput(path(out));
    const nothing = { isRestored: false, left: [] };
    /** The work folder of a run in the process `pid`, as its name says. */
    const workOf = (pid: number, began = "00000000") => {
      const [, start = ""] = /^(.*-)\d+-[0-9a-f]{8}-\w+$/.exec(work) ?? [];
      return `${start}${pid}-${began}-abcdef`;
    };
    const { pid: dead } = spawnSync(process.execPath, ["--version"]);

    beforeEach(async () => {
      await run("1");
    });

    it("puts the old output back when no output is there", () => {
      mkdirSync(path(workOf(dead)));
      renameSync(path("out"), path(`${workOf(dead)}/old`));
      expect(recover()).toEqual({ isRestored: true, left: [] });
      expect(read("out/a.txt")).toBe("1");
      expect(names()).toEqual(["out"]);
      expect(recover()).toEqual(nothing);
    });

    it("puts it back with the edits of a person", () => {
      rmSync(path("out"), { recursive: true });
      write(`${workOf(dead)}/old/a.txt`, "mine");
      expect(recover().isRestored).toBe(true);
      expect(read("out/a.txt")).toBe("mine");
    });

    it("deletes nothing that the run left, and names its folder", async () => {
      const folder = workOf(dead);
      write(`${folder}/new/a.txt`, "half");
      write(`${folder}/old/a.txt`, "0");
      write(`${folder}/${keptName("0")}/a.txt`, "0");
      const left = [
        {
          ...{ path: path(folder), mayBeAtWork: false },
          names: [keptName("0"), "new", "old"],
        },
      ];
      // Each run says it until the person deletes the folder.
      for (let time = 0; time < 2; time += 1) {
        expect(recover()).toEqual({ isRestored: false, left });
        await run("1");
      }
      expect(read(`${folder}/new/a.txt`)).toBe("half");
      expect(read(`${folder}/old/a.txt`)).toBe("0");
      expect(read(`${folder}/${keptName("0")}/a.txt`)).toBe("0");
      const [found] = describeRecovered("bundle", "out", recover());
      expect(found).toMatchObject({
        ...{ id: "bundle.stopped-run", severity: "warning" },
        message: expect.stringContaining(path(folder)),
        fix: expect.stringContaining("delete the folder yourself"),
      });
      expect(found?.message).toContain("was stopped");
      expect(found?.message).toContain("may not be complete");
    });

    it("deletes no unfinished output, also when it put the old one back", () => {
      const folder = workOf(dead);
      write(`${folder}/new/a.txt`, "half");
      renameSync(path("out"), path(`${folder}/old`));
      const left = [{ path: path(folder), names: ["new"], mayBeAtWork: false }];
      expect(recover()).toEqual({ isRestored: true, left });
      expect(read("out/a.txt")).toBe("1");
      expect(read(`${folder}/new/a.txt`)).toBe("half");
    });

    it("only names the folder of a run that may be at work", () => {
      // No one knows when that process began.
      const running = workOf(process.ppid);
      const elsewhere = workOf(dead).replace(
        /^(\.design-kit-[0-9a-f]{8}-)[0-9a-f]{8}/,
        "$1ffffffff",
      );
      expect(elsewhere).toContain("ffffffff");
      for (const [folder, state] of [
        [running, "maybe"],
        [elsewhere, "no"],
      ] as const) {
        // Such a run can have made its folder a moment ago.
        mkdirSync(path(folder));
        expect(findRunAtWork(path("out"))).toBe(state);
        expect(recover()).toEqual(nothing);
        expect(existsSync(path(folder))).toBe(true);
        for (const names of [["new"], ["new", "old"]]) {
          write(`${folder}/${names.at(-1)}/a.txt`, "0");
          const found = recover();
          expect(found).toEqual({
            isRestored: false,
            left: [{ path: path(folder), names, mayBeAtWork: true }],
          });
          expect(describeRecovered("bundle", "out", found)).toMatchObject([
            {
              ...{ id: "bundle.stopped-run", severity: "warning" },
              message: expect.stringContaining("cannot tell"),
            },
          ]);
        }
        expect(read(`${folder}/old/a.txt`)).toBe("0");
        rmSync(path(folder), { recursive: true });
      }
    });

    it("never touches the folder of a run at work", async () => {
      expect(findRunAtWork(path("out"))).toBe("no");
      const other = await replaceFolder({
        ...{ out: path("out"), refusal },
        write: async (folder) => {
          await put("2")(folder);
          expect(recover()).toEqual(nothing);
          expect(findRunAtWork(path("out"))).toBe("yes");
          expect(findRunAtWork(path("other"))).toBe("no");
          expect(readdirSync(folder)).toEqual(["a.txt"]);
          return null;
        },
      });
      expect(other.kind).toBe("written");
      expect(findRunAtWork(path("out"))).toBe("no");
    });

    it.runIf(process.platform === "linux")(
      "knows a new process that got the id of the dead one",
      () => {
        const folders = [
          workOf(process.ppid, "0123abcd"),
          // The run before this one can have had the id of this process.
          workOf(process.pid, "0123abcd"),
        ];
        for (const folder of folders) write(`${folder}/new/a.txt`, "half");
        expect(recover().left.map(({ mayBeAtWork }) => mayBeAtWork)).toEqual([
          ...[false, false],
        ]);
      },
    );

    it("never touches the folder of another output", async () => {
      rmSync(path("out"), { recursive: true });
      write(`${workOf(dead)}/old/a.txt`, "1");
      const folder = workOf(dead);
      await run("2", "other");
      expect(recover("other")).toEqual(nothing);
      expect(read(`${folder}/old/a.txt`)).toBe("1");
      expect(existsSync(path("out"))).toBe(false);
    });

    it("never touches a folder of a person with a similar name", () => {
      const others = [".design-kit-notes", ".design-kit-abcdef", ".design-kit"];
      for (const name of others) write(`${name}/old/a.txt`, "1");
      expect(recover()).toEqual(nothing);
      for (const name of others) expect(read(`${name}/old/a.txt`)).toBe("1");
    });
  });

  describe("on a mount point", () => {
    it.runIf(process.platform === "linux")("knows one before the build", () => {
      expect(isMountPoint("/proc")).toBe(true);
      expect(isMountPoint(root)).toBe(false);
      expect(isMountPoint(path("none"))).toBe(false);
    });

    it.each(["EBUSY", "EXDEV"])(
      "says what to do when the first move fails with %s",
      async (code) => {
        write("out/old.txt", "old");
        const rename = () => {
          throw Object.assign(new Error(`${code}: rename`), { code });
        };
        const options = { out: path("out"), refusal: allow, rename };
        await expect(
          replaceFolder({ ...options, write: put("new") }),
        ).rejects.toThrow("Pass a folder inside it as --out");
        expect(read("out/old.txt")).toBe("old");
        expect(names()).toEqual(["out"]);
      },
    );
  });

  it("leaves no empty folder in the output", async () => {
    await replaceFolder({
      ...{ out: path("out"), refusal: allow },
      write: async (folder) => {
        mkdirSync(join(folder, "a/b/c"), { recursive: true });
        mkdirSync(join(folder, "d/e"), { recursive: true });
        writeFileSync(join(folder, "d/one.txt"), "1");
        return put("new")(folder);
      },
    });
    expect(readdirSync(path("out"), { recursive: true }).sort()).toEqual([
      ...["a.txt", "d", join("d", "one.txt")],
    ]);
    expect(findEmptyFolder(path("out"))).toBeNull();
    mkdirSync(path("out/d/mine"));
    expect(findEmptyFolder(path("out"))).toBe("d/mine");
  });

  onUnix(
    "keeps the permissions of the folder, and tells about others",
    async () => {
      const run = () =>
        replaceFolder({ out: path("out"), refusal: allow, write: put("new") });
      const modeOf = (name: string) => statSync(path(name)).mode & 0o777;
      await run();
      const usual = modeOf("out/a.txt");
      chmodSync(path("out"), 0o711);
      expect(await run()).not.toMatchObject({ kept: { hasOtherModes: true } });
      expect(modeOf("out")).toBe(0o711);
      chmodSync(path("out/a.txt"), 0o600);
      expect(await run()).toMatchObject({ kept: { hasOtherModes: true } });
      expect(modeOf("out/a.txt")).toBe(usual);
      // The kept output still has what the person set.
      const [kept = ""] = names();
      expect(modeOf(`${kept}/a.txt`)).toBe(0o600);
    },
  );

  /** Fails from the second move on, `times` times. */
  const failingRename = (times: number) => {
    let moves = 0;
    return (from: string, to: string) => {
      moves += 1;
      if (moves > 1 && moves <= 1 + times) throw new Error("It is locked.");
      renameSync(from, to);
    };
  };

  it("moves the old output back when the second move fails", async () => {
    write("out/old.txt", "old");
    await expect(
      replaceFolder({
        ...{ out: path("out"), refusal: allow, write: put("new") },
        rename: failingRename(1),
      }),
    ).rejects.toThrow("locked");
    expect(read("out/old.txt")).toBe("old");
    expect(names()).toEqual(["out"]);
  });

  it("keeps the old output, and says where, when it cannot move it back", async () => {
    write("out/old.txt", "old");
    const error: unknown = await replaceFolder({
      ...{ out: path("out"), refusal: allow, write: put("new") },
      rename: failingRename(2),
    }).catch((reason: unknown) => reason);
    const [left = ""] = names();
    expect(names()).toHaveLength(1);
    expect(read(`${left}/old/old.txt`)).toBe("old");
    expect(String(error)).toContain(join(root, left, "old"));
  });
});
