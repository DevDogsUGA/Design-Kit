/** Makes the content of `review.json` from a built Storybook and the app. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { detectColorSchemes } from "../cli/doctor";
import type { DesignKitConfig } from "../core/config";
import { sha256 } from "../core/files";
import { readAppName } from "../core/paths";
import { KIT_VERSION } from "../core/version";
import { type CommitFiles, readCommitFiles } from "../review/commit-files";
import { DESIGN_FILE_NAME, type DesignFile } from "../review/contract";
import { parseDesignFile } from "../review/design-file";
import { listItems, type ReviewItem, sortItems } from "../review/items";
import { mergeDevices } from "../review/project";
import { createPublicFiles } from "../review/public-files";
import { findRepository, missingText } from "../review/repository";
import { createSourceReader } from "../review/sources";
import { isRecord } from "../review/values";
import { BUNDLE_META, REVIEW_ADDON } from "../storybook/review-settings";
import {
  BUNDLE_LIMITS,
  BUNDLE_VERSION,
  type BundleItem,
  type BundleProp,
  cleanName,
  cleanText,
  designRefusalOf,
  isRepositoryPath,
  refusalOf,
  type ReviewBundle,
  type StoryTest,
} from "./bundle-file";
import { measureFolder } from "./output-folder";

export interface BundleSource {
  appDir: string;
  config: DesignKitConfig;
  head: string | null;
  base: string | null;
  /** From `readTestReport`. Null without a report. */
  storyTests: readonly StoryTest[] | null;
  /** What went wrong before, as sentences. */
  problems: readonly string[];
  /** The folder of the built Storybook. */
  storybook: string;
}

/**
 * The bundle can still be too large for the parser, so the caller asks the
 * parser about the whole text. What is wrong with one item leaves out only that
 * item, and `problems` says so.
 */
export async function describeBundle({
  appDir,
  config,
  head,
  base,
  storyTests,
  problems: before,
  storybook,
}: BundleSource): Promise<ReviewBundle> {
  const problems = [...before];
  const size = measureFolder(storybook);
  if (!size) throw new Error("Storybook wrote something that is not a file.");
  if (!hasScript(storybook))
    problems.push(
      `The review page cannot use Inspect or measure a story, because the Storybook of this app does not load the addon of Design-Kit. Add "${REVIEW_ADDON}" to addons in .storybook/main.ts.`,
    );
  const place = findRepository(appDir)?.place ?? "";
  const items = await describeItems({
    appDir,
    config,
    storybook,
    problems,
    keyOf: (path) => posix.join(place, path),
  });
  const storyIds = new Set(
    items.flatMap(({ stories }) => stories.map(({ id }) => id)),
  );
  const tests = storyTests?.filter(({ story }) => storyIds.has(story)) ?? null;
  if (tests?.length === 0 && storyIds.size > 0)
    problems.push("The report of the story tests has no story of this bundle.");
  return {
    designKitBundle: BUNDLE_VERSION,
    kitVersion: KIT_VERSION,
    head,
    base,
    app: { name: cleanName(readAppName(appDir)) || "App", path: place },
    colorSchemes: [
      ...(config.colorSchemes ??
        detectColorSchemes(appDir, config.paths.theme)),
    ],
    devices: mergeDevices(config.review?.breakpoints),
    design: readDesignFile(appDir, problems),
    items,
    storyTests: tests,
    problems: limitProblems(problems),
    storybook: size,
    // `formatBundle` fills them in, when every other file is there.
    digests: { file: "", storybook: "", images: null },
  };
}

const hasScript = (storybook: string): boolean =>
  readFileSync(join(storybook, "iframe.html"), "utf8").includes(
    `name="${BUNDLE_META}"`,
  );

