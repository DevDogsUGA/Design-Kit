import { spawnSync } from "node:child_process";
import type * as Fs from "node:fs";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  findOpenRecoveries,
  hasAbandonedChanges,
} from "../../src/core/recovery";
import { FileTransaction } from "../../src/core/transaction";

const other = vi.hoisted(() => ({
  /** What another process does directly before a file or folder is read. */
  beforeRead: undefined as ((path: string) => void) | undefined,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof Fs>();
  const read =
    <A extends unknown[], R>(run: (...args: A) => R) =>
    (...args: A): R => {
      other.beforeRead?.(String(args[0]));
      return run(...args);
    };
  return {
    ...actual,
    readdirSync: read(actual.readdirSync),
    readFileSync: read(actual.readFileSync),
  };
});

// This process keeps the journal open, and Windows cannot rename or delete the
// folder of an open file. tests/cli/recover.test.ts kills real processes there.
const isWindows = process.platform === "win32";

let dir: string;
let root: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "design-kit-recovery-test-"));
  root = join(dir, ".design-kit", "recovery");
  const file = join(dir, "package.json");
  writeFileSync(file, "old");
  new FileTransaction({ journal: { appDir: dir, command: "add" } }).write(
    file,
    "new",
  );
  // As if the process that made the change had died.
  const { pid } = spawnSync(process.execPath, ["--version"]);
  const [name] = readdirSync(root);
  renameSync(join(root, name!), join(root, name!.replace(/_\d+_/, `_${pid}_`)));
});
afterEach(() => {
  other.beforeRead = undefined;
  rmSync(dir, { recursive: true, force: true });
});

/** Another process ends the recovery just before a path with this end is read. */
function endBeforeReadOf(end: string) {
  const ended = vi.fn(() => rmSync(root, { recursive: true }));
  other.beforeRead = (path) => {
    if (!path.endsWith(end)) return;
    other.beforeRead = undefined;
    ended();
  };
  return ended;
}

it.skipIf(isWindows)("finds the changes of a process that died", () => {
  expect(hasAbandonedChanges(dir)).toBe(true);
  expect(findOpenRecoveries(dir)).toMatchObject([
    { command: "add", files: [join(dir, "package.json")] },
  ]);
});

describe.skipIf(isWindows)("when another process ends it meanwhile", () => {
  it.each(["recovery", "journal.jsonl"])(
    "finds nothing without the %s",
    (end) => {
      const ended = endBeforeReadOf(end);
      expect(hasAbandonedChanges(dir)).toBe(false);
      expect(ended).toHaveBeenCalledOnce();
    },
  );

  it("does not fail without a file of the app", () => {
    const file = join(dir, "package.json");
    other.beforeRead = (path) => {
      if (path !== file) return;
      other.beforeRead = undefined;
      rmSync(file);
    };
    expect(() => findOpenRecoveries(dir)).not.toThrow();
    expect(existsSync(file)).toBe(false);
  });

  it("does not fail without the copy of an original", () => {
    const ended = endBeforeReadOf(join("originals", "package.json"));
    expect(() => findOpenRecoveries(dir)).not.toThrow();
    expect(ended).toHaveBeenCalledOnce();
    expect(readFileSync(join(dir, "package.json"), "utf8")).toBe("new");
  });
});
