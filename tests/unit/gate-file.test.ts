import { describe, expect, it } from "vitest";
import {
  GATE_FILE_LIMITS,
  type GateFile,
  idOfApp,
  isAppId,
  readGateFile,
} from "../../src/gate/gate-file";

const HASH = "a".repeat(64);
const text = (path: string) => ({
  path,
  oldPath: path,
  isRemoved: false,
  kind: "text" as const,
  diff: "@@ -1 +1 @@\n-a\n+b\n",
});

const FILE: GateFile = {
  designKitGate: 1,
  host: "github",
  repository: "DevDogsUGA/.github",
  change: {
    id: "12",
    url: "https://github.com/DevDogsUGA/x/pull/12",
    head: "1".repeat(40),
    base: { branch: "main", commit: "2".repeat(40) },
    author: { id: "7", name: "ada" },
  },
  createdAt: "2026-12-27T10:00:00.000Z",
  authorCanApprove: false,
  apps: [
    { folder: ".", id: "root" },
    { folder: "apps/web", id: "apps--web" },
  ],
  items: [
    {
      story: "apps/web/src/card.stories.tsx",
      app: "apps--web",
      state: "changed",
      hash: HASH,
      files: [text("apps/web/src/card.tsx")],
    },
    {
      story: "a.stories.tsx",
      app: "root",
      state: "added",
      hash: HASH,
      files: [],
    },
    { story: "b.mdx", app: "root", state: "unchanged", hash: null, files: [] },
    { story: "c.mdx", app: "root", state: "removed", files: [] },
    {
      story: "design-kit.json",
      app: "root",
      state: "unknown",
      reasons: ["It is damaged."],
      files: [],
    },
  ],
  otherFiles: [
    { path: "new", oldPath: null, isRemoved: false, kind: "text", diff: "" },
    {
      path: "gone.png",
      oldPath: "gone.png",
      isRemoved: true,
      kind: "left-out",
      reason: "binary",
    },
    // Git takes such names.
    text('a\n<img src=x onerror=alert(1)>/$(id)/"b\\c".txt'),
  ],
  notes: ["pnpm-lock.yaml changed."],
};

const copy = (): Record<string, unknown> => JSON.parse(JSON.stringify(FILE));
/** Replaces the value behind a path such as "items.0.hash". Undefined deletes it. */
function withValue(path: string, value: unknown): string {
  const file = copy();
  const keys = path.split(".");
  const last = keys.pop() ?? "";
  let at: unknown = file;
  for (const key of keys)
    at = typeof at === "object" && at !== null ? Reflect.get(at, key) : null;
  if (typeof at !== "object" || at === null) throw new Error(path);
  if (value === undefined) Reflect.deleteProperty(at, last);
  else Reflect.set(at, last, value);
  return JSON.stringify(file);
}
const errorOf = (json: string): string => {
  const read = readGateFile(json);
  if (read.kind !== "invalid") throw new Error(`It is ${read.kind}.`);
  return read.error;
};

describe("readGateFile", () => {
  it("returns what the job wrote", () => {
    expect(readGateFile(JSON.stringify(FILE))).toEqual({
      kind: "read",
      gate: FILE,
    });
    const local = {
      ...FILE,
      host: "local",
      repository: null,
      change: { ...FILE.change, url: null, head: null, author: null },
    };
    expect(readGateFile(JSON.stringify(local)).kind).toBe("read");
  });

  it.each(["approvedBelow", "requestedBelow"])(
    "reads a file with %s for an item, and one without it",
    (key) => {
      const reasons = ["ada wrote a review in pull request 11."];
      const read = readGateFile(withValue(`items.0.${key}`, reasons));
      expect(read).toMatchObject({
        kind: "read",
        gate: { items: [{ [key]: reasons }, {}, {}, {}, {}] },
      });
      expect(FILE.items[0]).not.toHaveProperty(key);
    },
  );

  it("names a newer version, and refuses every other one", () => {
    expect(readGateFile(withValue("designKitGate", 2))).toMatchObject({
      kind: "newer",
      version: 2,
    });
    for (const version of [0, -1, 1.5, "1", null])
      expect(errorOf(withValue("designKitGate", version))).toContain("version");
    for (const json of ["", "[]", "null", "{}", '{"a":'])
      expect(errorOf(json)).toContain("cannot be used");
  });

  it.each([
    ["host", "svn"],
    ["repository", "a"],
    ["repository", "a/../b"],
    ["repository", "a/b?c"],
    ["repository", "https://evil.example/a"],
    ["change.url", "javascript:alert(1)"],
    ["change.url", "http://github.com/a"],
    ["change.url", "https://user@github.com/a"],
    ["change.url", "https://github.com/a\n"],
    ["change.head", "main"],
    ["change.head", "1".repeat(39)],
    ["change.base.commit", null],
    ["change.author", undefined],
    ["change.author.id", 7],
    ["change.author.email", "x"],
    ["createdAt", "2026-12-27T10:00:00Z"],
    ["createdAt", "2026-02-31T10:00:00.000Z"],
    ["authorCanApprove", "true"],
    ["apps.1.id", "root"],
    ["apps.1.id", "../x"],
    ["apps.1.folder", "../x"],
    ["apps.1.folder", "/apps"],
    ["items.0.app", "other"],
    ["items.0.story", "src/card.stories.tsx"],
    ["items.0.story", "apps/web/../../x"],
    ["items.0.state", "approved"],
    ["items.0.hash", "abc"],
    ["items.0.hash", null],
    ["items.0.reasons", ["x"]],
    ["items.0.approvedBelow", []],
    ["items.0.approvedBelow", "ada"],
    ["items.2.approvedBelow", ["ada approved it."]],
    ["items.0.requestedBelow", []],
    ["items.0.requestedBelow", [1]],
    ["items.2.requestedBelow", ["ada asks for a change."]],
    ["items.1.story", "apps/web/src/card.stories.tsx"],
    ["items.3.hash", HASH],
    ["items.4.reasons", []],
    ["items.4.reasons.0", ""],
    ["items.0.files.0.path", "../secret"],
    ["items.0.files.0.path", "a\0b"],
    ["items.0.files.0.isRemoved", 0],
    ["items.0.files.0.kind", "html"],
    ["items.0.files.0.diff", "<b>"],
    ["items.0.files.0.reason", "binary"],
    ["otherFiles.0.path", "gone.png"],
    ["otherFiles.1.oldPath", null],
    ["otherFiles.1.reason", "secret"],
    ["notes", "x"],
    ["notes.0", "x".repeat(GATE_FILE_LIMITS.text + 1)],
    ["items.0.files.0.diff", `@@ ${"x".repeat(GATE_FILE_LIMITS.diff)}`],
    ["more", 1],
  ])("refuses %s with the value %j", (path, value) => {
    expect(errorOf(withValue(path, value))).toContain("cannot be used");
  });

  it("does not take a key from a prototype", () => {
    expect(
      errorOf('{"designKitGate":1,"__proto__":{"host":"github"}}'),
    ).toContain("has no");
  });
});

describe("idOfApp", () => {
  it("is a name for one folder", () => {
    expect(idOfApp(".")).toBe("root");
    expect(idOfApp("apps/web")).toBe("apps--web");
    for (const id of ["root", "apps--web", "a.b_c-1"])
      expect(isAppId(id)).toBe(true);
    for (const id of ["", ".", "..", ".git", "a/b", "a b", "a\n", "ä"])
      expect(isAppId(id)).toBe(false);
  });
});