async function describeItems({
  appDir,
  config,
  storybook,
  problems,
  keyOf,
}: Pick<BundleSource, "appDir" | "config" | "storybook"> & {
  problems: string[];
  keyOf: (path: string) => string;
}): Promise<BundleItem[]> {
  const index: unknown = JSON.parse(
    readFileSync(join(storybook, "index.json"), "utf8"),
  );
  const found = listFiles(index, config);
  // Two story files can have one component id, but each file is an item here.
  const sources = await createSourceReader({ appDir, config }).read(
    found.map(({ file, kind }) => ({ id: file, file, kind })),
  );
  const missing = new Set(
    Object.values(sources).flatMap((entry) =>
      (entry.missing ?? []).map(missingText),
    ),
  );
  for (const text of missing)
    problems.push(
      `${text}, or the list of files of the items that use it is not complete.`,
    );
  const unread = new Set(
    Object.values(sources).flatMap((entry) =>
      (entry.problems ?? []).map(({ text }) => text),
    ),
  );
  for (const text of unread)
    problems.push(`${text}. Nobody can approve the items that use it.`);
  const props = readProps(storybook, problems);
  const publicFilesOf = await createPublicHashes(appDir);
  const items = found.flatMap((item): BundleItem[] => {
    const source = sources[item.file];
    const files = [
      ...Object.entries(source?.files ?? {}).map(
        ([path, hash]) => [keyOf(path), hash] as const,
      ),
    ];
    const shown = publicFilesOf(Object.keys(source?.files ?? {}));
    // They only choose the images, so no item is left out because of them.
    if (files.length + shown.length <= BUNDLE_LIMITS.files)
      files.push(...shown);
    const common = {
      story: keyOf(item.file),
      id: item.id,
      name: cleanName(item.name) || item.id,
      group: item.group,
      status: item.status,
      stories: item.stories,
      // The item behind any other path is not in the bundle either.
      uses: (source?.uses ?? []).map(keyOf).filter(isRepositoryPath),
      files: Object.fromEntries(files),
    };
    if (item.kind === "docs") return take({ ...common, kind: "docs" });
    const component = { ...common, kind: item.kind };
    const own = props.get(item.id) ?? null;
    const reason = own && refusalOf({ ...component, props: own });
    const isFromProps =
      reason !== null && refusalOf({ ...component, props: null }) === null;
    if (isFromProps)
      problems.push(`The props of ${common.story} are left out. ${reason}`);
    return take({ ...component, props: isFromProps ? null : own });
  });
  const keys = new Set(items.map(({ story }) => story));
  return items.map((item) => ({
    ...item,
    uses: item.uses.filter((key) => keys.has(key)),
  }));

  function take(item: BundleItem): BundleItem[] {
    const reason = refusalOf(item);
    if (reason === null) return [item];
    problems.push(`${item.story} is not in the bundle. ${reason}`);
    return [];
  }
}

/**
 * The public files that the files of an item name by their address, with a hash
 * for each. The studio does not count them, so its reader does not have them.
 * Without Git there are none.
 */
async function createPublicHashes(
  appDir: string,
): Promise<(files: readonly string[]) => [path: string, hash: string][]> {
  const repository = findRepository(appDir);
  if (!repository) return () => [];
  const { root, app } = repository;
  let commit: CommitFiles;
  try {
    commit = await readCommitFiles({ root, installed: root });
  } catch {
    return () => [];
  }
  const { namedBy } = createPublicFiles(commit, app);
  const hashes = new Map<string, string>();
  const hashOf = (file: string) => {
    const hash =
      hashes.get(file) ?? sha256(commit.idOf(file) ?? readFileSync(file));
    hashes.set(file, hash);
    return hash;
  };
  return (files) =>
    [...new Set(files.flatMap((file) => namedBy(join(app, file))))].flatMap(
      (file) => {
        const path = commit.nameOf(file);
        return isRepositoryPath(path) ? [[path, hashOf(file)]] : [];
      },
    );
}

/** The items of Storybook's index, with one item for each file. */
function listFiles(index: unknown, { paths }: DesignKitConfig): ReviewItem[] {
  const entries = isRecord(index) ? index.entries : null;
  if (!isRecord(entries))
    throw new Error("Storybook's index.json has no entries.");
  const byFile = new Map<string, Record<string, unknown>>();
  for (const [id, entry] of Object.entries(entries)) {
    if (!isRecord(entry) || typeof entry.importPath !== "string") continue;
    const own = byFile.get(entry.importPath) ?? {};
    own[id] = entry;
    byFile.set(entry.importPath, own);
  }
  return sortItems(
    [...byFile.values()].flatMap((own) => {
      const [first, ...rest] = listItems({ entries: own }, paths);
      if (!first) return [];
      const stories = [first, ...rest].flatMap((item) =>
        item.stories.map((story) => ({
          ...story,
          name: cleanName(story.name) || story.id,
        })),
      );
      const [start = first.stories[0], ...others] = stories;
      return [{ ...first, stories: [start, ...others] }];
    }),
  );
}

