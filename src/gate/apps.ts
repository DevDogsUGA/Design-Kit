/**
 * Every app with a kit in one repository. A pull request has one result for all
 * of them. The list comes from commits of the default branch and never from the
 * head, because a pull request must not take its own app out of it.
 */
import { join, posix } from "node:path";
import { CONFIG_FILE_NAME, DesignKitConfigError } from "../core/config";
import {
  type CommitFiles,
  isInside,
  readCommitFiles,
} from "../review/commit-files";
import { APPROVALS_FOLDER } from "../review/contract";
import { isRecord } from "../review/values";
import type { DecideItem, GateSettings } from "./decide";
import { type GateApp, idOfApp, isAppId } from "./gate-file";
import type { ReviewHashes } from "./hashes";
import { readBaseHashes, readDecideItems, readGateSettings } from "./items";
import {
  findUnreadConfig,
  isReadableStory,
  namesAllStories,
  readStoriesConfig,
} from "./storybook-files";

export interface AppsOptions {
  /** A checkout of the merge base, and one of the head. */
  base: string;
  head: string;
  /** The checkout of the default branch, with its packages. */
  installed: string;
  /**
   * Checkouts that have a commit of the default branch. On a person's computer,
   * `installed` can have another branch, so it is not one of them there.
   */
  defaultBranch: readonly string[];
  /** Folders from the root of the repository, from `listApps` or a person. */
  folders: readonly string[];
}

export interface AppsReading {
  apps: GateApp[];
  items: AppItem[];
  /** Whole sentences. They inform and hold nothing back. */
  notes: string[];
  /** Of all apps. */
  before: ReviewHashes;
  after: ReviewHashes;
  /** Story files of the head that no approval file is about. */
  withoutApproval: string[];
  /** Apps whose design-kit.json nobody can read. Each has an unknown item. */
  broken: { folder: string; errors: readonly string[] }[];
}

export type AppItem = DecideItem & {
  /** The id of its app. */
  app: string;
};

/**
 * The folders with a design-kit.json in at least one of the commits, sorted. "."
 * is the root. Each root is a Git checkout, whose index has the answer.
 */
export async function listApps(roots: readonly string[]): Promise<string[]> {
  const folders = new Set<string>();
  for (const root of roots) {
    const commit = await readCommitFiles({ root, installed: root });
    for (const folder of listAppsOf(commit)) folders.add(folder);
  }
  return [...folders].sort();
}

/**
 * The apps that a person named. A wrong name would find no component, and then
 * the check would pass each time. So this throws for a folder that is no app in
 * any of the commits.
 */
export async function checkNamedApps(
  names: readonly string[],
  roots: readonly string[],
): Promise<readonly string[]> {
  const known = await listApps(roots);
  const wrong = names.find((name) => !known.includes(name));
  if (wrong !== undefined)
    throw new Error(
      `${wrong} has no ${CONFIG_FILE_NAME}, so it is no app. The apps are: ${known.join(", ") || "none"}.`,
    );
  return names;
}

const listAppsOf = (commit: CommitFiles): string[] =>
  commit
    .list(commit.root)
    .map((path) => [path, commit.nameOf(path)] as const)
    .filter(
      ([path, name]) =>
        posix.basename(name) === CONFIG_FILE_NAME && commit.isSource(path),
    )
    .map(([, name]) => posix.dirname(name));

