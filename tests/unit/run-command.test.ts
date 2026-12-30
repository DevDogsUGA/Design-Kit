import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCommand } from "../../src/cli/doctor";

let folder: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "design-kit-run-"));
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
});

/** Starts a process that keeps the output open for a minute, as pnpm dlx does. */
const LAUNCHER = `
  const { spawn } = require("node:child_process");
  const { writeFileSync } = require("node:fs");
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "inherit",
  });
  writeFileSync("pid", String(child.pid));
  console.log("started");
`;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readPid(): number {
  const file = join(folder, "pid");
  return existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
}

describe("a command with a time limit", () => {
  it("also stops the processes that the command started", async () => {
    const output = await runCommand(process.execPath, ["-e", LAUNCHER], {
      cwd: folder,
      timeout: 2000,
    });
    expect(output.stdout).toBe("started\n");
    expect(output.stderr).toContain("It did not end in 2 seconds.");
    await expect.poll(() => isAlive(readPid())).toBe(false);
  }, 20_000);

  it("keeps the exit code of a command that ends in time", async () => {
    const before = process.listenerCount("SIGINT");
    const output = await runCommand(
      process.execPath,
      ["-e", "process.exit(3)"],
      { cwd: folder, timeout: 30_000 },
    );
    expect(output).toEqual({ exitCode: 3, stdout: "", stderr: "" });
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  // Windows gives a process no chance to handle a signal of another process.
  it.skipIf(process.platform === "win32")(
    "stops them when a signal ends this process",
    async () => {
      const source = fileURLToPath(
        new URL("../../src/cli/doctor.ts", import.meta.url),
      );
      const script = `
        const { runnerImport } = await import(${JSON.stringify(import.meta.resolve("vite"))});
        const { module } = await runnerImport(${JSON.stringify(source)});
        await module.runCommand(process.execPath, ["-e", ${JSON.stringify(LAUNCHER)}], {
          cwd: process.cwd(),
          timeout: 50000,
        });
      `;
      const parent = spawn(
        process.execPath,
        ["--input-type=module", "-e", script],
        { cwd: folder, stdio: "ignore" },
      );
      const ended = new Promise((done) => {
        parent.on("exit", (_code, signal) => done(signal));
      });
      await expect.poll(readPid, { timeout: 15_000 }).toBeGreaterThan(0);
      parent.kill("SIGINT");
      expect(await ended).toBe("SIGINT");
      await expect.poll(() => isAlive(readPid())).toBe(false);
    },
    30_000,
  );
});
