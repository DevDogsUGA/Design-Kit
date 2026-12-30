/** The changed files of a pull request, their diffs, and what no hash covers. */
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Commits, listChangedFiles, readDiffs } from "../../src/gate/diff";
import { describeUncovered } from "../../src/gate/uncovered";

/** It has no links without a right for them, and refuses some names. */
const isWindows = process.platform === "win32";

let folder: string;
let base: string;

const git = (...args: string[]) =>
  execFileSync(
    "git",
    [
      ...["-c", "user.name=Ada", "-c", "user.email=ada@example.com"],
      ...["-c", "core.autocrlf=false", "-C", folder, ...args],
    ],
    { encoding: "utf8" },
  ).trim();
const write = (path: string, content: string | Buffer) => {
  mkdirSync(dirname(join(folder, path)), { recursive: true });
  writeFileSync(join(folder, path), content);
};
const commit = () => {
  git("add", "--all", "--force");
  git("commit", "--quiet", "--no-gpg-sign", "--allow-empty", "-m", "Work");
  return git("rev-parse", "HEAD");
};
const done = (): Commits => ({ base, head: commit() });

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "design-kit-changes-"));
  execFileSync("git", ["init", "--quiet", folder]);
  write("a.txt", "one\ntwo\n");
  write("gone.txt", "bye\n");
  write("moved.txt", "1\n2\n3\n4\n5\n6\n7\n8\n");
  base = commit();
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

async function diffsOf(commits: Commits) {
  const files = await listChangedFiles(folder, commits);
  return Object.fromEntries(await readDiffs(folder, files));
}

describe("readDiffs", () => {
  it("has each kind of change", async () => {
    write("a.txt", "one\n2\n");
    rmSync(join(folder, "gone.txt"));
    renameSync(join(folder, "moved.txt"), join(folder, "new-name.txt"));
    write("added.txt", "x");
    write("empty.txt", "");
    expect(await diffsOf(done())).toEqual({
      "a.txt": {
        ...{ path: "a.txt", oldPath: "a.txt", isRemoved: false, kind: "text" },
        diff: "@@ -1,2 +1,2 @@\n one\n-two\n+2\n",
      },
      "added.txt": {
        ...{ path: "added.txt", oldPath: null, isRemoved: false, kind: "text" },
        diff: "@@ -0,0 +1 @@\n+x\n\\ No newline at end of file\n",
      },
      "empty.txt": {
        ...{ path: "empty.txt", oldPath: null, isRemoved: false, kind: "text" },
        diff: "",
      },
      "gone.txt": {
        ...{ path: "gone.txt", oldPath: "gone.txt", isRemoved: true },
        ...{ kind: "text", diff: "@@ -1 +0,0 @@\n-bye\n" },
      },
      "new-name.txt": {
        ...{ path: "new-name.txt", oldPath: "moved.txt", isRemoved: false },
        ...{ kind: "text", diff: "" },
      },
    });
  });

  it("shows a text that the pull request calls binary", async () => {
    write(".gitattributes", "*.txt binary\n");
    write("a.txt", "one\nHIDDEN\n");
    expect((await diffsOf(done()))["a.txt"]).toMatchObject({
      kind: "text",
      diff: expect.stringContaining("+HIDDEN"),
    });
  });

  it("leaves out what is binary or too large", async () => {
    write("image.png", Buffer.from([1, 0, 2]));
    write("a.txt", Buffer.from([1, 0, 3]));
    write("large.txt", "x".repeat(200_001));
    const diffs = await diffsOf(done());
    expect(diffs["image.png"]).toMatchObject({ reason: "binary" });
    expect(diffs["a.txt"]).toMatchObject({ reason: "binary" });
    expect(diffs["large.txt"]).toMatchObject({ reason: "too-large" });
  });

  it.skipIf(isWindows)(
    "shows where a link leads, and nothing from there",
    async () => {
      rmSync(join(folder, "a.txt"));
      symlinkSync("/etc/hostname", join(folder, "a.txt"));
      expect((await diffsOf(done()))["a.txt"]).toMatchObject({
        kind: "text",
        diff: expect.stringContaining("+/etc/hostname\n"),
      });
    },
  );

  it.skipIf(isWindows)("reads names with every character", async () => {
    for (const name of ["a\nb.txt", "-p", ":(glob)*", "$(x) `y`", "\t"])
      write(name, "x\n");
    expect(Object.keys(await diffsOf(done())).sort()).toEqual(
      ["a\nb.txt", "-p", ":(glob)*", "$(x) `y`", "\t"].sort(),
    );
  });
});

describe("describeUncovered", () => {
  const notesOf = async (covered: string[] = []) =>
    describeUncovered(
      folder,
      await listChangedFiles(folder, done()),
      new Set(covered),
    );

  it.each([
    ["pnpm-lock.yaml", "lockfile"],
    ["apps/web/bun.lock", "lockfile"],
    ["patches/react.patch", "patch"],
    ["pnpm-workspace.yaml", "settings of the package manager"],
    [".npmrc", "settings of the package manager"],
    ["apps/web/vite.config.ts", "Vite, PostCSS or Tailwind"],
    ["postcss.config.mjs", "Vite, PostCSS or Tailwind"],
    ["tailwind.config.js", "Vite, PostCSS or Tailwind"],
    ["apps/web/public/images/hero.png", "public folder"],
  ])("names %s", async (path, text) => {
    write(path, "x\n");
    const notes = await notesOf();
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(text);
    expect(notes[0]).toContain(path);
  });

  it("says nothing about other files, or about one that a hash covers", async () => {
    write("src/card.tsx", "x\n");
    write("tailwind.config.js", "x\n");
    expect(await notesOf(["tailwind.config.js"])).toEqual([]);
  });

  it("says that code can show a public file that a hash covers", async () => {
    write("public/a.png", "x\n");
    write("public/b.png", "x\n");
    const notes = await notesOf(["public/a.png"]);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatch(/no component names.*: public\/b\.png\.$/);
    expect(notes[1]).toMatch(/together in code.*: public\/a\.png\.$/);
  });

  it("names a config that moved away", async () => {
    write("vite.config.ts", "1\n2\n3\n4\n5\n");
    base = commit();
    renameSync(join(folder, "vite.config.ts"), join(folder, "old.txt"));
    expect((await notesOf()).join()).toContain("Vite, PostCSS or Tailwind");
  });

  it("names each package with another version", async () => {
    write(
      "package.json",
      JSON.stringify({
        dependencies: { react: "19.0.0", gone: "1.0.0", same: "1.0.0" },
      }),
    );
    base = commit();
    write(
      "package.json",
      JSON.stringify({
        scripts: { build: "x" },
        dependencies: { react: "19.1.0", same: "1.0.0", __proto__x: "1.0.0" },
        overrides: { same: "2.0.0" },
      }),
    );
    expect(await notesOf()).toEqual([
      'package.json asks for other packages or versions. No review hash covers this: "overrides" {"same":"2.0.0"} is new, __proto__x 1.0.0 is new, gone is gone, react from 19.0.0 to 19.1.0.',
    ]);
  });

  it("takes a package.json that is no JSON", async () => {
    write("package.json", "{");
    expect(await notesOf()).toEqual([]);
  });
});