export async function readApps({
  base,
  head,
  installed,
  defaultBranch,
  folders,
}: AppsOptions): Promise<AppsReading> {
  const apps = folders.map((folder) => ({ folder, id: idOfApp(folder) }));
  checkIds(apps);
  const commit = await readCommitFiles({ root: head, installed });
  const reading: AppsReading = {
    ...{ apps, items: [], notes: [], before: {}, after: {} },
    ...{ withoutApproval: [], broken: [] },
  };
  const oldFiles = new Set<string>();
  const oldApps = new Set(folders);
  for (const root of defaultBranch) {
    const old = await readCommitFiles({ root, installed: root });
    for (const path of old.list(old.root)) oldFiles.add(old.nameOf(path));
    for (const folder of listAppsOf(old)) oldApps.add(folder);
  }
  const newApps = listAppsOf(commit).filter((folder) => !oldApps.has(folder));
  /** The items of each app that the head still has. */
  const items: (AppItem & { isThere: boolean })[] = [];
  for (const { folder, id } of apps) {
    const one = await readApp(commit, { base, head, installed, folder });
    if (one.errors) reading.broken.push({ folder, errors: one.errors });
    // An app can be in the folder of another one. Its items belong to it alone.
    // A new app gets only new stories, so that no pull request can take a story
    // of the default branch out of the check.
    const isOwn = (story: string) =>
      ownerOf(
        story,
        oldFiles.has(story) ? folders : [...folders, ...newApps],
      ) === folder;
    // An app that moves as a whole has a new folder, and a note says so.
    const isThere = listAppsOf(commit).includes(folder);
    const own = one.items.filter(({ story }) => isOwn(story));
    items.push(...own.map((item) => ({ ...item, app: id, isThere })));
    const place = apps.length > 1 ? `${folder}: ` : "";
    reading.notes.push(...one.notes.map((note) => `${place}${note}`));
    for (const { story } of own) {
      if (Object.hasOwn(one.before, story))
        define(reading.before, story, one.before[story]);
      if (Object.hasOwn(one.after, story))
        define(reading.after, story, one.after[story]);
    }
    reading.withoutApproval.push(
      ...listWithoutApproval(
        commit,
        folder,
        own.filter(({ story }) => Object.hasOwn(one.after, story)),
      ),
    );
  }
  const checked = new Set(
    items.filter(({ state }) => state !== "removed").map(({ story }) => story),
  );
  // A person can check some of the apps. The stories of the others are not new.
  const isKnown = (story: string) => {
    const owner = ownerOf(
      story,
      oldFiles.has(story) ? [...oldApps] : [...oldApps, ...newApps],
    );
    return (
      checked.has(story) ||
      (owner !== null && oldApps.has(owner) && !folders.includes(owner))
    );
  };
  const reason = newApps
    .map((folder) => findUnchecked(commit, folder, isKnown))
    .find((found) => found !== null);
  for (const { isThere, ...item } of items)
    reading.items.push(
      isThere && reason != null && item.state === "removed"
        ? { ...item, state: "unknown", reasons: [reason] }
        : item,
    );
  const others = listAppsOf(commit).filter(
    (folder) =>
      newApps.includes(folder) ||
      (!folders.includes(folder) && ownerOf(`${folder}/x`, folders) === null),
  );
  reading.notes.push(
    ...others.map(
      (folder) =>
        `${folder} has a design-kit.json, and the check does not cover this app. Only the apps of the default branch count, so it starts after the merge.`,
    ),
  );
  return reading;
}

/** True only when each app says so. */
export function readAppsSettings(
  root: string,
  folders: readonly string[],
): GateSettings {
  return {
    authorCanApprove:
      folders.length > 0 &&
      folders.every(
        (folder) => readGateSettings(join(root, folder)).authorCanApprove,
      ),
  };
}

/** The deepest folder with the path in it, or null. */
function ownerOf(path: string, folders: readonly string[]): string | null {
  const around = folders.filter(
    (folder) => folder === "." || path.startsWith(`${folder}/`),
  );
  const lengthOf = (folder: string) => (folder === "." ? 0 : folder.length);
  return around.sort((a, b) => lengthOf(b) - lengthOf(a))[0] ?? null;
}

/** A story can have the name of a method, such as "__proto__". */
const define = <T>(record: Record<string, T>, key: string, value: T) =>
  Object.defineProperty(record, key, {
    ...{ value, enumerable: true, configurable: true, writable: true },
  });

function checkIds(apps: readonly GateApp[]): void {
  const seen = new Map<string, string>();
  for (const { folder, id } of apps) {
    if (!isAppId(id))
      throw new Error(
        `The folder of the app ${JSON.stringify(folder)} has a character that the check cannot use. Letters, digits, ".", "_" and "-" work.`,
      );
    const other = seen.get(id);
    if (other !== undefined)
      throw new Error(
        `The apps in ${other} and ${folder} have the same id ${id}. Rename one of the folders.`,
      );
    seen.set(id, folder);
  }
}

type AppReading = Pick<AppsReading, "notes" | "before" | "after"> & {
  items: DecideItem[];
  /** Only for a head without a valid design-kit.json. */
  errors?: readonly string[];
};

