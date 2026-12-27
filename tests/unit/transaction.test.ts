import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import type * as Fs from "node:fs";
import {
  chmodSync,
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileConflict,
  FileTransaction,
  runCommand,
  sha256,
  withFileTransaction,
} from "../../src/core/transaction";
import { recoverFiles } from "../../src/core/recovery";

const fault = vi.hoisted(() => ({
  /** Runs directly before a file appears at `path`. */
  beforePlace: undefined as ((path: string) => void) | undefined,
  hasNoLinks: false,
  /** `.design-kit` is on another disk than the app. */
  isOtherDisk: false,
  cannotDelete: undefined as ((path: string) => boolean) | undefined,
  beforeDelete: undefined as ((path: string) => void) | undefined,
  /** As on Windows, while a program has a file in the folder open. */
  cannotRenameFolders: false,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  return {
    ...actual,
    renameSync(from: string, to: string) {
      fault.beforePlace?.(to);
      if (fault.cannotRenameFolders && actual.statSync(from).isDirectory())
        throw Object.assign(new Error("in use"), { code: "EPERM" });
      const isInState = (path: string) =>
        path.split(/[\\/]/).includes(".design-kit");
      if (fault.isOtherDisk && isInState(from) !== isInState(to))
        throw Object.assign(new Error("another disk"), { code: "EXDEV" });
      actual.renameSync(from, to);
    },
    rmSync(path: string, options?: Fs.RmOptions) {
      if (fault.cannotDelete?.(path))
        throw Object.assign(new Error("in use"), { code: "EPERM" });
      fault.beforeDelete?.(path);
      actual.rmSync(path, options);
    },
    linkSync(from: string, to: string) {
      fault.beforePlace?.(to);
      if (fault.hasNoLinks)
        throw Object.assign(new Error("no links"), { code: "EPERM" });
      actual.linkSync(from, to);
    },
  };
});

let dir: string;
let signalHandlers: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "design-kit-transaction-"));
  signalHandlers = countSignalHandlers();
});
afterEach(() => {
  fault.beforePlace = undefined;
  fault.hasNoLinks = false;
  fault.isOtherDisk = false;
  fault.cannotDelete = undefined;
  fault.beforeDelete = undefined;
  fault.cannotRenameFolders = false;
  rmSync(dir, { recursive: true, force: true });
  expect(countSignalHandlers()).toBe(signalHandlers);
});

function countSignalHandlers(): number {
  return ["SIGINT", "SIGTERM", "SIGHUP"].reduce(
    (count, signal) => count + process.listenerCount(signal),
    0,
  );
}

function write(path: string, content: string | Buffer = ""): string {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

/** Every path below the temporary folder, with the bytes of each file. */
function readTree(): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);
        return [
          path.slice(dir.length + 1).replaceAll("\\", "/"),
          entry.isDirectory()
            ? "folder"
            : readFileSync(path).toString("base64"),
        ] as const;
      })
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

function project(): void {
  write("package.json", '{ "name": "app" }\n');
  write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  write("bun.lockb", Buffer.from([0, 255, 128, 10]));
  write("draft/button.tsx", "button\n");
  write("draft/nested/part.tsx", "part\n");
}

/** Changes files the way an installer does, without using the transaction. */
function changeEverything(): void {
  write("package.json", "changed");
  write("pnpm-lock.yaml", "changed");
  write("bun.lockb", "changed");
  write("draft/button.tsx", "changed");
  write("draft/card.tsx", "new");
  write("draft/new/deep/file.tsx", "new");
  rmSync(join(dir, "draft", "nested"), { recursive: true });
  write("src/hooks/use-mobile.ts", "new");
}

const snapshotPaths = () =>
  [
    "package.json",
    "pnpm-lock.yaml",
    "bun.lockb",
    "yarn.lock",
    "draft",
    "src/hooks",
  ].map((path) => join(dir, path));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Starts a Node process that runs `installer` inside a transaction. `send`
 * waits for the installer to change the lockfile, sends the signal to the
 * process, and returns the changed text after the process ends.
 */
