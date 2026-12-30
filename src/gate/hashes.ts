/**
 * Says which components a pull request changes, and gives one hash for each, from
 * the files alone. A trusted job calls this, so nothing here runs code of the
 * pull request or looks into its `node_modules`.
 *
 * It does not notice these changes:
 * - The lockfile or a patch gives a package another version, and every range
 *   stays the same. The same holds for an archive such as "file:vendor/a.tgz".
 * - The config of Vite, PostCSS or Tailwind is another one.
 * - A Git ignore rule changes in which files Tailwind looks for classes. A
 *   tracked file still counts, and its class can lose its styles.
 * - A public file whose address only code puts together, such as
 *   `/${name}.png`. `public-files.ts` finds the others.
 * - A file that only `import.meta.glob`, `Astro.glob`, an alias in the Vite
 *   config or a build script names. When an import leads to nothing because of
 *   that, all files of the app or the package count.
 * - A component that a plugin imports by its tag alone, such as with
 *   `unplugin-vue-components` or Nuxt.
 * - A script behind an unused export of an index file changes the page when it
 *   loads. Style sheets there do count.
 * - The meta of a story gets another status tag, such as `agreed`. This is on
 *   purpose, because Approve in the studio does that.
 *
 * `onNote` gets what the reader sees that it cannot read: stories that only code
 * names, stories outside the app, and paths in the preview HTML without a file.
 */
import { readFileSync } from "node:fs";
import { extname, join, posix, relative } from "node:path";
import {
  CONFIG_FILE_NAME,
  type DesignKitConfig,
  readDesignKitConfig,
} from "../core/config";
import { toPosixPath } from "../core/stories";
import { sha256 } from "../core/transaction";
import { hashSource } from "../review/approval-file";
import {
  type CommitFiles,
  isInside,
  readCommitFiles,
} from "../review/commit-files";
import type { PackageSources } from "../review/package-sources";
import { listPackageNames } from "../review/package-versions";
import {
  createSourceReader,
  type ItemSources,
  type SourceItem,
} from "../review/sources";
import {
  findPreviewFiles,
  isReadableStory,
  type OnNote,
  readStoriesConfig,
} from "./storybook-files";

export type ReviewHash =
  | {
      kind: "known";
      hash: string;
      /** The hash of each file, by its path from the root of the repository. */
      files: Record<string, string>;
      /**
       * Packages with a file that a build writes. `files` has every file that
       * the commit has of them, or what `review.packageSources` names.
       */
      standIns: string[];
    }
  | {
      kind: "unknown";
      /** Whole texts without a full stop. */
      reasons: string[];
      /**
       * What the reader could cover. Null when the commit can also change
       * something that is not in here, so equal files prove nothing.
       */
      files: Record<string, string> | null;
      /**
       * True for a story of a type that nobody can read here. `files` then has
       * the story and nothing that it imports.
       */
      isOnlyStory?: boolean;
    };

/** By item. The key is the path of its story or MDX file from the root. */
export type ReviewHashes = Record<string, ReviewHash>;

export interface ReviewHashOptions {
  /**
   * The folder of a Git checkout of one commit, with its index. Check it out
   * with `core.symlinks=false`.
   */
  root: string;
  /** The folder of the app in it, such as "apps/web". Empty for the root. */
  app: string;
  /**
   * The checkout of the default branch, with its packages installed without
   * scripts. It has the same folder structure.
   */
  installed: string;
  /**
   * `review.packageSources` of the app on the default branch. The value of a head
   * could name a file without the change.
   */
  packageSources?: PackageSources;
  /**
   * Gets a whole sentence for each thing that the reader cannot see and that
   * makes no item unknown, such as a story that only code names. Show them to
   * the person who reads the result.
   */
  onNote?: (note: string) => void;
}

/** Settings that decide where imports lead. A link would hide them. */
const SETTINGS = [
  CONFIG_FILE_NAME,
  "components.json",
  "package.json",
  "tsconfig.json",
];

/**
 * Throws `DesignKitConfigError` when design-kit.json is missing or damaged, and
 * another error when Git cannot list the files of the commit. An item that is
 * not in the result is not in the commit.
 */
export async function readReviewHashes({
  root,
  app,
  installed,
  packageSources = {},
  onNote = () => {},
}: ReviewHashOptions): Promise<ReviewHashes> {
  const commit = await readCommitFiles({ root, installed });
  const appDir = join(commit.root, app);
  if (!isInside(commit.root, appDir))
    throw new Error(`The folder of the app is outside the repository: ${app}`);
  const hidden =
    commit.hiddenBy(appDir) ??
    SETTINGS.map((name) => commit.hiddenBy(join(appDir, name))).find(Boolean);
  if (hidden) throw new Error(`Nobody can read the settings. ${hidden}.`);
  const config = readDesignKitConfig(appDir);
  const named = Object.keys(packageSources);
  if (named.length > 0) {
    const known = listPackageNames(commit);
    for (const name of named)
      if (!known.has(name))
        onNote(
          `review.packageSources names the package ${name}, and no package.json of the repository has that name. So these entries do nothing.`,
        );
  }

  const all = listItems(commit, appDir, config, onNote);
  /** Storybook runs the file behind a link, with the imports from there. */
  const behind = new Map(
    all.flatMap(({ file }) => {
      const found = commit.follow(join(appDir, file));
      return found ? [[file, found]] : [];
    }),
  );
  const own = all.filter(
    ({ file }) => !behind.has(file) && isReadableStory(file),
  );
  const linked = all.flatMap((item): SourceItem[] => {
    const real = behind.get(item.file)?.file;
    return real && isReadableStory(real)
      ? [{ ...item, file: toPosixPath(relative(appDir, real)) }]
      : [];
  });
  const preview = findPreviewFiles(commit, appDir, onNote);
  const reader = createSourceReader({
    ...{ appDir, config, commit, preview, packageSources, onNote },
  });
  const sources = {
    ...(await reader.read(own, linked)),
    // The file can be a story of its own too, so these are no items beside it.
    ...(linked.length > 0 && (await reader.read(linked, own))),
  };
  const place = commit.nameOf(appDir);
  return Object.fromEntries(
    all.map(({ file }): [string, ReviewHash] => {
      const path = posix.join(place, file);
      const link = behind.get(file);
      const real = link?.file ?? join(appDir, file);
      const hidden = link ? null : commit.hiddenBy(real);
      if (hidden !== null)
        return [path, { kind: "unknown", reasons: [hidden], files: null }];
      const hash = isReadableStory(real)
        ? describe(sources[file]!, place)
        : describeOnlyStory(commit.nameOf(real), readFileSync(real));
      return [path, link ? describeLinked(commit, link, hash) : hash];
    }),
  );
}

