import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { unpackArchive } from "../../src/publish/archive";
import { PublishError } from "../../src/publish/errors";
import { PUBLISH_LIMITS } from "../../src/publish/files";
import { writeBundle } from "./publish-samples";
import { zip } from "./publish-zip";

let root: string;
let out: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "design-kit-publish-")));
  out = join(root, "deep/out");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function unpack(archive: Buffer, limits = {}) {
  writeFileSync(join(root, "a.zip"), archive);
  unpackArchive(join(root, "a.zip"), out, { ...PUBLISH_LIMITS, ...limits });
}
/** The archive is refused, and there is nothing outside of its folder. */
function expectRefused(archive: Buffer, text: string, limits = {}) {
  let error: unknown;
  try {
    unpack(archive, limits);
  } catch (caught) {
    error = caught;
  }
  if (!(error instanceof PublishError)) throw error ?? new Error("It took it.");
  expect(error.problem).toBe("bundle-refused");
  expect(error.message).toContain(text);
  expect(error.message).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  for (const name of readdirSync(root))
    expect(["a.zip", "deep"]).toContain(name);
}

describe("unpackArchive", () => {
  it("writes plain files, stored and deflated", () => {
    const text = "hello ".repeat(1000);
    unpack(
      zip(
        { name: "root/", mode: 0o040755, method: 0 },
        { name: "root/a.txt", content: text },
        { name: "root/b/ü.txt", content: text, method: 0 },
        { name: "empty.txt" },
        { name: "windows.txt", content: "x", mode: 0 },
      ),
    );
    expect(readFileSync(join(out, "root/a.txt"), "utf8")).toBe(text);
    expect(readFileSync(join(out, "root/b/ü.txt"), "utf8")).toBe(text);
    expect(readdirSync(out).sort()).toEqual([
      "empty.txt",
      "root",
      "windows.txt",
    ]);
  });

  it("reads an archive whose sizes come after each file", () => {
    const text = "hello ".repeat(1000);
    unpack(
      zip(
        { name: "root/a.txt", content: text, isStreamed: true },
        { name: "b.txt", content: "b", method: 0, isStreamed: true },
      ),
    );
    expect(readFileSync(join(out, "root/a.txt"), "utf8")).toBe(text);
    expect(readFileSync(join(out, "b.txt"), "utf8")).toBe("b");
  });

  it("reads an archive that another program wrote", ({ skip }) => {
    writeBundle(join(root, "bundle"));
    try {
      execFileSync("zip", ["-qr", join(root, "real.zip"), "."], {
        cwd: join(root, "bundle"),
      });
    } catch {
      skip("This computer has no zip.");
    }
    unpackArchive(join(root, "real.zip"), out, PUBLISH_LIMITS);
    expect(readdirSync(join(out, "root")).sort()).toEqual([
      "review.json",
      "storybook",
    ]);
  });

  it.each([
    "/etc/passwd",
    "../evil.txt",
    "root/../../evil.txt",
    "root/..",
    "./a.txt",
    "root//a.txt",
    "C:/evil.txt",
    "C:evil.txt",
    "..\\evil.txt",
    "\\\\server\\evil.txt",
    "a\0.txt",
    "root/git~1/config",
    "a\n::error::b.txt",
    "",
  ])("refuses the name %j", (name) => {
    expectRefused(zip({ name: "good.txt" }, { name }), "It has the name");
    expect(existsSync(out)).toBe(false);
  });

  it("refuses a name that is no text", () => {
    expectRefused(zip({ name: Buffer.from([0x61, 0xff]) }), "damaged");
  });

  it.each([
    ["a link", { mode: 0o120777, content: "/etc" }, "is a link"],
    ["a pipe", { mode: 0o010644 }, "no plain file"],
    ["a folder that is a file", { mode: 0o040755 }, "no plain file"],
    ["a password", { flags: 1 }, "password"],
    ["another compression", { method: 12 }, "compression"],
  ])("refuses %s before it writes a file", (_, part, text) => {
    expectRefused(zip({ name: "good.txt" }, { name: "a", ...part }), text);
    expect(existsSync(out)).toBe(false);
  });

  it("refuses the same name twice, and a file that is a folder too", () => {
    expectRefused(zip({ name: "a" }, { name: "a" }), "twice");
    expectRefused(zip({ name: "a" }, { name: "a/b" }), "a file and a folder");
    expectRefused(zip({ name: "a/b" }, { name: "a" }), "a file and a folder");
    expect(existsSync(out)).toBe(false);
  });

  it("refuses too many files, folders and bytes", () => {
    const two = zip(
      { name: "a", content: "123" },
      { name: "b", content: "456" },
    );
    unpack(two, { files: 2, bytes: 6 });
    rmSync(out, { recursive: true });
    expectRefused(two, "1 files", { files: 1 });
    expectRefused(two, "MB", { bytes: 5 });
    expectRefused(zip({ name: "a/b/c/d" }), "2 files", { files: 2 });
    expect(existsSync(out)).toBe(false);
  });

  it("stops a file that unpacks to more than the archive says", () => {
    const content = "0".repeat(5_000_000);
    expectRefused(zip({ name: "a", content, size: 10 }), '"a" is damaged');
    expectRefused(zip({ name: "a", content, size: 0 }), '"a" is damaged');
    expect(readdirSync(out)).toEqual([]);
  });

  it("refuses a wrong checksum, and a file that is no archive", () => {
    expectRefused(
      zip({ name: "a", content: "x", checksum: 1 }),
      '"a" is damaged',
    );
    expectRefused(Buffer.from("no zip"), "no zip file");
    expectRefused(Buffer.alloc(0), "no zip file");
    const good = zip({ name: "a", content: "x" });
    expectRefused(good.subarray(0, -1), "no zip file");
    expectRefused(good.subarray(4), "damaged");
  });
});
