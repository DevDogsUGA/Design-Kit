/**
 * The files that differ between two commits, for the review page and for the
 * notes. Git reads only its own objects here, so no filter, no other diff program
 * and no attribute of the pull request takes part. A file that the pull request
 * calls binary in `.gitattributes` still shows its text.
 */
import { type FileDiff, GATE_FILE_LIMITS } from "./gate-file";
import { readGit } from "./git";

export interface ChangedFile {
  path: string;
  /** Null for a new file. */
  oldPath: string | null;
  isRemoved: boolean;
  before: Version | null;
  after: Version | null;
}

/** What a commit has at a path. */
interface Version {
  /** Git's id of the content, or of the commit of a submodule. */
  id: string;
  isSubmodule: boolean;
}

export interface Commits {
  base: string;
  head: string;
}

/** `folder` is in a repository that has both commits. */
export async function listChangedFiles(
  folder: string,
  { base, head }: Commits,
): Promise<ChangedFile[]> {
  const text = await readGit(folder, [
    ...["diff-tree", "-r", "-z", "-M", "-l1000", "--raw", "--no-abbrev"],
    ...["--no-ext-diff", "--no-textconv", base, head, "--"],
  ]);
  const parts = text.split("\0");
  const files: ChangedFile[] = [];
  for (let index = 0; index < parts.length - 1;) {
    const line = parts[index++] ?? "";
    const [, oldMode, newMode, oldId = "", newId = "", kind] =
      /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(line) ?? [];
    if (kind === undefined)
      throw new Error("Git lists the changed files in an unknown format.");
    const from = parts[index++] ?? "";
    const path = kind === "R" || kind === "C" ? (parts[index++] ?? "") : from;
    const versionOf = (mode: string | undefined, id: string) =>
      mode === "000000" ? null : { id, isSubmodule: mode === "160000" };
    files.push({
      path,
      oldPath: kind === "A" ? null : from,
      isRemoved: kind === "D",
      before: versionOf(oldMode, oldId),
      after: versionOf(newMode, newId),
    });
  }
  return files;
}

/** Each one starts Git once or twice. */
const MOST_DIFFS = 3000;

/** The changes of each file, by its path. */
export async function readDiffs(
  folder: string,
  files: readonly ChangedFile[],
): Promise<Map<string, FileDiff>> {
  const sizes = await readSizes(folder, files);
  const diffs = new Map<string, FileDiff>();
  for (const [index, file] of files.entries()) {
    const { path, oldPath, isRemoved, before, after } = file;
    const isLarge =
      index >= MOST_DIFFS ||
      [before, after].some(
        (version) =>
          version !== null &&
          (sizes.get(version.id) ?? 0) > GATE_FILE_LIMITS.diff,
      );
    diffs.set(path, {
      ...{ path, oldPath, isRemoved },
      ...(isLarge
        ? { kind: "left-out", reason: "too-large" }
        : await readDiff(folder, before, after)),
    });
  }
  return diffs;
}

/** The size of each content in bytes. A submodule has none. */
async function readSizes(
  folder: string,
  files: readonly ChangedFile[],
): Promise<Map<string, number>> {
  const ids = files.flatMap(({ before, after }) =>
    [before, after].flatMap((version) =>
      version && !version.isSubmodule ? [version.id] : [],
    ),
  );
  if (ids.length === 0) return new Map();
  const text = await readGit(
    folder,
    ["cat-file", "--batch-check=%(objectname) %(objectsize)"],
    `${ids.join("\n")}\n`,
  );
  return new Map(
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [id = "", size = ""] = line.split(" ");
        if (!/^\d+$/.test(size))
          throw new Error(
            `Git lacks the content ${id} of a changed file. Fetch both commits.`,
          );
        return [id, Number(size)];
      }),
  );
}

type Content =
  | { kind: "text"; diff: string }
  | { kind: "left-out"; reason: "binary" | "too-large" };

async function readDiff(
  folder: string,
  before: Version | null,
  after: Version | null,
): Promise<Content> {
  if (before?.id === after?.id) return { kind: "text", diff: "" };
  if (before && after && !before.isSubmodule && !after.isSubmodule)
    return cutHeader(
      await readGit(folder, [
        ...["diff", "--no-ext-diff", "--no-textconv", "--no-color"],
        ...["--unified=3", "--inter-hunk-context=0", before.id, after.id, "--"],
      ]),
    );
  const [removed, added] = await Promise.all([
    listLines(folder, before, "-"),
    listLines(folder, after, "+"),
  ]);
  if (removed === null || added === null)
    return { kind: "left-out", reason: "binary" };
  const range = ({ length }: readonly string[]) =>
    length === 0 ? "0,0" : length === 1 ? "1" : `1,${length}`;
  return limit(
    removed.lines.length + added.lines.length === 0
      ? ""
      : `@@ -${range(removed.lines)} +${range(added.lines)} @@\n${removed.text}${added.text}`,
  );
}

/** Nothing before the first "@@" line has text of a file. */
function cutHeader(text: string): Content {
  const start = /^@@ /m.exec(text)?.index;
  if (start === undefined)
    return text === ""
      ? { kind: "text", diff: "" }
      : { kind: "left-out", reason: "binary" };
  return limit(text.slice(start));
}

const limit = (diff: string): Content =>
  diff.length > GATE_FILE_LIMITS.diff
    ? { kind: "left-out", reason: "too-large" }
    : { kind: "text", diff };

/** Every line of a new or a removed file. Null for a binary one. */
async function listLines(
  folder: string,
  version: Version | null,
  mark: "+" | "-",
): Promise<{ lines: string[]; text: string } | null> {
  if (version === null) return { lines: [], text: "" };
  const content = version.isSubmodule
    ? `Subproject commit ${version.id}\n`
    : await readGit(folder, ["cat-file", "blob", version.id]);
  // Git looks for this in the first 8000 bytes too.
  if (content.slice(0, 8000).includes("\0")) return null;
  if (content === "") return { lines: [], text: "" };
  const lines = content.replace(/\n$/, "").split("\n");
  const text = lines.map((line) => `${mark}${line}\n`).join("");
  return {
    lines,
    text: content.endsWith("\n")
      ? text
      : `${text}\\ No newline at end of file\n`,
  };
}

/** The text of a small file in both commits. Null when a commit lacks it. */
export async function readTexts(
  folder: string,
  { before, after }: ChangedFile,
): Promise<[before: string | null, after: string | null]> {
  const read = async (version: Version | null) => {
    if (version === null || version.isSubmodule) return null;
    const size = await readGit(folder, ["cat-file", "-s", version.id]);
    return Number(size) > 1_000_000
      ? null
      : readGit(folder, ["cat-file", "blob", version.id]);
  };
  return [await read(before), await read(after)];
}
