import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReviewBundle } from "../../src/bundle/bundle-file";
import {
  digestOfFiles,
  formatBundle,
  hashFiles,
  isInside,
  measureFolder,
  overlap,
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

    it("keeps one that someone changes right before its move", async () => {
      await run("1");
      await run("2");
      const answer = await run("3", (from, to) => {
        if (from === path(keptName("1")))
          write(`${keptName("1")}/a.txt`, "mine");
        renameSync(from, to);
      });
      const [work = ""] = names();
      expect(answer).toEqual({
        kind: "written",
        kept: {
          replaced: path(keptName("2")),
          changed: [path(`${work}/${keptName("1")}`)],
        },
      });
      expect(names()).toEqual([work, keptName("2"), "out"]);
      expect(read(`${work}/${keptName("1")}/a.txt`)).toBe("mine");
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