function startInstaller(installer: string, options = {}) {
  // Node alone does not find a source file without its extension.
  const vite = import.meta.resolve("vite");
  const module = resolve(import.meta.dirname, "../../src/core/transaction.ts");
  const parent = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
        import { runnerImport } from ${JSON.stringify(vite)};
        const { module } = await runnerImport(${JSON.stringify(module)});
        const { FileTransaction, runCommand } = module;
        const transaction = new FileTransaction(${JSON.stringify(options)});
        transaction.snapshot("package.json", "pnpm-lock.yaml", "draft");
        await runCommand(process.execPath, ["-e", ${JSON.stringify(installer)}]);
        console.log("The process survived.");
      `,
    ],
    { cwd: dir, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  parent.stdout.on("data", (chunk) => (output += chunk));
  parent.stderr.on("data", (chunk) => (output += chunk));
  const closed = new Promise<NodeJS.Signals | null>((done) =>
    parent.on("close", (_code, endedBy) => done(endedBy)),
  );
  return async (signal: NodeJS.Signals): Promise<string> => {
    const lockfile = join(dir, "pnpm-lock.yaml");
    const original = readFileSync(lockfile, "utf8");
    let changed = "";
    await vi.waitFor(
      () => {
        changed = readFileSync(lockfile, "utf8");
        expect(changed, output).not.toBe("");
        expect(changed, output).not.toBe(original);
      },
      { timeout: 10_000 },
    );
    parent.kill(signal);
    expect(await closed, output).toBe(signal);
    expect(output).not.toContain("survived");
    return changed;
  };
}

describe("sha256", () => {
  it("returns lowercase hex for text and bytes", () => {
    const expected = createHash("sha256").update("é").digest("hex");
    expect(sha256("é")).toBe(expected);
    expect(sha256(Buffer.from("é"))).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("runCommand", () => {
  it("captures output and the exit code", async () => {
    const result = await runCommand(process.execPath, [
      "-e",
      "process.stdout.write('out'); process.stderr.write('err'); process.exitCode = 4",
    ]);
    expect(result).toEqual({
      status: 4,
      signal: null,
      stdout: "out",
      stderr: "err",
    });
  });

  it("passes arguments without a shell", async () => {
    const args = ["a b", "$HOME", "*", "; echo x", '"quoted"'];
    const { stdout } = await runCommand(process.execPath, [
      "-e",
      "console.log(JSON.stringify(process.argv.slice(1)))",
      ...args,
    ]);
    expect(JSON.parse(stdout)).toEqual(args);
  });

  it("closes stdin, or writes the input to it", async () => {
    const echo = ["-e", "process.stdin.pipe(process.stdout)"];
    expect((await runCommand(process.execPath, echo)).stdout).toBe("");
    expect(
      (await runCommand(process.execPath, echo, { input: "hello" })).stdout,
    ).toBe("hello");
  });

  it("uses cwd and adds env to the current environment", async () => {
    const { stdout } = await runCommand(
      process.execPath,
      [
        "-e",
        "console.log(JSON.stringify([process.env.KIT, !!process.env.PATH, require('fs').existsSync('here')]))",
      ],
      { cwd: dirname(write("here")), env: { KIT: "yes" } },
    );
    expect(JSON.parse(stdout)).toEqual(["yes", true, true]);
  });

  it("reports a missing command instead of rejecting", async () => {
    const result = await runCommand("design-kit-no-such-command", []);
    expect(result.status).toBeNull();
    expect(result.error?.message).toContain("ENOENT");
  });
});

describe("FileTransaction", () => {
  it("restores changed files and the lockfile, and deletes new files", () => {
    project();
    const before = readTree();
    const transaction = new FileTransaction();
    transaction.snapshot(...snapshotPaths());
    changeEverything();
    transaction.rollback();
    expect(readTree()).toEqual(before);
  });

  it("keeps every change after a commit", () => {
    project();
    const transaction = new FileTransaction();
    transaction.snapshot(...snapshotPaths());
    changeEverything();
    const after = readTree();
    transaction.commit();
    transaction.rollback();
    expect(readTree()).toEqual(after);
  });

  it("lists created, updated, and deleted files", () => {
    project();
    const transaction = new FileTransaction();
    transaction.snapshot(...snapshotPaths());
    changeEverything();
    write("draft/same.tsx", "new");
    rmSync(join(dir, "draft", "same.tsx"));
    expect(transaction.changes()).toEqual({
      created: [
        "draft/card.tsx",
        "draft/new/deep/file.tsx",
        "src/hooks/use-mobile.ts",
      ].map((path) => join(dir, path)),
      updated: [
        "bun.lockb",
        "draft/button.tsx",
        "package.json",
        "pnpm-lock.yaml",
      ].map((path) => join(dir, path)),
      deleted: [join(dir, "draft", "nested", "part.tsx")],
    });
    transaction.rollback();
    expect(transaction.changes()).toEqual({
      created: [],
      updated: [],
      deleted: [],
    });
  });

  it("takes its own snapshots for write, remove, and move", () => {
    project();
    const before = readTree();
    const transaction = new FileTransaction();
    transaction.write(join(dir, "a", "b", "new.ts"), "new");
    transaction.write(join(dir, "package.json"), "changed");
    transaction.move(
      join(dir, "draft", "button.tsx"),
      join(dir, "ui", "button.tsx"),
    );
    transaction.remove(join(dir, "pnpm-lock.yaml"));
    expect(readFileSync(join(dir, "ui", "button.tsx"), "utf8")).toBe(
      "button\n",
    );
    expect(existsSync(join(dir, "draft", "button.tsx"))).toBe(false);
    transaction.rollback();
    expect(readTree()).toEqual(before);
  });

  it("restores one file and keeps the other changes", () => {
    project();
    const transaction = new FileTransaction();
    transaction.snapshot(join(dir, "draft"));
    write("draft/button.tsx", "clobbered");
    write("draft/card.tsx", "new");
    expect(
      transaction.original(join(dir, "draft", "button.tsx"))?.toString(),
    ).toBe("button\n");
    expect(transaction.original(join(dir, "draft", "card.tsx"))).toBeNull();
    transaction.restore(join(dir, "draft", "button.tsx"));
    transaction.commit();
    expect(readFileSync(join(dir, "draft", "button.tsx"), "utf8")).toBe(
      "button\n",
    );
    expect(existsSync(join(dir, "draft", "card.tsx"))).toBe(true);
  });

  it("keeps a folder that gained files outside the transaction", () => {
    const transaction = new FileTransaction();
    transaction.write(join(dir, "src", "hooks", "use-mobile.ts"), "new");
    write("src/other.ts", "someone else");
    transaction.rollback();
    expect(Object.keys(readTree())).toEqual(["src", "src/other.ts"]);
  });

  it("leaves the files alone that it did not change", () => {
    project();
    const transaction = new FileTransaction();
    transaction.move(
      join(dir, "draft", "button.tsx"),
      join(dir, "ui", "button.tsx"),
    );
    write("draft/nested/part.tsx", "edited");
    write("ui/new.tsx", "new");
    transaction.rollback();
    expect(readFileSync(join(dir, "draft/nested/part.tsx"), "utf8")).toBe(
      "edited",
    );
    expect(readdirSync(join(dir, "ui"))).toEqual(["new.tsx"]);
    expect(readFileSync(join(dir, "draft/button.tsx"), "utf8")).toBe(
      "button\n",
    );
    expect(transaction.kept).toEqual([]);
  });

  it.each([true, false])(
    "keeps the edit of someone else in a file that it wrote, with a journal: %s",
    (hasJournal) => {
      project();
      const transaction = new FileTransaction(
        hasJournal ? { journal: { appDir: dir, command: "test" } } : {},
      );
      const manifest = join(dir, "package.json");
      const created = join(dir, "created.ts");
      transaction.write(manifest, "written");
      transaction.write(created, "written");
      write("package.json", "edited");
      write("created.ts", "edited");
      transaction.rollback();
      expect(readFileSync(manifest, "utf8")).toBe("edited");
      expect(readFileSync(created, "utf8")).toBe("edited");
      expect(transaction.kept).toEqual([
        { path: manifest, original: expect.any(String) },
        { path: created, original: null },
      ]);
      const saved = transaction.kept[0]!.original!;
      expect(readFileSync(saved, "utf8")).toBe('{ "name": "app" }\n');
      expect(saved.startsWith(join(dir, ".design-kit", "recovery"))).toBe(
        hasJournal,
      );
      if (!hasJournal) {
        rmSync(dirname(saved).split("originals")[0]!, { recursive: true });
      }
    },
  );

  it("keeps a file that someone emptied after it was written", () => {
    project();
    const transaction = new FileTransaction();
    transaction.write(join(dir, "package.json"), "written");
    write("package.json", "");
    transaction.rollback();
    expect(readFileSync(join(dir, "package.json"), "utf8")).toBe("");
    expect(transaction.kept).toHaveLength(1);
    rmSync(dirname(transaction.kept[0]!.original!).split("originals")[0]!, {
      recursive: true,
    });
  });

  it("never writes into a file, so nobody reads a part of one", () => {
    project();
    const file = join(dir, "package.json");
    const before = statSync(file).ino;
    const transaction = new FileTransaction();
    transaction.write(file, "written");
    expect(statSync(file).ino).not.toBe(before);
    transaction.commit();
    expect(readdirSync(dir)).not.toContainEqual(
      expect.stringMatching(/\.tmp$/),
    );
  });

  it.skipIf(process.platform === "win32")(
    "keeps a link, and the mode of the file behind it",
    () => {
      const target = write("shared/config.json", "shared");
      chmodSync(target, 0o600);
      const link = join(dir, "config.json");
      symlinkSync("shared/config.json", link);
      const transaction = new FileTransaction();
      transaction.write(link, "written");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("written");
      expect(statSync(target).mode & 0o777).toBe(0o600);
      transaction.rollback();
      expect(readFileSync(target, "utf8")).toBe("shared");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    },
  );

  describe("an edit right before a change", () => {
    const button = () => join(dir, "draft", "button.tsx");
    const moved = () => join(dir, "ui", "button.tsx");

    /** Edits `path` when the transaction is about to change `at`. */
    function editAt(at: () => string, path: string) {
      let isDone = false;
      return new FileTransaction({
        journal: { appDir: dir, command: "test" },
        beforeChange: (file) => {
          if (isDone || file !== at()) return;
          isDone = true;
          write(path, "edited");
        },
      });
    }

    it.each([
      ["the deletion", button],
      ["the write of the new place", moved],
    ])("stops a move before %s, and stays", (_name, at) => {
      project();
      const transaction = editAt(at, "draft/button.tsx");
      transaction.prepare(
        new Map([
          [moved(), "moved"],
          [button(), null],
        ]),
      );
      expect(() => transaction.move(button(), moved(), "moved")).toThrow(
        FileConflict,
      );
      expect(readFileSync(button(), "utf8")).toBe("edited");
      transaction.rollback();
      expect(readFileSync(button(), "utf8")).toBe("edited");
      expect(existsSync(moved())).toBe(false);
      expect(transaction.kept.map(({ path }) => path)).toEqual([button()]);
      expect(readFileSync(transaction.kept[0]!.original!, "utf8")).toBe(
        "button\n",
      );
      expect(readdirSync(join(dir, "draft"))).toEqual(["button.tsx", "nested"]);
    });

    it.each([
      ["a file that the move would replace", "ui/button.tsx"],
      ["an update", "package.json"],
      ["a deletion", "pnpm-lock.yaml"],
    ])("stops %s", (_name, path) => {
      project();
      const file = join(dir, path);
      const transaction = editAt(() => file, path);
      expect(() => {
        if (path === "ui/button.tsx") transaction.move(button(), file);
        else if (path === "package.json") transaction.write(file, "written");
        else transaction.remove(file);
      }).toThrow(FileConflict);
      transaction.rollback();
      expect(readFileSync(file, "utf8")).toBe("edited");
      expect(readFileSync(button(), "utf8")).toBe("button\n");
    });

    it("counts from the read that the new content comes from", () => {
      project();
      const file = join(dir, "package.json");
      const read = readFileSync(file);
      write("package.json", "edited");
      const transaction = new FileTransaction();
      expect(() => transaction.write(file, "written", read)).toThrow(
        FileConflict,
      );
      expect(() => transaction.write(button(), "new", null)).toThrow(
        FileConflict,
      );
      transaction.rollback();
      expect(readFileSync(file, "utf8")).toBe("edited");
    });
  });

  describe.each([
    ["with links", false],
    ["on a disk without links", true],
  ])("a save in the last moment, %s", (_name, hasNoLinks) => {
    const button = () => join(dir, "draft", "button.tsx");

    /** Runs `edit` once, right before the transaction puts a file at `at`. */
    function open(at: string, edit: () => void) {
      project();
      fault.hasNoLinks = hasNoLinks;
      fault.beforePlace = (path) => {
        if (path !== at) return;
        fault.beforePlace = undefined;
        edit();
      };
      return new FileTransaction({ journal: { appDir: dir, command: "test" } });
    }
    const temporaryFiles = () =>
      readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((path) =>
        path.endsWith(".tmp"),
      );

    it.each([
      ["an update", "package.json"],
      ["a new file", "ui/new.tsx"],
      ["the new place of a move", "ui/button.tsx"],
    ])("stops %s, and stays", (_case, path) => {
      const file = join(dir, path);
      const transaction = open(file, () => write(path, "edited"));
      expect(() => {
        if (path === "ui/button.tsx") transaction.move(button(), file);
        else transaction.write(file, "written");
      }).toThrow(FileConflict);
      expect(readFileSync(file, "utf8")).toBe("edited");
      transaction.rollback();
      expect(readFileSync(file, "utf8")).toBe("edited");
      expect(readFileSync(button(), "utf8")).toBe("button\n");
      expect(transaction.kept.map((kept) => kept.path)).toEqual([file]);
      expect(temporaryFiles()).toEqual([]);
    });
  });

  describe.each([
    ["in .design-kit", { isOtherDisk: false, hasNoLinks: false }],
    ["on another disk", { isOtherDisk: true, hasNoLinks: false }],
    ["on a disk without links", { isOtherDisk: false, hasNoLinks: true }],
  ])("a file that a program still has open, %s", (_name, disk) => {
    const button = () => join(dir, "draft", "button.tsx");
    const moved = () => join(dir, "ui", "button.tsx");
    const manifest = () => join(dir, "package.json");

    beforeEach(() => {
      project();
      Object.assign(fault, disk);
    });
    const begin = () =>
      new FileTransaction({ journal: { appDir: dir, command: "test" } });
    /** Opens a file now, and returns the program's later save. */
    function openEarly(path: string) {
      const descriptor = openSync(path, "r+");
      return () => {
        writeSync(descriptor, "edited", 0);
        closeSync(descriptor);
      };
    }
    const isEdited = (path: string) =>
      readFileSync(path, "utf8").startsWith("edited");
    const hiddenFiles = () =>
      Object.keys(readTree()).filter(
        (path) => path.endsWith(".tmp") && !path.startsWith(".design-kit/"),
      );

    const changes: [string, () => string, (t: FileTransaction) => void][] = [
      ["a moved draft", button, (t) => t.move(button(), moved(), "moved")],
      ["an updated file", manifest, (t) => t.write(manifest(), "written")],
      ["a deleted file", manifest, (t) => t.remove(manifest())],
      [
        "a file with two updates",
        manifest,
        (t) => {
          t.write(manifest(), "written");
          t.write(manifest(), "written again");
        },
      ],
    ];
    it.each(changes)("gets the edit of %s back", (_case, path, change) => {
      const original = readFileSync(path(), "utf8");
      for (const end of ["commit", "rollback"] as const) {
        const save = openEarly(path());
        const transaction = begin();
        change(transaction);
        save();
        if (end === "commit")
          expect(() => transaction.commit()).toThrow(FileConflict);
        transaction.rollback();
        expect(isEdited(path())).toBe(true);
        expect(existsSync(moved())).toBe(false);
        expect(transaction.kept).toEqual([
          { path: path(), original: expect.any(String) },
        ]);
        expect(readFileSync(transaction.kept[0]!.original!, "utf8")).toBe(
          original,
        );
        expect(hiddenFiles()).toEqual([]);
        writeFileSync(path(), original);
      }
    });

    it("gets a named copy of the edit when someone saved the path too", () => {
      const save = openEarly(button());
      const transaction = begin();
      transaction.move(button(), moved());
      save();
      writeFileSync(button(), "saved");
      expect(() => transaction.commit()).toThrow(FileConflict);
      transaction.rollback();
      expect(readFileSync(button(), "utf8")).toBe("saved");
      const copy = transaction.kept.find((kept) => kept.copy)?.copy;
      expect(isEdited(copy!)).toBe(true);
      expect(hiddenFiles()).toHaveLength(1);
    });

    it("is hidden from every tool until the end, and gone after it", () => {
      const transaction = begin();
      transaction.move(button(), moved());
      transaction.write(manifest(), "written");
      expect(hiddenFiles()).toHaveLength(disk.isOtherDisk ? 2 : 0);
      expect(readFileSync(join(dir, ".design-kit/.gitignore"), "utf8")).toBe(
        "*\n",
      );
      // A test or a lint run that enters hidden folders looks for these.
      expect(
        Object.keys(readTree()).filter((path) =>
          /aside.*\.(tsx|json)$/.test(path),
        ),
      ).toEqual([]);
      transaction.commit();
      expect(transaction.kept).toEqual([]);
      expect(readdirSync(dir).sort()).toEqual([
        "bun.lockb",
        "draft",
        "package.json",
        "pnpm-lock.yaml",
        "ui",
      ]);
      expect(hiddenFiles()).toEqual([]);
    });

    it("gets a named copy of an edit right before the deletion", () => {
      const save = openEarly(manifest());
      const transaction = begin();
      transaction.write(manifest(), "written");
      fault.beforeDelete = (path) => {
        if (!/package\.json.*\.tmp$/.test(path)) return;
        fault.beforeDelete = undefined;
        save();
      };
      transaction.commit();
      expect(fault.beforeDelete).toBeUndefined();
      expect(readFileSync(manifest(), "utf8")).toBe("written");
      const [kept] = transaction.kept;
      expect(kept).toEqual({
        path: manifest(),
        original: null,
        copy: expect.any(String),
      });
      expect(isEdited(kept!.copy!)).toBe(true);
      expect(hiddenFiles()).toHaveLength(1);
    });

    it("gets a named copy of an edit after a commit that could not delete it", () => {
      const save = openEarly(manifest());
      const transaction = begin();
      transaction.write(manifest(), "written");
      fault.cannotDelete = (path) => /aside|recovery|-old/.test(path);
      transaction.commit();
      fault.cannotDelete = undefined;
      fault.cannotRenameFolders = true;
      save();
      const [recovery] = recoverFiles(dir);
      expect(recovery).toMatchObject({ restored: [], problems: [] });
      expect(isEdited(recovery!.kept[0]!.copy!)).toBe(true);
      expect(readFileSync(manifest(), "utf8")).toBe("written");
      expect(existsSync(join(dir, ".design-kit"))).toBe(false);
    });

    it("does not end the commit when nobody can delete it", () => {
      const transaction = begin();
      transaction.write(manifest(), "written");
      fault.cannotDelete = (path) => /aside|recovery|-old/.test(path);
      transaction.commit();
      expect(readFileSync(manifest(), "utf8")).toBe("written");
      fault.cannotDelete = undefined;
      // The next command cleans up, and restores nothing.
      expect(recoverFiles(dir)).toEqual([]);
      expect(readFileSync(manifest(), "utf8")).toBe("written");
      expect(existsSync(join(dir, ".design-kit"))).toBe(false);
      expect(hiddenFiles()).toEqual([]);
    });
  });

  it.each(["package.json", "draft/button.tsx"])(
    "puts the same %s back, so that an open program can still save it",
    (path) => {
      project();
      const file = join(dir, path);
      const descriptor = openSync(file, "r+");
      const transaction = new FileTransaction();
      if (path === "package.json") transaction.write(file, "written");
      else transaction.move(file, join(dir, "ui", "button.tsx"));
      transaction.rollback();
      writeSync(descriptor, "edited", 0);
      closeSync(descriptor);
      expect(readFileSync(file, "utf8")).toMatch(/^edited/);
    },
  );

  describe.each([
    ["in .design-kit", { isOtherDisk: false, hasNoLinks: false }],
    ["on another disk", { isOtherDisk: true, hasNoLinks: false }],
    ["on a disk without links", { isOtherDisk: false, hasNoLinks: true }],
  ])("a new file that someone deletes, with the old one %s", (_name, disk) => {
    const DRAFT = "draft/button.tsx";
    const UI = "ui/button.tsx";
    const MANIFEST = "package.json";
    let killed: string;

    beforeEach(() => {
      project();
      write(UI, "old button\n");
      killed = mkdtempSync(join(tmpdir(), "design-kit-killed-"));
      Object.assign(fault, disk);
    });
    afterEach(() => rmSync(killed, { recursive: true, force: true }));

    /** The app as it would be if the process had died now. */
    function copyKilled(edit: (journal: string) => string = (text) => text) {
      cpSync(dir, killed, { recursive: true });
      const recovery = join(killed, ".design-kit", "recovery");
      const [name] = readdirSync(recovery);
      const { pid } = spawnSync(process.execPath, ["--version"]);
      const folder = join(recovery, name!.replace(/_\d+_/, `_${pid}_`));
      renameSync(join(recovery, name!), folder);
      const journal = join(folder, "journal.jsonl");
      writeFileSync(journal, edit(readFileSync(journal, "utf8")));
    }
    /** What a rollback leaves, and what a recovery leaves in the copy. */
    function undo(transaction: FileTransaction) {
      copyKilled();
      transaction.rollback();
      return [
        { root: dir, kept: transaction.kept },
        { root: killed, kept: recoverFiles(killed).flatMap((r) => r.kept) },
      ];
    }
    const listed = () =>
      readdirSync(dir, { recursive: true, encoding: "utf8" }).map((path) =>
        join(dir, path),
      );
    const contentIn = (root: string, path: string) =>
      existsSync(join(root, path))
        ? readFileSync(join(root, path), "utf8")
        : null;
    const begin = () =>
      new FileTransaction({ journal: { appDir: dir, command: "test" } });
    const at = (path: string) => join(dir, path);

    const ways: [string, string, (t: FileTransaction) => void][] = [
      ["an update", MANIFEST, (t) => t.write(at(MANIFEST), "written")],
      [
        "two updates",
        MANIFEST,
        (t) => {
          t.write(at(MANIFEST), "written");
          t.write(at(MANIFEST), "written again");
        },
      ],
      [
        "a deletion and a new file",
        MANIFEST,
        (t) => {
          t.remove(at(MANIFEST));
          t.write(at(MANIFEST), "written");
        },
      ],
      [
        "a move over another file",
        UI,
        (t) => {
          t.prepare(new Map([[at(UI), "moved"]]));
          t.move(at(DRAFT), at(UI), "moved");
        },
      ],
    ];
    it.each(ways)("stays deleted after %s", (_way, path, change) => {
      const original = readFileSync(at(path), "utf8");
      const transaction = begin();
      change(transaction);
      rmSync(at(path));
      for (const { root, kept } of undo(transaction)) {
        expect(contentIn(root, path)).toBeNull();
        expect(kept).toEqual([
          { path: join(root, path), original: expect.any(String) },
        ]);
        expect(readFileSync(kept[0]!.original!, "utf8")).toBe(original);
        expect(contentIn(root, DRAFT)).toBe("button\n");
      }
    });

    it.each([
      ["and its old one stays", false],
      ["also without the old one", true],
    ])("comes back when it is design-kit.json, %s", (_way, isOldGone) => {
      const CONFIG = "design-kit.json";
      write(CONFIG, "config\n");
      const transaction = begin();
      transaction.write(at(CONFIG), "written");
      rmSync(at(CONFIG));
      if (isOldGone)
        for (const path of listed())
          if (/aside|-old/.test(path) && statSync(path).isFile()) rmSync(path);
      for (const { root, kept } of undo(transaction)) {
        expect(contentIn(root, CONFIG)).toBe("config\n");
        expect(kept).toEqual([]);
      }
    });
    it("stays deleted when it is a new design-kit.json", () => {
      const transaction = begin();
      transaction.write(at("design-kit.json"), "written");
      rmSync(at("design-kit.json"));
      for (const { root } of undo(transaction))
        expect(contentIn(root, "design-kit.json")).toBeNull();
    });

    const own: [string, string, (t: FileTransaction) => void][] = [
      [
        "deleted it after a write",
        MANIFEST,
        (t) => {
          t.write(at(MANIFEST), "written");
          t.remove(at(MANIFEST));
        },
      ],
      [
        "moved it after a write",
        DRAFT,
        (t) => {
          t.write(at(DRAFT), "written");
          t.move(at(DRAFT), at("ui/new.tsx"));
        },
      ],
      [
        "moved it, and someone deleted the moved file",
        DRAFT,
        (t) => {
          t.move(at(DRAFT), at("ui/new.tsx"));
          rmSync(at("ui/new.tsx"));
        },
      ],
    ];
    it.each(own)("comes back when the transaction %s", (_way, path, change) => {
      const original = readFileSync(at(path), "utf8");
      const transaction = begin();
      change(transaction);
      for (const { root, kept } of undo(transaction)) {
        expect(contentIn(root, path)).toBe(original);
        expect(contentIn(root, "ui/new.tsx")).toBeNull();
        expect(kept).toEqual([]);
      }
    });

    // On another disk, the old files go away together with their folder.
    it.skipIf(disk.isOtherDisk)(
      "comes back when its folder is gone after the transaction deleted it",
      () => {
        const transaction = begin();
        for (let turn = 0; turn < 6; turn += 1) {
          transaction.write(at(UI), `written ${turn}`);
          transaction.remove(at(UI));
        }
        rmSync(at("ui"), { recursive: true });
        for (const { root, kept } of undo(transaction)) {
          expect(contentIn(root, UI)).toBe("old button\n");
          expect(kept).toEqual([]);
        }
      },
    );

    it("leaves the edit of the old file in a copy, also without the folder", () => {
      const descriptor = openSync(at(UI), "r+");
      const transaction = begin();
      transaction.write(at(UI), "written");
      writeSync(descriptor, "edited", 0);
      closeSync(descriptor);
      if (disk.isOtherDisk) rmSync(at(UI));
      else rmSync(at("ui"), { recursive: true });
      for (const { root, kept } of undo(transaction)) {
        expect(contentIn(root, UI)).toBeNull();
        expect(kept).toHaveLength(2);
        expect(kept).toContainEqual({
          path: join(root, UI),
          original: expect.any(String),
        });
        const copy = kept.find((file) => file.copy !== undefined)?.copy;
        expect(readFileSync(copy!, "utf8")).toMatch(/^edited/);
      }
    });

    it("comes back when the kill came before the journal had the new file", () => {
      const transaction = begin();
      transaction.write(at(MANIFEST), "written");
      rmSync(at(MANIFEST));
      copyKilled((journal) => journal.replace(/^.*"placed".*\n/m, ""));
      transaction.rollback();
      const [recovery] = recoverFiles(killed);
      expect(recovery).toMatchObject({ kept: [], problems: [] });
      expect(contentIn(killed, MANIFEST)).toBe('{ "name": "app" }\n');
    });
  });

  it("gives its temporary files names that nobody else has", () => {
    project();
    const others = [
      ".package.json.design-kit-new.tmp",
      ".package.json.design-kit-old.tmp",
    ];
    for (const name of others) write(name, "of someone else");
    const names = new Set<string>();
    fault.beforePlace = () => {
      for (const name of readdirSync(dir))
        if (/^\.package.*\.tmp$/.test(name)) names.add(name);
    };
    for (const isCommitted of [true, false]) {
      const transaction = new FileTransaction();
      transaction.write(join(dir, "package.json"), "written");
      if (isCommitted) transaction.commit();
      else transaction.rollback();
    }
    for (const name of others)
      expect(readFileSync(join(dir, name), "utf8")).toBe("of someone else");
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual(
      others,
    );
    // Two of someone else, two of each transaction, and one of the rollback.
    expect(names.size).toBe(7);
  });

  it("saves the originals before it changes a file, and deletes them at the end", () => {
    project();
    const before = readTree();
    const steps: string[][] = [];
    const transaction = new FileTransaction({
      journal: { appDir: dir, command: "test" },
      beforeChange: () =>
        steps.push(
          Object.keys(readTree()).filter((path) =>
            path.endsWith("originals/package.json"),
          ),
        ),
    });
    transaction.write(join(dir, "package.json"), "written");
    expect(steps).toEqual([[expect.any(String)]]);
    transaction.rollback();
    expect(readTree()).toEqual(before);
  });

  // Windows has no such modes.
  it.skipIf(process.platform === "win32")(
    "keeps the mode of a file that it moves or restores",
    () => {
      const script = write("draft/run.sh", "run");
      const moved = join(dir, "ui", "run.sh");
      chmodSync(script, 0o775);
      const modeOf = (file: string) => statSync(file).mode & 0o777;
      const transaction = new FileTransaction();
      transaction.move(script, moved, "changed");
      expect(modeOf(moved)).toBe(0o775);
      transaction.rollback();
      expect(modeOf(script)).toBe(0o775);
    },
  );

  it.each([1, 2, 3, 4])("rolls back when step %i fails", async (step) => {
    project();
    const before = readTree();
    let count = 0;
    await expect(
      withFileTransaction(
        snapshotPaths(),
        (transaction) => {
          transaction.write(join(dir, "draft", "card.tsx"), "new");
          transaction.move(
            join(dir, "draft", "button.tsx"),
            join(dir, "ui", "button.tsx"),
          );
          transaction.write(join(dir, "package.json"), "changed");
        },
        {
          beforeChange: () => {
            count += 1;
            if (count === step) throw new Error(`step ${step}`);
          },
        },
      ),
    ).rejects.toThrow(`step ${step}`);
    expect(readTree()).toEqual(before);
  });

  it("commits and returns the value when the action succeeds", async () => {
    await expect(
      withFileTransaction([dir], (transaction) => {
        transaction.write(join(dir, "kept.ts"), "kept");
        return "done";
      }),
    ).resolves.toBe("done");
    expect(Object.keys(readTree())).toEqual(["kept.ts"]);
  });

  it.each(["SIGINT", "SIGTERM"] as const)(
    "restores files on %s before it ends the process",
    (signal) => {
      project();
      const before = readTree();
      let atRaise: unknown;
      const raise = vi.fn(() => {
        atRaise = [readTree(), countSignalHandlers()];
      });
      const transaction = new FileTransaction({ raise });
      transaction.snapshot(...snapshotPaths());
      changeEverything();
      process.emit(signal, signal);

      expect(raise).toHaveBeenCalledExactlyOnceWith(signal);
      expect(atRaise).toEqual([before, signalHandlers]);
      expect(() => transaction.write(join(dir, "late.ts"), "")).toThrow();
      expect(() => transaction.commit()).toThrow("A signal stopped");
      transaction.rollback();
      expect(readTree()).toEqual(before);
    },
  );

  // Node ends a process on Windows without running its signal handlers.
  it.skipIf(process.platform === "win32").each(["SIGINT", "SIGTERM"] as const)(
    "stops a running child on %s, then restores the files",
    async (signal) => {
      project();
      const before = readTree();
      // The installer ignores the first signal for a moment and writes again,
      // so a restore that does not wait for it leaves a file behind.
      const installer = `
        const { writeFileSync } = require("node:fs");
        const stop = () => setTimeout(() => {
          writeFileSync("pnpm-lock.yaml", "late");
          writeFileSync("draft/late.tsx", "late");
          process.exit(1);
        }, 200);
        process.on("SIGINT", stop);
        process.on("SIGTERM", stop);
        writeFileSync("pnpm-lock.yaml", "changed");
        setInterval(() => {}, 1000);
      `;
      await startInstaller(installer)(signal);
      expect(readTree()).toEqual(before);
    },
    20_000,
  );

  // Writes its process ID first, so the test can check that it ended. Then it
  // keeps writing, so a restore that does not wait for it leaves files behind.
  const writer = (onSignal: string) => `
    const { writeFileSync } = require("node:fs");
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.on(signal, () => { ${onSignal} });
    }
    writeFileSync("pnpm-lock.yaml", String(process.pid));
    setInterval(() => {
      writeFileSync("pnpm-lock.yaml", String(process.pid));
      writeFileSync("draft/late.tsx", "late");
    }, 5);
    setTimeout(() => process.exit(), 15000);
  `;
  const ignoresSignals = writer("");
  const endsLate = writer("setTimeout(() => process.exit(), 200);");
  /** Its child holds none of its pipes, and it ends without waiting for it. */
  const spawns = (code: string) => `
    require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(code)}], { stdio: "ignore" });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.on(signal, () => process.exit(1));
    }
  `;

  it.skipIf(process.platform === "win32").each([
    ["a descendant with its own output", "SIGINT", spawns(endsLate), 10_000],
    ["a descendant with its own output", "SIGTERM", spawns(endsLate), 10_000],
    ["a descendant with its own output", "SIGHUP", spawns(endsLate), 10_000],
    ["a child that ignores signals", "SIGINT", ignoresSignals, 100],
    ["a child that ignores signals", "SIGTERM", ignoresSignals, 100],
    [
      "a descendant that ignores signals",
      "SIGINT",
      spawns(ignoresSignals),
      100,
    ],
  ] as const)(
    "stops %s on %s before the restore",
    async (_label, signal, installer, childExitTimeoutMs) => {
      project();
      const before = readTree();
      const pid = Number(
        await startInstaller(installer, { childExitTimeoutMs })(signal),
      );
      expect(pid).toBeGreaterThan(0);
      expect(isAlive(pid)).toBe(false);
      expect(readTree()).toEqual(before);
    },
    20_000,
  );

  it.skipIf(process.platform === "win32")(
    "stops a descendant holding inherited pipes immediately when leader fails",
    async () => {
      project();
      const before = readTree();
      const tx = new FileTransaction({ childExitTimeoutMs: 500 });
      tx.snapshot(join(dir, "pnpm-lock.yaml"), join(dir, "draft"));
      const started = performance.now();
      const output = await runCommand(
        process.execPath,
        [
          "-e",
          `require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync('pnpm-lock.yaml', 'late'), 1500)"], { stdio: "inherit" }); process.exit(1);`,
        ],
        { cwd: dir },
      );
      tx.rollback();
      expect(output.status).toBe(1);
      expect(performance.now() - started).toBeLessThan(1200);
      expect(readTree()).toEqual(before);
    },
    10_000,
  );

  it("resolves a stopped command only after the files are back", async () => {
    project();
    const before = readTree();
    let atRaise: unknown;
    const transaction = new FileTransaction({
      raise: () => (atRaise = readTree()),
    });
    transaction.snapshot(...snapshotPaths());
    const command = runCommand(
      process.execPath,
      [
        "-e",
        'require("node:fs").writeFileSync("draft/card.tsx", "new"); setInterval(() => {}, 1000);',
      ],
      { cwd: dir },
    );
    await vi.waitFor(
      () => expect(existsSync(join(dir, "draft", "card.tsx"))).toBe(true),
      { timeout: 10_000 },
    );
    process.emit("SIGINT", "SIGINT");
    expect(atRaise).toBeUndefined();
    await command;
    expect(atRaise).toEqual(before);
    transaction.rollback();
  }, 20_000);

  // Windows has no such modes, and root can open every folder.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "restores files around folders that cannot be opened",
    () => {
      project();
      const before = readTree();
      const draft = join(dir, "draft");
      const mode = statSync(draft).mode;
      const transaction = new FileTransaction();
      transaction.snapshot(...snapshotPaths());
      changeEverything();
      for (const folder of ["draft/new/deep", "draft/new", "draft"]) {
        chmodSync(join(dir, folder), 0);
      }
      for (const folder of ["src/hooks", "src"])
        chmodSync(join(dir, folder), 0);
      chmodSync(join(dir, "package.json"), 0);

      expect(() => transaction.changes()).toThrow("EACCES");
      transaction.rollback();
      expect(readTree()).toEqual(before);
      expect(statSync(draft).mode).toBe(mode);
    },
  );
});
