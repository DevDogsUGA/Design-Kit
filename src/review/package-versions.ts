/**
 * Compares the versions that a commit asks for with those of the trusted
 * checkout, whose packages the reader looks into. It compares ranges and not
 * versions, so it does not notice a change of the lockfile alone.
 */
import { readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import type { CommitFiles } from "./commit-files";
import { isRecord } from "./values";

const SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
/**
 * A version, a range or a tag of the registry. Everything else can lead to a
 * folder, also without a word such as "file:", as in "../render".
 */
const REGISTRY_RANGE = /^[^./:\\][^/:\\]*$/;
/** Files that can set the version of a package for the whole repository. */
const SHARED_FILES = ["pnpm-workspace.yaml", ".yarnrc.yml", "package.json"];

export interface PackageVersions {
  /**
   * Why the installed package can be another one than the commit gets. Null when
   * both ask for the same range. For a package of the repository, only shared
   * settings that name it count. Its files are in the hash, so an edit for
   * another package must not open each item that uses it.
   */
  problemOf: (name: string, from: string, isLocal?: boolean) => string | null;
  /** True when a package.json above `from` asks for the package. */
  isAsked: (name: string, from: string) => boolean;
  /**
   * The package.json that asks for the package, and its range, when it has the
   * package only in `optionalDependencies` or as an optional peer. The default
   * branch has to say the same, or a pull request could mark a package that
   * nobody can look into. Null for every other package, and for each one with a
   * folder in the commit, whose files belong into the hash.
   */
  optionalOf: (
    name: string,
    from: string,
  ) => { manifest: string; range: string } | null;
  /**
   * The folders with this package name, when a package.json asks for a package
   * of the repository. The package manager can copy such a package into
   * node_modules, where it is no link. Null for every other package, and for an
   * archive such as "file:vendor/a.tgz", because nothing here unpacks one. With
   * `isCopy`, only a "file:" range counts, because one package manager makes a
   * link for it and another one a copy.
   */
  foldersOf: (
    name: string,
    from: string,
    isCopy?: boolean,
  ) => readonly string[] | null;
}

export function createPackageVersions(commit: CommitFiles): PackageVersions {
  const { root, installed } = commit;
  const manifests = new Map<string, Record<string, unknown> | null>();
  const texts = new Map<string, string>();
  const answers = new Map<string, string | null>();
  let folders: Map<string, string[]> | null = null;

  /** The text of a file in the commit or in the trusted checkout. */
  function readFrom(base: string, path: string): string {
    const file = join(base, path);
    let text = texts.get(file);
    if (text === undefined) {
      text = (base === root ? commit.readText(file) : readText(file)) ?? "";
      texts.set(file, text);
    }
    return text;
  }

  function readManifest(base: string, folder: string) {
    const file = join(base, folder, "package.json");
    let manifest = manifests.get(file);
    if (manifest === undefined) {
      manifest = parseObject(readFrom(base, join(folder, "package.json")));
      manifests.set(file, manifest);
    }
    return manifest;
  }

  /** Every folder of the commit with a package.json, by the name in it. */
  function findFolders(): Map<string, string[]> {
    const found = new Map<string, string[]>();
    for (const file of commit.list(root)) {
      if (basename(file) !== "package.json" || !commit.isSource(file)) continue;
      const folder = dirname(file);
      const name = readManifest(root, relative(root, folder))?.name;
      if (typeof name === "string")
        found.set(name, [...(found.get(name) ?? []), folder]);
    }
    return found;
  }

  /** What the nearest package.json that names the package asks for. */
  function findAsked(base: string, name: string, from: string) {
    for (let folder = relative(root, dirname(from)); ; folder = above(folder)) {
      const manifest = readManifest(base, folder);
      const asked = SECTIONS.flatMap((section) => {
        const range = valueOf(manifest?.[section], name);
        return typeof range === "string" ? [range] : [];
      });
      if (asked.length > 0 || folder === "") return { folder, asked };
    }
  }

  const findRanges = (base: string, name: string, from: string): string[] => [
    ...new Set(findAsked(base, name, from).asked),
  ];

  function compare(
    name: string,
    from: string,
    isLocal: boolean,
  ): string | null {
    const [asked, there] = [root, installed].map((base) =>
      findRanges(base, name, from).join(" and "),
    );
    const describe = (range?: string) =>
      range ? `${name} ${range}` : `no version of ${name}`;
    if (asked !== there)
      return `The pull request asks for ${describe(asked)}, and the default branch asks for ${describe(there)}`;
    const changed = SHARED_FILES.find((file) => {
      const [now = "", before = ""] = [root, installed].map((base) =>
        linesAbout(name, readFrom(base, file), file),
      );
      const isNamed = now.includes(name) || before.includes(name);
      return now !== before && (isNamed || !isLocal);
    });
    return changed === undefined
      ? null
      : `${changed} can set another version of ${name} than on the default branch`;
  }

  function problemOf(name: string, from: string, isLocal = false) {
    if (root === installed) return null;
    const key = `${name} ${isLocal}\n${dirname(from)}`;
    let answer = answers.get(key);
    if (answer === undefined) {
      answer = compare(name, from, isLocal);
      answers.set(key, answer);
    }
    return answer;
  }

  /**
   * Every range for an optional package, or null when it is not optional. A
   * package.json in a folder above the nearest one counts too. When the nearest
   * one gets no package, an import finds the package of the next.
   */
  function optionalIn(base: string, name: string, from: string): string | null {
    const ranges: string[] = [];
    for (let folder = relative(root, dirname(from)); ; folder = above(folder)) {
      const manifest = readManifest(base, folder);
      const peer = valueOf(manifest?.peerDependenciesMeta, name);
      for (const section of SECTIONS) {
        const range = valueOf(manifest?.[section], name);
        if (range === undefined) continue;
        const isOptional =
          section === "optionalDependencies" ||
          (section === "peerDependencies" &&
            valueOf(peer, "optional") === true);
        if (
          !isOptional ||
          typeof range !== "string" ||
          !REGISTRY_RANGE.test(range)
        )
          return null;
        ranges.push(`${folder} ${range}`);
      }
      if (folder === "") return ranges.length > 0 ? ranges.join("\n") : null;
    }
  }

  /**
   * True when any package.json of the commit has the name for something else than
   * a package of the registry. A package manager can put that at the root.
   */
  const isLocalAnywhere = (name: string): boolean =>
    commit.list(root).some((file) => {
      if (basename(file) !== "package.json" || !commit.isSource(file))
        return false;
      const manifest = readManifest(root, relative(root, dirname(file)));
      return SECTIONS.some((section) => {
        const range = valueOf(manifest?.[section], name);
        return range !== undefined && !REGISTRY_RANGE.test(`${range}`);
      });
    });

  return {
    problemOf,
    isAsked: (name, from) => findRanges(root, name, from).length > 0,
    optionalOf(name, from) {
      const isOptional =
        optionalIn(root, name, from) !== null &&
        optionalIn(root, name, from) === optionalIn(installed, name, from) &&
        problemOf(name, from) === null &&
        !isLocalAnywhere(name) &&
        // An override can lead to a folder too.
        !SHARED_FILES.some((file) =>
          linesAbout(name, readFrom(root, file), file).includes(name),
        );
      folders ??= findFolders();
      // A range such as "^1.0.0" can also lead to a package of the repository.
      if (!isOptional || folders.has(name)) return null;
      return {
        manifest: join(
          root,
          findAsked(root, name, from).folder,
          "package.json",
        ),
        range: findRanges(root, name, from).join(" and "),
      };
    },
    foldersOf(name, from, isCopy = false) {
      const isLocal = findRanges(root, name, from).some(
        (range) =>
          /^(workspace|file|link|portal):(?!.*\.(tgz|tar|tar\.gz)$)/.test(
            range,
          ) &&
          (!isCopy || range.startsWith("file:")),
      );
      if (!isLocal) return null;
      folders ??= findFolders();
      return folders.get(name) ?? [];
    },
  };
}

const valueOf = (record: unknown, key: string): unknown =>
  isRecord(record) && Object.hasOwn(record, key) ? record[key] : undefined;

const above = (folder: string): string => {
  const parent = dirname(folder);
  return parent === "." ? "" : parent;
};

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * The name of each package of the repository, and of each one that a
 * package.json asks for, because a package can be installed under another name.
 */
export function listPackageNames(commit: CommitFiles): ReadonlySet<string> {
  const names = new Set<string>();
  for (const file of commit.list(commit.root)) {
    if (basename(file) !== "package.json" || !commit.isSource(file)) continue;
    const manifest = parseObject(commit.readText(file) ?? "");
    if (typeof manifest?.name === "string") names.add(manifest.name);
    for (const section of SECTIONS) {
      const asked = manifest?.[section];
      if (isRecord(asked))
        for (const name of Object.keys(asked)) names.add(name);
    }
  }
  return names;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** `name: value` with a value on the same line, in YAML or in formatted JSON. */
const ENTRY =
  /^\s*(?:"([^"\\]+)"|'([^']+)'|([^\s"'#:?&*!|>{[-][^"'#:]*))\s*:\s+(?=[^\s{[&*!|>])/;

/**
 * The lines of a settings file that can decide the version of a package. A line
 * about another package is left out. Every line that this cannot read stays, so
 * a change there counts for each package. That includes the names of the
 * sections, so an entry that moves to another catalog counts too.
 */
export function linesAbout(name: string, text: string, file: string): string {
  const isYaml = !file.endsWith(".json");
  return (isYaml ? text : formatOverrides(text))
    .split("\n")
    .map((line) =>
      isYaml ? line.replace(/(^|\s)#.*$/, "").trimEnd() : line.trimEnd(),
    )
    .filter((line) => {
      // A list has names of packages and folders, and no versions.
      if (line === "" || (isYaml && /^\s*-\s+[^\s:{[]+$/.test(line)))
        return false;
      const [, first, second, third] = ENTRY.exec(line) ?? [];
      const key = first ?? second ?? third;
      return key === undefined || isAbout(key, name);
    })
    .join("\n");
}

/** A key can be "a", "a@1", "b>a" or, for Yarn, "b/a". */
function isAbout(key: string, name: string): boolean {
  const start = key.indexOf(name);
  if (start === -1) return false;
  const [before, after] = [key[start - 1], key[start + name.length]];
  return (
    (before === undefined || /[\s>/]/.test(before)) &&
    (after === undefined || /[\s@>]/.test(after))
  );
}

/** The parts of the package.json at the root that override versions. */
function formatOverrides(text: string): string {
  const manifest = parseObject(text);
  if (!manifest) return text;
  const { resolutions, overrides, pnpm, catalog, catalogs, workspaces } =
    manifest;
  const shared = {
    ...{ resolutions, overrides, catalog, catalogs },
    ...(isRecord(pnpm) && { pnpm: pnpm.overrides }),
    ...(isRecord(workspaces) && {
      workspaces: [workspaces.catalog, workspaces.catalogs],
    }),
  };
  return JSON.stringify(shared, null, 1);
}
