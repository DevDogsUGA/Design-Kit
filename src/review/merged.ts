/**
 * Which approval files are on the default branch. Merging a pull request is the
 * approval, so every other approval is only proposed. This compares files and
 * not the names of branches, and it only reads what Git has on this computer.
 */
import { createHash } from "node:crypto";
import { type RunCommand, runCommand } from "../core/transaction";
import { withLf } from "./approval-file";
import { APPROVALS_FOLDER } from "./contract";
import { findRepository } from "./repository";

/**
 * Takes the bytes of the approval files by path, and returns the paths of those
 * that the default branch has with the same content.
 */
export type MergedReader = (
  contents: ReadonlyMap<string, Buffer>,
) => Promise<Set<string>>;

/** The first one that exists is the default branch. */
const DEFAULT_BRANCHES = ["HEAD", "main", "master"].map(
  (name) => `refs/remotes/origin/${name}`,
);

/** A partial clone would otherwise download what it lacks. */
const LOCAL_ONLY = { GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" };

/** When Git cannot say what the default branch has, no approval is on it. */
export function createMergedReader(
  appDir: string,
  run: RunCommand = runCommand,
): MergedReader {
  let known: { commit: string; blobs: ReadonlyMap<string, string> } | null =
    null;

  async function git(...args: string[]): Promise<string | null> {
    const { status, stdout } = await run("git", args, {
      cwd: appDir,
      env: LOCAL_ONLY,
    });
    return status === 0 ? stdout : null;
  }

  async function findCommit(): Promise<string | null> {
    const found = await git(
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      ...DEFAULT_BRANCHES,
    );
    const commits = new Map(
      (found ?? "").split("\n").flatMap((line): [string, string][] => {
        const [name, commit] = line.split(" ");
        return name && commit ? [[name, commit]] : [];
      }),
    );
    const name = DEFAULT_BRANCHES.find((branch) => commits.has(branch));
    return name === undefined ? null : (commits.get(name) ?? null);
  }

  /** The id of each approval file in a commit, by path from the app. */
  async function readBlobs(
    commit: string,
  ): Promise<ReadonlyMap<string, string>> {
    if (known?.commit === commit) return known.blobs;
    const listed = await git("ls-tree", "-z", commit, `${APPROVALS_FOLDER}/`);
    if (listed === null) return new Map();
    const blobs = new Map(
      listed.split("\0").flatMap((line): [string, string][] => {
        // "<mode> <type> <id>\t<path>". Another mode is a link or a folder.
        const [, id, path] =
          /^100\d{3} blob ([0-9a-f]+)\t(.+)$/s.exec(line) ?? [];
        return id !== undefined && path !== undefined ? [[path, id]] : [];
      }),
    );
    known = { commit, blobs };
    return blobs;
  }

  return async (contents) => {
    if (contents.size === 0 || findRepository(appDir) === null)
      return new Set();
    const commit = await findCommit();
    if (commit === null) return new Set();
    const blobs = await readBlobs(commit);
    return new Set(
      [...contents].flatMap(([path, bytes]) => {
        const id = blobs.get(path);
        return id !== undefined && isBlob(bytes, id) ? [path] : [];
      }),
    );
  };
}

/**
 * True when Git gives the bytes this id. The repository can have LF line ends
 * where the checkout has CRLF.
 */
function isBlob(bytes: Buffer, id: string): boolean {
  const algorithm = id.length === 64 ? "sha256" : "sha1";
  return [bytes, withLf(bytes)].some(
    (content) =>
      createHash(algorithm)
        .update(`blob ${content.length}\0`)
        .update(content)
        .digest("hex") === id,
  );
}