async function readApp(
  commit: CommitFiles,
  {
    folder,
    base,
    head,
    installed,
  }: Omit<AppsOptions, "folders" | "defaultBranch"> & { folder: string },
): Promise<AppReading> {
  const app = folder === "." ? "" : folder;
  const isGone = commit.list(join(commit.root, app)).length === 0;
  if (!isGone)
    try {
      const reading = await readDecideItems({ base, head, app, installed });
      return { ...reading, items: keepHidden(commit, app, reading.items) };
    } catch (error) {
      if (!(error instanceof DesignKitConfigError)) throw error;
      return {
        // It is no component, but it has to hold the gate back. Nobody can
        // approve an unknown item.
        items: [
          {
            story: posix.join(app, CONFIG_FILE_NAME),
            state: "unknown",
            reasons: [
              `The pull request has no valid ${CONFIG_FILE_NAME} for this app, and it still has other files of the app. Nobody can tell what changed`,
              ...error.errors,
              "Repair the file. When the default branch has it, merge the default branch into the pull request. To remove the app, delete its whole folder",
            ],
          },
        ],
        ...{ notes: [], before: {}, after: {}, errors: error.errors },
      };
    }
  const before = (await readBaseHashes({ root: base, app, installed })) ?? {};
  const removed = Object.keys(before)
    .sort()
    .map((story): DecideItem => ({ story, state: "removed" }));
  return {
    items: keepHidden(commit, app, removed),
    notes: [],
    before,
    after: {},
  };
}

/**
 * A story is not removed when a link or a submodule took the place of a folder
 * above it, or when its file is there and only code names the stories. The app
 * can still have it, and nobody can see what it is now.
 */
function keepHidden(
  commit: CommitFiles,
  folder: string,
  items: readonly DecideItem[],
): DecideItem[] {
  const config = findUnreadConfig(commit, join(commit.root, folder));
  return items.map((item) => {
    if (item.state !== "removed") return item;
    const { story } = item;
    const path = join(commit.root, story);
    const reason =
      commit.hiddenBy(path) ??
      (config !== null && commit.isFile(path)
        ? `The file is still there, and ${config} names its stories only in code, so nobody can tell if Storybook shows it. Write the paths in the config as text, or delete the file`
        : null);
    return reason === null
      ? item
      : { story, state: "unknown", reasons: [reason] };
  });
}

/**
 * The check does not cover an app that only the pull request has. So a story
 * could move there with a change and under another name, and nobody would review
 * it. So every removal waits while the new app shows a story that no old app
 * has, or while nobody can tell. This returns the reason, or null.
 */
function findUnchecked(
  commit: CommitFiles,
  folder: string,
  isKnown: (story: string) => boolean,
): string | null {
  const appDir = join(commit.root, folder);
  const isNamed = readStoriesConfig(commit, appDir, () => undefined);
  // Without such a config, every file that looks like a story could be one.
  const isUsual = namesAllStories(commit, appDir)
    ? () => false
    : (path: string) =>
        isInside(appDir, path) && /\.mdx$|\.stories\.[^./]+$/.test(path);
  const hasStory = commit
    .list(commit.root)
    .some(
      (path) =>
        commit.isSource(path) &&
        (isUsual(path) || isNamed(path)) &&
        !isKnown(commit.nameOf(path)),
    );
  const config = hasStory ? null : findUnreadConfig(commit, appDir);
  if (!hasStory && config === null) return null;
  const cause = hasStory
    ? `the new app ${folder} has stories`
    : `only code names the stories of the new app ${folder}, in ${config}`;
  return `The file is gone here, and ${cause}. The check does not cover a new app before the merge, so nobody would see it if this component moved there with a change. Add the new app in a pull request of its own first, and then move or delete the component`;
}

/** An approval file is data of the pull request here, so it only informs. */
function listWithoutApproval(
  commit: CommitFiles,
  folder: string,
  items: readonly DecideItem[],
): string[] {
  const place = folder === "." ? "" : `${folder}/`;
  const covered = new Set(
    commit
      .list(join(commit.root, folder, APPROVALS_FOLDER))
      .filter((path) => path.endsWith(".json"))
      .flatMap((path) => listStoriesOf(commit.readText(path) ?? "")),
  );
  return items
    .map(({ story }) => story)
    .filter(
      (story) =>
        /\.stories\.[^./]+$/.test(story) &&
        isReadableStory(story) &&
        !covered.has(story.slice(place.length)),
    );
}

/** An old approval names no story, and its list of files has it. */
function listStoriesOf(text: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isRecord(value) || value.reviewed === false) return [];
  if (typeof value.storyFile === "string") return [value.storyFile];
  return isRecord(value.files) ? Object.keys(value.files) : [];
}
