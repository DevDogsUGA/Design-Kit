import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RunCommand, runCommand } from "../../src/core/transaction";
import { createMergedReader } from "../../src/review/merged";

const BUTTON = "design-approvals/ui-button.json";
const CARD = "design-approvals/ui-card.json";

let root: string;
/** What the default branch comes from. */
let origin: string;
/** The clone of the reviewer. */
let clone: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();

function write(folder: string, path: string, text: string): void {
  const file = join(folder, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function commit(folder: string, message: string): void {
  git(folder, "add", "--all");
  git(folder, "commit", "--quiet", "-m", message);
}

/** Reads the files on disk, as the studio does, and asks about them. */
async function merged(
  app: string,
  paths = [BUTTON],
  read = createMergedReader(app),
): Promise<string[]> {
  const contents = new Map(
    paths.map((path) => [path, readFileSync(join(app, path))]),
  );
  return [...(await read(contents))];
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "design-kit-merged-"));
  origin = join(root, "origin");
  clone = join(root, "clone");
  // The Git config of this computer may sign commits or name other branches.
  write(
    root,
    "gitconfig",
    "[user]\nname = Ada\nemail = ada@example.invalid\n[init]\ndefaultBranch = main\n",
  );
  vi.stubEnv("GIT_CONFIG_GLOBAL", join(root, "gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  mkdirSync(origin);
  git(origin, "init", "--quiet");
  write(origin, BUTTON, '{ "item": "ui-button" }\n');
  commit(origin, "Approve the button");
  git(root, "clone", "--quiet", origin, clone);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("the approvals on the default branch", () => {
  it("has an approval with the same content", async () => {
    expect(await merged(clone)).toEqual([BUTTON]);
  });
  it("does not have a new or a changed approval, also after a commit", async () => {
    write(clone, CARD, '{ "item": "ui-card" }\n');
    write(clone, BUTTON, '{ "item": "ui-button", "approvedAt": "later" }\n');
    expect(await merged(clone, [BUTTON, CARD])).toEqual([]);
    commit(clone, "Approve the card on the default branch, without a push");
    expect(await merged(clone, [BUTTON, CARD])).toEqual([]);
  });
  it("compares files on a branch, and not the names of branches", async () => {
    git(clone, "switch", "--quiet", "-c", "feat/card");
    expect(await merged(clone)).toEqual([BUTTON]);
    write(clone, CARD, '{ "item": "ui-card" }\n');
    commit(clone, "Approve the card");
    expect(await merged(clone, [BUTTON, CARD])).toEqual([BUTTON]);
  });
  it("works with a detached HEAD", async () => {
    git(clone, "switch", "--quiet", "--detach");
    write(clone, CARD, '{ "item": "ui-card" }\n');
    expect(await merged(clone, [BUTTON, CARD])).toEqual([BUTTON]);
  });
  it("works in a shallow clone", async () => {
    write(origin, CARD, '{ "item": "ui-card" }\n');
    commit(origin, "Approve the card");
    const shallow = join(root, "shallow");
    // Git ignores the depth for a plain path.
    const address = pathToFileURL(origin).href;
    git(root, "clone", "--quiet", "--depth", "1", address, shallow);
    expect(git(shallow, "rev-list", "--count", "HEAD")).toBe("1");
    expect(await merged(shallow, [BUTTON, CARD])).toEqual([BUTTON, CARD]);
  });
  it("finds the folder of an app below the root", async () => {
    write(origin, `apps/web/${CARD}`, '{ "item": "ui-card" }\n');
    commit(origin, "Approve the card of the app");
    git(clone, "pull", "--quiet");
    const app = join(clone, "apps/web");
    write(app, BUTTON, readFileSync(join(clone, BUTTON), "utf8"));
    // The button is merged for the app in the root only.
    expect(await merged(app, [BUTTON, CARD])).toEqual([CARD]);
    expect(await merged(clone)).toEqual([BUTTON]);
  });
  it("ignores the line ends of a checkout on Windows", async () => {
    write(clone, BUTTON, '{ "item": "ui-button" }\r\n');
    expect(await merged(clone)).toEqual([BUTTON]);
  });
});

describe("the default branch", () => {
  it("is origin/HEAD, whatever its name is", async () => {
    git(origin, "branch", "--move", "main", "trunk");
    const other = join(root, "other");
    git(root, "clone", "--quiet", origin, other);
    expect(await merged(other)).toEqual([BUTTON]);
  });
  it.each(["main", "master"])(
    "is origin/%s when origin/HEAD is not set",
    async (name) => {
      git(clone, "update-ref", `refs/remotes/origin/${name}`, "HEAD");
      git(clone, "remote", "set-head", "origin", "--delete");
      if (name !== "main")
        git(clone, "update-ref", "-d", "refs/remotes/origin/main");
      expect(await merged(clone)).toEqual([BUTTON]);
    },
  );
  it("wins over another branch of the remote", async () => {
    git(origin, "switch", "--quiet", "-c", "trunk");
    write(origin, CARD, '{ "item": "ui-card" }\n');
    commit(origin, "Approve the card");
    const other = join(root, "other");
    git(root, "clone", "--quiet", origin, other);
    git(other, "fetch", "--quiet", "origin", "main");
    expect(await merged(other, [CARD])).toEqual([CARD]);
  });
  it("is unknown without a remote, so nothing is merged", async () => {
    expect(await merged(origin)).toEqual([]);
  });
  it("is unknown without a repository or without Git", async () => {
    const plain = join(root, "plain");
    write(plain, BUTTON, "{}\n");
    const run = vi.fn<RunCommand>();
    const read = createMergedReader(plain, run);
    expect(await merged(plain, [BUTTON], read)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    const missing = createMergedReader(clone, () => ({
      ...{ status: null, signal: null, stdout: "", stderr: "" },
      error: new Error("spawn git ENOENT"),
    }));
    expect(await merged(clone, [BUTTON], missing)).toEqual([]);
  });
});

describe("the reader", () => {
  it("reads a commit once, and again when the default branch moves", async () => {
    const run = vi.fn<RunCommand>((...given) => runCommand(...given));
    const count = (name: string) =>
      run.mock.calls.filter(([, args]) => args[0] === name).length;
    const read = createMergedReader(clone, run);
    write(clone, CARD, '{ "item": "ui-card" }\n');
    const both = () => merged(clone, [BUTTON, CARD], read);
    expect(await both()).toEqual([BUTTON]);
    expect(await both()).toEqual([BUTTON]);
    expect(count("ls-tree")).toBe(1);

    write(origin, CARD, '{ "item": "ui-card" }\n');
    commit(origin, "Approve the card");
    // Nobody fetched yet, and the reader never does.
    expect(await both()).toEqual([BUTTON]);
    git(clone, "fetch", "--quiet");
    expect(await both()).toEqual([BUTTON, CARD]);
    expect(count("ls-tree")).toBe(2);
    expect(run.mock.calls.map(([, args]) => args[0])).not.toContain("fetch");

    write(clone, CARD, '{ "item": "ui-card", "approvedAt": "later" }\n');
    expect(await both()).toEqual([BUTTON]);
  });
  it("asks Git nothing while there is no approval", async () => {
    const run = vi.fn<RunCommand>();
    expect([...(await createMergedReader(clone, run)(new Map()))]).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });
  it("asks again after Git failed", async () => {
    let isBroken = true;
    const read = createMergedReader(clone, (command, args, options) =>
      isBroken && args[0] === "ls-tree"
        ? { status: 128, signal: null, stdout: "", stderr: "fatal" }
        : runCommand(command, args, options),
    );
    expect(await merged(clone, [BUTTON], read)).toEqual([]);
    isBroken = false;
    expect(await merged(clone, [BUTTON], read)).toEqual([BUTTON]);
  });
});
