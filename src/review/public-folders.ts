/**
 * Finds the public folders of an app in a commit, and the address of each file in
 * them. It reads the configs as text, because nobody trusts their code.
 */
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import type * as TsMorph from "ts-morph";
import { nodesIn } from "../core/bindings";
import {
  loadTs,
  parseSource,
  resolveValue,
  toPosixPath,
} from "../core/stories";
import { type CommitFiles, isInside } from "./commit-files";

type Ts = typeof TsMorph.ts;
type Node = TsMorph.ts.Node;

interface PublicFolder {
  folder: string;
  /** What the address of each file in it starts with, such as "static/". */
  prefix: string;
}

/** Links that lead to folders with links can have more paths than files. */
const MOST_LINKS = 1000;

/** The files by their address, without the slash at its start. */
export function listPublicFiles(
  commit: CommitFiles,
  appDir: string,
): Map<string, string[]> {
  const byAddress = new Map<string, string[]>();
  let links = 0;

  function add(folder: string, prefix: string, above: readonly string[]) {
    for (const file of commit.list(folder)) {
      if (!commit.isSource(file) || !commit.isFile(file)) continue;
      const address = prefix + toPosixPath(file.slice(folder.length + 1));
      const target = commit.behindLinks(file);
      if (target === null || !commit.isFolder(target) || isCode(target)) {
        byAddress.set(address, [...(byAddress.get(address) ?? []), file]);
      } else if (![...above, folder].includes(target)) {
        links += 1;
        if (links > MOST_LINKS)
          throw new Error(
            `The public folders of ${commit.nameOf(appDir) || "the app"} have more than ${MOST_LINKS} links to folders, so nobody can list their files.`,
          );
        add(target, `${address}/`, [...above, folder]);
      }
    }
  }

  // The code of the app is no public folder, whatever the config says.
  const isCode = (folder: string) => isInside(folder, join(appDir, "src"));
  const seen = new Set<string>();
  for (const { folder: path, prefix } of [
    { folder: join(appDir, "public"), prefix: "" },
    ...foldersInConfigs(commit, appDir),
  ]) {
    const folder = commit.behindLinks(path);
    const key = `${prefix} ${folder}`;
    if (folder === null || seen.has(key)) continue;
    seen.add(key);
    if (commit.isFolder(folder) && !isCode(folder)) add(folder, prefix, []);
  }
  return byAddress;
}

export interface PublicFilesOnDisk {
  files: string[];
  /** The files with an address that another file has too. */
  rivals: string[];
}

/** The same files as they are on the disk now, with their real folders. */
export function listPublicFilesOnDisk(appDir: string): PublicFilesOnDisk {
  const configs = [appDir, join(appDir, ".storybook")].flatMap((folder) =>
    namesIn(folder).map((name) => join(folder, name)),
  );
  const found = new Set<string>();
  const byAddress = new Map<string, Set<string>>();
  const starts = [
    { folder: join(appDir, "public"), prefix: "" },
    ...foldersInConfigs(
      {
        list: () => configs,
        // A read of a named pipe may never end.
        readText: (file) =>
          statSync(file, { throwIfNoEntry: false })?.isFile()
            ? readFileSync(file, "utf8")
            : undefined,
      },
      appDir,
    ),
  ].filter(({ folder }) => !isInside(folder, join(appDir, "src")));
  for (const start of starts) {
    // A link can lead back to a folder above it.
    const seen = new Set<string>();
    const queue = [start];
    for (let next = queue.pop(); next; next = queue.pop()) {
      const { folder, prefix } = next;
      if (!isFolder(folder)) continue;
      const real = realpathSync.native(folder);
      if (seen.has(real)) continue;
      seen.add(real);
      for (const name of namesIn(real)) {
        const path = join(real, name);
        const address = prefix + name;
        if (isFolder(path)) queue.push({ folder: path, prefix: `${address}/` });
        else {
          found.add(path);
          const others = byAddress.get(address) ?? new Set();
          byAddress.set(address, others.add(path));
        }
      }
    }
  }
  const rivals = [...byAddress.values()].filter(({ size }) => size > 1);
  return {
    files: [...found].sort(),
    rivals: [...new Set(rivals.flatMap((files) => [...files]))],
  };
}