/**
 * Nobody can ask Storybook here, because its config is code of the pull request.
 * So this lists every story file of the app, and every MDX file in `src` and in
 * the folder of the foundations, as the generated config does. It adds what the
 * config names in plain text. It does not list every MDX file of the app, because
 * a site can have hundreds of pages in MDX.
 */
function listItems(
  commit: CommitFiles,
  appDir: string,
  { paths }: DesignKitConfig,
  onNote: OnNote,
): SourceItem[] {
  const documents = ["src", paths.foundations].map((path) =>
    join(appDir, path),
  );
  const isNamed = readStoriesConfig(commit, appDir, onNote);
  return commit
    .list(appDir)
    .filter(
      (file) =>
        commit.isSource(file) &&
        commit.isFile(file) &&
        (/\.stories\.[cm]?[jt]sx?$/.test(file) ||
          (file.endsWith(".mdx") &&
            documents.some((folder) => isInside(folder, file))) ||
          isNamed(file)),
    )
    .map((path) => {
      const file = toPosixPath(path.slice(appDir.length + 1));
      return {
        id: file,
        file,
        kind: file.endsWith(".mdx") ? "docs" : "component",
      };
    });
}

/**
 * An approval belongs to one file, so nobody can approve a story behind a link.
 * One that did not change needs no approval.
 */
function describeLinked(
  commit: CommitFiles,
  { links, file }: { links: string[]; file: string },
  hash: ReviewHash,
): ReviewHash {
  const [link = "", ...others] = links;
  const ids = [link, ...others].map((path) => [
    commit.nameOf(path),
    `link ${commit.idOf(path)}`,
  ]);
  return {
    kind: "unknown",
    reasons: [
      `${commit.nameOf(link)} is a link to ${commit.nameOf(file)}, and nobody can approve a story behind a link. Put the story there as a file`,
      ...(hash.kind === "unknown" ? hash.reasons : []),
    ],
    files: hash.files && { ...hash.files, ...Object.fromEntries(ids) },
    ...(hash.kind === "unknown" && hash.isOnlyStory && { isOnlyStory: true }),
  };
}

/** Without this item, the story could take the place of one that needs a review. */
const describeOnlyStory = (path: string, content: Buffer): ReviewHash => ({
  kind: "unknown",
  isOnlyStory: true,
  reasons: [
    `The check cannot read a story of the type "${extname(path)}" or find the files behind it. Write it in TypeScript, JavaScript, MDX, Vue, Svelte or Astro, or take this type out of "stories" in the config of Storybook`,
  ],
  files: { [path]: hashSource(content) },
});

function describe(
  { files: own, standIns = [], problems = [] }: ItemSources,
  place: string,
): ReviewHash {
  const files = Object.fromEntries(
    Object.entries(own)
      .map(([path, hash]) => [posix.join(place, path), hash] as const)
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  const reasons = problems.map(({ text }) => text);
  let isHidden = problems.some((problem) => problem.isHidden);
  // Such a name could pass for two lines of the text that the hash covers.
  const broken = Object.keys(files).find((path) => /[\r\n]/.test(path));
  if (broken !== undefined) {
    reasons.push(`${JSON.stringify(broken)} has a line break in its name`);
    isHidden = true;
  }
  if (reasons.length > 0)
    return { kind: "unknown", reasons, files: isHidden ? null : files };
  return { kind: "known", hash: hashFiles(files), files, standIns };
}

/** `files` is sorted. */
function hashFiles(files: Record<string, string>): string {
  const lines = Object.entries(files).map(([path, hash]) => `${path} ${hash}`);
  return sha256(["design-kit-review-hash 1", ...lines].join("\n"));
}

export type ItemChange =
  | "unchanged"
  | "changed"
  | "added"
  | "removed"
  /** Someone has to look, because the reader cannot. The head has the reasons. */
  | "unknown";

/**
 * Compares each item of two commits. An item whose files are the same is
 * unchanged, also when the head asks for another version of a package. The
 * reasons of the head then name that package.
 */
export function compareItems(
  base: ReviewHashes,
  head: ReviewHashes,
): Record<string, ItemChange> {
  const paths = new Set([...Object.keys(base), ...Object.keys(head)]);
  return Object.fromEntries(
    [...paths].sort().map((path): [string, ItemChange] => {
      const before = Object.hasOwn(base, path) ? base[path] : undefined;
      const after = Object.hasOwn(head, path) ? head[path] : undefined;
      if (!after) return [path, "removed"];
      if (before?.files && after.files && isSame(before.files, after.files))
        return [path, "unchanged"];
      if (after.kind === "unknown") return [path, "unknown"];
      return [path, before ? "changed" : "added"];
    }),
  );
}

const isSame = (
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean => hashFiles(a) === hashFiles(b);
