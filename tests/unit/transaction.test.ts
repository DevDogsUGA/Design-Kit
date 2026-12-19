import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileTransaction,
  runCommand,
  sha256,
  withFileTransaction,
} from "../../src/core/transaction";

let dir: string;
let signalHandlers: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "design-kit-transaction-"));
  signalHandlers = countSignalHandlers();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  expect(countSignalHandlers()).toBe(signalHandlers);
});

function countSignalHandlers(): number {
  return process.listenerCount("SIGINT") + process.listenerCount("SIGTERM");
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
      const module = pathToFileURL(
        resolve(import.meta.dirname, "../../src/core/transaction.ts"),
      ).href;
      const parent = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
            import { FileTransaction, runCommand } from ${JSON.stringify(module)};
            const transaction = new FileTransaction();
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
      await vi.waitFor(
        () =>
          expect(
            readFileSync(join(dir, "pnpm-lock.yaml"), "utf8"),
            output,
          ).toBe("changed"),
        { timeout: 10_000 },
      );
      parent.kill(signal);

      expect(await closed, output).toBe(signal);
      expect(output).not.toContain("survived");
      expect(readTree()).toEqual(before);
    },
    20_000,
  );
});
