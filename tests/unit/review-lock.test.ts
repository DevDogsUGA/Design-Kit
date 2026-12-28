import { mkdtempSync, rmSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLock, takeLock } from "../../src/review/lock";

const disk = vi.hoisted(() => ({
  /** How many reads fail from now on. */
  busy: 0,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  const read =
    <A extends unknown[], R>(run: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      if (disk.busy > 0) {
        disk.busy -= 1;
        throw Object.assign(new Error("EPERM: operation not permitted"), {
          code: "EPERM",
        });
      }
      return run(...args);
    };
  return {
    ...actual,
    readdir: read(actual.readdir),
    readFile: read(actual.readFile),
  };
});

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "design-kit-lock-"));
  path = join(dir, "review-lock");
});
afterEach(() => {
  disk.busy = 0;
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

const runOn = (platform: NodeJS.Platform) =>
  vi.stubGlobal(
    "process",
    Object.create(process, { platform: { value: platform } }),
  );

describe("a lock that its owner deletes at this moment", () => {
  it("is read again on Windows, which refuses the read until then", async () => {
    runOn("win32");
    disk.busy = 3;
    const lock = await takeLock(path, "a note");
    expect(lock).not.toBeNull();
    disk.busy = 3;
    expect(await takeLock(path)).toBeNull();
    disk.busy = 3;
    expect(await readLock(path)).toEqual({
      owner: lock?.owner,
      note: "a note",
    });
    await lock?.release();
    expect(await readLock(path)).toBeNull();
  });

  it("is an error at once on a system that has no such answer", async () => {
    runOn("linux");
    disk.busy = 1;
    await expect(takeLock(path)).rejects.toThrow("EPERM");
  });

  it("is an error on Windows when the answer stays", async () => {
    runOn("win32");
    disk.busy = 1000;
    await expect(takeLock(path)).rejects.toThrow("EPERM");
  });
});