const isFolder = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    // The folder is gone, or nobody made it.
    return [];
  }
}

/** Only running a config would show a folder that it does not name as text. */
function foldersInConfigs(
  commit: Pick<CommitFiles, "list" | "readText">,
  appDir: string,
): PublicFolder[] {
  const storybook = join(appDir, ".storybook");
  return commit.list(appDir).flatMap((file) => {
    const isConfig =
      (dirname(file) === appDir &&
        /^vite\.config\.[cm]?[jt]s$/.test(basename(file))) ||
      (dirname(file) === storybook &&
        /^main\.[cm]?[jt]sx?$/.test(basename(file)));
    const text = isConfig ? commit.readText(file) : undefined;
    return text === undefined
      ? []
      : foldersInConfig(text, file).map(({ folder, prefix }) => ({
          folder: resolve(dirname(file), folder),
          prefix,
        }));
  });
}

/** Every text in the value of `publicDir` or `staticDirs`. */
function foldersInConfig(text: string, fileName: string): PublicFolder[] {
  if (!/publicDir|staticDirs/.test(text)) return [];
  const ts = loadTs();
  const file = parseSource(ts, text, fileName);
  const found: PublicFolder[] = [];
  for (const node of nodesIn(ts, file)) {
    if (
      !ts.isPropertyAssignment(node) &&
      !ts.isShorthandPropertyAssignment(node)
    )
      continue;
    const name = keyOf(ts, node.name);
    if (name !== "publicDir" && name !== "staticDirs") continue;
    const value = resolveValue(
      ts,
      file,
      ts.isPropertyAssignment(node) ? node.initializer : node.name,
    );
    const entries = ts.isArrayLiteralExpression(value)
      ? value.elements.map((entry) => resolveValue(ts, file, entry))
      : [value];
    for (const entry of entries) {
      const { from = entry, to } = ts.isObjectLiteralExpression(entry)
        ? readMount(ts, entry)
        : {};
      const target = to && resolveValue(ts, file, to);
      const address =
        target && ts.isStringLiteralLike(target) ? target.text : "";
      for (const text of pathsIn(ts, resolveValue(ts, file, from))) {
        // Storybook also takes "../assets:/static".
        const [, start = text, end = address] =
          (name === "staticDirs" && /^(.{2,}?):([^:]*)$/.exec(text)) || [];
        const prefix = posix.join("/", toPosixPath(end), "/").slice(1);
        found.push({ folder: start, prefix });
      }
    }
  }
  return found;
}

/** The values of `{ from: "../assets", to: "/static" }`. */
function readMount(ts: Ts, object: TsMorph.ts.ObjectLiteralExpression) {
  const valueOf = (name: string) => {
    const entry = object.properties.findLast(
      (property) => property.name && keyOf(ts, property.name) === name,
    );
    if (!entry) return undefined;
    if (ts.isPropertyAssignment(entry)) return entry.initializer;
    return ts.isShorthandPropertyAssignment(entry) ? entry.name : undefined;
  };
  const [from, to] = [valueOf("from"), valueOf("to")];
  return { ...(from && { from }), ...(to && { to }) };
}

const keyOf = (ts: Ts, name: Node): string | null =>
  ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : null;

/**
 * Each text, and one path for all the text in a call, such as
 * `join(import.meta.dirname, "..", "assets")`.
 */
function pathsIn(ts: Ts, start: Node): string[] {
  const inCalls = new Set<Node>();
  const found: string[] = [];
  // A call comes before what is in it.
  for (const node of nodesIn(ts, start)) {
    if (ts.isCallExpression(node)) {
      const texts = node.arguments.filter(ts.isStringLiteralLike);
      for (const text of texts) inCalls.add(text);
      found.push(posix.join(...texts.map(({ text }) => toPosixPath(text))));
    } else if (ts.isStringLiteralLike(node) && !inCalls.has(node))
      found.push(node.text);
  }
  return found.filter((path) => path !== "" && path !== ".");
}