/**
 * The prop types that Storybook writes into its build, by component id. They
 * come from an internal service, which a Storybook release may change. Without
 * them a review page can edit only the props that a story sets.
 */
function readProps(
  storybook: string,
  problems: string[],
): Map<string, Record<string, BundleProp>> {
  const props = new Map<string, Record<string, BundleProp>>();
  const folder = join(storybook, "services/core/docgen");
  const names = existsSync(folder)
    ? readdirSync(folder).filter((name) => name.endsWith(".json"))
    : [];
  for (const name of names) {
    try {
      const value: unknown = JSON.parse(
        readFileSync(join(folder, name), "utf8"),
      );
      const components = isRecord(value) ? value.components : null;
      if (!isRecord(components)) throw new Error("It has no components.");
      for (const component of Object.values(components)) {
        if (!isRecord(component) || typeof component.id !== "string") continue;
        if (isRecord(component.argTypes))
          props.set(component.id, reduceProps(component.argTypes));
      }
    } catch (error) {
      problems.push(
        `The prop types in ${name} cannot be read. ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return props;
}

const reduceProps = (
  argTypes: Record<string, unknown>,
): Record<string, BundleProp> =>
  Object.fromEntries(
    Object.entries(argTypes)
      .filter(([, argType]) => isRecord(argType))
      .map(([name, argType]) => [name, reduceProp(argType)]),
  );

function reduceProp(argType: unknown): BundleProp {
  if (!isRecord(argType)) return {};
  const prop: BundleProp = {};
  if (typeof argType.description === "string" && argType.description !== "")
    prop.description = cleanText(argType.description, BUNDLE_LIMITS.text);
  const type = isRecord(argType.type) ? argType.type : {};
  if (typeof type.name === "string") prop.type = reduceType(type.name, type);
  const table = isRecord(argType.table) ? argType.table : {};
  const shown = isRecord(table.defaultValue) ? table.defaultValue : {};
  // A part of a default value would be another value.
  if (isWhole(shown.summary))
    prop.table = { defaultValue: { summary: shown.summary } };
  return prop;
}

function reduceType(
  name: string,
  { value }: Record<string, unknown>,
): NonNullable<BundleProp["type"]> {
  // The value of any other type is another type, and no field needs it.
  if (Array.isArray(value)) {
    const options = value.filter(
      (option) =>
        isWhole(option) ||
        typeof option === "boolean" ||
        typeof option === "number",
    );
    return options.length === value.length
      ? { name, value: options }
      : { name };
  }
  return isWhole(value) ? { name, value } : { name };
}

/** True for a text that the parser takes as it is. */
const isWhole = (value: unknown): value is string =>
  typeof value === "string" && cleanText(value, BUNDLE_LIMITS.text) === value;

function readDesignFile(appDir: string, problems: string[]): DesignFile | null {
  const file = join(appDir, DESIGN_FILE_NAME);
  if (!existsSync(file)) return null;
  const result = parseDesignFile(readFileSync(file, "utf8"));
  const reason = result.ok
    ? designRefusalOf(result.file)
    : result.errors.join(" ");
  if (result.ok && reason === null) return result.file;
  problems.push(`${DESIGN_FILE_NAME} is left out. ${reason}`);
  return null;
}

function limitProblems(problems: readonly string[]): string[] {
  const texts = problems.map((text) => cleanText(text, BUNDLE_LIMITS.text));
  if (texts.length <= BUNDLE_LIMITS.problems) return texts;
  const shown = texts.slice(0, BUNDLE_LIMITS.problems - 1);
  return [...shown, `There are ${texts.length - shown.length} more problems.`];
}
