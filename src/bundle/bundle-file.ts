/**
 * `review.json` of a bundle: its types and its parser. This file is safe to load
 * in a browser.
 *
 * `design-kit bundle` writes a bundle in a job that runs the code of a pull
 * request, so anyone can write anything into it. The parser takes nothing that
 * it does not know. What it returns is only for display: the hashes are what the
 * bundle says about itself, and no check may use them. Show every text as text,
 * never as HTML.
 */
import type { DesignFile } from "../review/contract";
import { validateDesignFile } from "../review/design-check";
import { ITEM_GROUPS, type ItemGroup, type ReviewStory } from "../review/items";
import type { Device, DeviceSize } from "../review/project";
import type { PropValue } from "../review/props";
import { isColorScheme, isRecord, readDevices } from "../review/values";
import { STATUS_TAGS, type StatusTag } from "../core/status-tags";
import type { ColorScheme } from "../theme/types";

/** The folder of a bundle has this file and the built Storybook. */
export const BUNDLE_FILE_NAME = "review.json";
export const STORYBOOK_FOLDER = "storybook";

export const BUNDLE_VERSION = 1;

export interface ReviewBundle {
  designKitBundle: typeof BUNDLE_VERSION;
  /** The version of the Design-Kit that wrote the bundle. */
  kitVersion: string;
  /** Full commit ids, or null when nobody passed them. */
  head: string | null;
  base: string | null;
  app: {
    name: string;
    /** The folder from the root of the repository. Empty for the root. */
    path: string;
  };
  colorSchemes: ColorScheme[];
  /** Sizes of the preview frames. */
  devices: Record<Device, DeviceSize>;
  /** design-review.json. Null when the app has none, or one with errors. */
  design: DesignFile | null;
  items: BundleItem[];
  /** Null when the command got no report of the story tests. */
  storyTests: StoryTest[] | null;
  /** What the command could not read, as sentences. */
  problems: string[];
  /** The size of the folder `storybook`. */
  storybook: { files: number; bytes: number };
  /**
   * SHA-256 of what the command wrote. Its next run compares them, so that it
   * replaces no file that someone changed. An open review page compares them to
   * notice another build. They prove nothing to anyone else.
   */
  digests: {
    /** Of this file, with an empty text in the place of this digest. */
    file: string;
    /** Of the folder `storybook`. */
    storybook: string;
    /** Of `images.json` and the folder `images`. Null without them. */
    images: string | null;
  };
}

/** One story file or MDX page. Every path starts at the root of the repository. */
export type BundleItem = {
  /** The path of the story file or MDX page. The key of the item. */
  story: string;
  /** Storybook's component id, such as "ui-button", for display. */
  id: string;
  name: string;
  group: ItemGroup;
  status: StatusTag | null;
  stories: [ReviewStory, ...ReviewStory[]];
  /** The keys of the other items that this one imports directly. */
  uses: string[];
  /** Path to SHA-256, as in an approval file. */
  files: Record<string, string>;
} & (
  | {
      kind: "component";
      /** Pass it to `listFields` as `docgen`. Null when Storybook has none. */
      props: Record<string, BundleProp> | null;
    }
  | { kind: "docs" }
);

/** The parts of Storybook's argTypes that `listFields` reads. */
export interface BundleProp {
  description?: string;
  type?: { name: string; value?: string | PropValue[] };
  table?: { defaultValue: { summary: string } };
}

export interface StoryTest {
  /** Storybook's id, such as "ui-button--outline". */
  story: string;
  result: "passed" | "failed" | "skipped";
  errors: string[];
}

/** An app with more than this has no bundle. */
export const BUNDLE_LIMITS = {
  /** Characters of the whole file. */
  characters: 20_000_000,
  items: 2000,
  stories: 1000,
  files: 5000,
  props: 300,
  options: 300,
  errors: 5,
  problems: 200,
  designEntries: 1000,
  name: 300,
  path: 1000,
  text: 5000,
} as const;

export type BundleReading =
  | { kind: "read"; bundle: ReviewBundle }
  /** A later Design-Kit wrote it. */
  | { kind: "newer"; version: number; error: string }
  | { kind: "invalid"; error: string };

/**
 * More bytes than this are always more than `characters` in UTF-8, so nobody has
 * to read the file to refuse it.
 */
export const longestInBytes = (characters: number): number => characters * 3;

export function readBundle(text: string): BundleReading {
  if (text.length > BUNDLE_LIMITS.characters)
    return invalid(
      `It has more than ${BUNDLE_LIMITS.characters.toLocaleString("en")} characters.`,
    );
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return invalid("It is not valid JSON.");
  }
  if (!isRecord(value) || !Object.hasOwn(value, "designKitBundle"))
    return invalid("Design-Kit did not write it.");
  const version = value.designKitBundle;
  if (
    typeof version === "number" &&
    Number.isSafeInteger(version) &&
    version > BUNDLE_VERSION
  )
    return {
      kind: "newer",
      version,
      error: `A newer Design-Kit wrote this ${BUNDLE_FILE_NAME}. It has version ${version}, and this Design-Kit reads version ${BUNDLE_VERSION}. Update Design-Kit here.`,
    };
  if (version !== BUNDLE_VERSION)
    return invalid("designKitBundle is not a known version.");
  try {
    return { kind: "read", bundle: readVersion1(value) };
  } catch (error) {
    return invalid(textOf(error));
  }
}

/** Why the parser would refuse this item, or null. The command asks first. */
export function refusalOf(item: BundleItem): string | null {
  try {
    readItem(item, "It");
    return null;
  } catch (error) {
    return textOf(error);
  }
}

/** The same for the content of design-review.json. */
export function designRefusalOf(design: DesignFile): string | null {
  try {
    readDesign(design, "It");
    return null;
  } catch (error) {
    return textOf(error);
  }
}

/** Makes a text that the parser accepts from any text. */
export function cleanText(text: string, longest: number): string {
  const clean = text
    .replaceAll(/\r\n?/g, "\n")
    .replaceAll(new RegExp(HIDDEN_IN_TEXT, "gu"), " ")
    .trim();
  // The cut can leave the first half of a character at the end.
  return clean.length > longest
    ? `${clean.slice(0, longest - 1).replace(/\p{Cs}$/u, "")}…`
    : clean;
}

/** The same for a text on one line. */
export const cleanName = (text: string): string =>
  cleanText(text.replaceAll(/\s+/g, " "), BUNDLE_LIMITS.name);

/** A full commit id of Git, with SHA-1 or SHA-256. */
export const COMMIT_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * True for a path that starts at the root of a repository and stays in it. A
 * colon at the second place could name a drive.
 */
export const isRepositoryPath = (value: string): boolean =>
  value.length <= BUNDLE_LIMITS.path &&
  !HIDDEN.test(value) &&
  !value.includes("\\") &&
  !/^[a-z]:/i.test(value) &&
  value
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== "..");

/**
 * Control characters, half characters, and the ones that turn the direction of
 * the text around them, which can make a path look like another one.
 */
const HIDDEN = /[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
/** A text of several lines can have line ends and tabs. */
const HIDDEN_IN_TEXT = /(?![\n\t])[\p{Cc}\p{Cs}\u2028-\u202e\u2066-\u2069]/u
  .source;
const HIDDEN_TEXT = new RegExp(HIDDEN_IN_TEXT, "u");

const HASH = /^[0-9a-f]{64}$/;
const KIT_VERSION = /^\d+\.\d+\.\d+[-+.0-9A-Za-z]{0,100}$/;
const LONGEST_ERROR = 1000;

class Refusal extends Error {}

/** `images-file.ts` reads its file with the same functions. */
export const refuse = (where: string, text: string): never => {
  throw new Refusal(`${where} ${text}`);
};

const invalid = (error: string): BundleReading => ({
  kind: "invalid",
  error: `This ${BUNDLE_FILE_NAME} cannot be used. ${error}`,
});

/** A value that nests too deep makes an error of the engine. */
export const textOf = (error: unknown): string =>
  error instanceof Refusal
    ? cleanText(error.message, LONGEST_ERROR)
    : "It has a value that Design-Kit cannot read.";

function readVersion1(value: Record<string, unknown>): ReviewBundle {
  const fields = readFields(value, "The file", [
    ...["designKitBundle", "kitVersion", "head", "base", "app"],
    ...["colorSchemes", "devices", "design", "items", "storyTests"],
    ...["problems", "storybook", "digests"],
  ]);
  const { items, storyIds } = readItems(fields.items);
  return {
    designKitBundle: BUNDLE_VERSION,
    kitVersion: readMatch(fields.kitVersion, "kitVersion", KIT_VERSION),
    head: readCommit(fields.head, "head"),
    base: readCommit(fields.base, "base"),
    app: readApp(fields.app),
    colorSchemes: readColorSchemes(fields.colorSchemes),
    devices: readSizes(fields.devices),
    design: fields.design === null ? null : readDesign(fields.design, "design"),
    items,
    storyTests:
      fields.storyTests === null
        ? null
        : readStoryTests(fields.storyTests, storyIds),
    problems: readList(
      fields.problems,
      "problems",
      BUNDLE_LIMITS.problems,
      readText,
    ),
    storybook: readFolderSize(fields.storybook),
    digests: readDigests(fields.digests),
  };
}

// ---- Items

function readItems(value: unknown) {
  const items = readList(value, "items", BUNDLE_LIMITS.items, readItem);
  const keys = new Set(items.map(({ story }) => story));
  if (keys.size !== items.length)
    refuse("items", "has the same story file twice.");
  const ids = items.flatMap(({ stories }) => stories.map(({ id }) => id));
  const storyIds = new Set(ids);
  if (storyIds.size !== ids.length) refuse("items", "has a story twice.");
  items.forEach(({ uses }, index) => {
    if (uses.some((key) => !keys.has(key)))
      refuse(
        `items[${index}].uses`,
        "names an item that is not in the bundle.",
      );
  });
  return { items, storyIds };
}

const ITEM_KEYS = [
  ...["story", "id", "name", "group", "kind", "status", "stories"],
  ...["uses", "files"],
];

function readItem(value: unknown, where: string): BundleItem {
  const kind = isRecord(value) ? value.kind : undefined;
  const isDocs = kind === "docs";
  if (!isDocs && kind !== "component")
    return refuse(`${where}.kind`, 'must be "component" or "docs".');
  const fields = readFields(
    value,
    where,
    isDocs ? ITEM_KEYS : [...ITEM_KEYS, "props"],
  );
  const item = {
    story: readPath(fields.story, `${where}.story`),
    id: readId(fields.id, `${where}.id`),
    name: readName(fields.name, `${where}.name`),
    group: readOneOf(fields.group, `${where}.group`, ITEM_GROUPS),
    status:
      fields.status === null
        ? null
        : readOneOf(fields.status, `${where}.status`, STATUS_TAGS),
    stories: readStories(fields.stories, `${where}.stories`),
    uses: readList(fields.uses, `${where}.uses`, BUNDLE_LIMITS.items, readPath),
    files: readEntries(
      fields.files,
      `${where}.files`,
      BUNDLE_LIMITS.files,
      (path, hash, at) => {
        if (!isRepositoryPath(path)) refuse(at, "is not a path.");
        return readMatch(hash, at, HASH);
      },
    ),
  };
  return isDocs
    ? { ...item, kind: "docs" }
    : { ...item, kind, props: readProps(fields.props, `${where}.props`) };
}

function readStories(value: unknown, where: string): BundleItem["stories"] {
  const [first, ...rest] = readList(
    value,
    where,
    BUNDLE_LIMITS.stories,
    (entry, at): ReviewStory => {
      const fields = readFields(entry, at, ["id", "slug", "name"]);
      const id = readId(fields.id, `${at}.id`);
      const slug = readId(fields.slug, `${at}.slug`);
      if (!id.endsWith(`--${slug}`))
        refuse(`${at}.slug`, "is not the end of the id.");
      return { id, slug, name: readName(fields.name, `${at}.name`) };
    },
  );
  return first ? [first, ...rest] : refuse(where, "is empty.");
}

function readProps(
  value: unknown,
  where: string,
): Record<string, BundleProp> | null {
  if (value === null) return null;
  return readEntries(value, where, BUNDLE_LIMITS.props, (name, prop, at) => {
    readName(name, at);
    return readProp(prop, at);
  });
}

function readProp(value: unknown, where: string): BundleProp {
  const fields = readFields(value, where, [], ["description", "type", "table"]);
  const prop: BundleProp = {};
  if (fields.description !== undefined)
    prop.description = readText(fields.description, `${where}.description`);
  if (fields.type !== undefined)
    prop.type = readPropType(fields.type, `${where}.type`);
  if (fields.table !== undefined) {
    const at = `${where}.table`;
    const table = readFields(fields.table, at, ["defaultValue"]);
    const shown = readFields(table.defaultValue, `${at}.defaultValue`, [
      "summary",
    ]);
    const summary = readText(shown.summary, `${at}.defaultValue.summary`);
    prop.table = { defaultValue: { summary } };
  }
  return prop;
}

function readPropType(
  value: unknown,
  where: string,
): NonNullable<BundleProp["type"]> {
  const fields = readFields(value, where, ["name"], ["value"]);
  const name = readName(fields.name, `${where}.name`);
  if (fields.value === undefined) return { name };
  return {
    name,
    value: Array.isArray(fields.value)
      ? readList(
          fields.value,
          `${where}.value`,
          BUNDLE_LIMITS.options,
          readPropValue,
        )
      : readText(fields.value, `${where}.value`),
  };
}

function readPropValue(value: unknown, where: string): PropValue {
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return readText(value, where);
}

// ---- The other fields

function readApp(value: unknown): ReviewBundle["app"] {
  const fields = readFields(value, "app", ["name", "path"]);
  return {
    name: readName(fields.name, "app.name"),
    path: fields.path === "" ? "" : readPath(fields.path, "app.path"),
  };
}

function readColorSchemes(value: unknown): ColorScheme[] {
  const schemes = readList(value, "colorSchemes", 2, (entry, at) =>
    isColorScheme(entry) ? entry : refuse(at, 'must be "light" or "dark".'),
  );
  return schemes.length > 0 && new Set(schemes).size === schemes.length
    ? schemes
    : refuse("colorSchemes", "must name each color scheme once.");
}

const LARGEST_SIDE = 10_000;

function readSizes(value: unknown): ReviewBundle["devices"] {
  const fields = readFields(value, "devices", ["desktop", "tablet", "phone"]);
  for (const [name, size] of Object.entries(fields))
    readFields(size, `devices.${name}`, ["width", "height"]);
  const devices = readDevices(fields);
  if (!devices) return refuse("devices", "has a size that is no whole number.");
  const isLarge = Object.values(devices).some(
    ({ width, height }) => width > LARGEST_SIDE || height > LARGEST_SIDE,
  );
  return isLarge ? refuse("devices", "has a size that is too large.") : devices;
}

/** The rules of the file itself have no limits, so this adds them. */
function readDesign(value: unknown, where: string): DesignFile {
  const result = validateDesignFile(value);
  if (!result.ok) return refuse(where, result.errors.join(" "));
  checkSizes(result.file, where);
  return result.file;
}

function checkSizes(value: unknown, where: string): void {
  if (typeof value === "string") readText(value, where);
  if (typeof value !== "object" || value === null) return;
  const entries = Object.entries(value);
  if (entries.length > BUNDLE_LIMITS.designEntries)
    refuse(where, "has too many entries.");
  for (const [key, entry] of entries) {
    readName(key, `A key of ${where}`);
    checkSizes(entry, `${where}.${key}`);
  }
}

function readStoryTests(
  value: unknown,
  storyIds: ReadonlySet<string>,
): StoryTest[] {
  const tests = readList(
    value,
    "storyTests",
    BUNDLE_LIMITS.items * BUNDLE_LIMITS.stories,
    (entry, at): StoryTest => {
      const fields = readFields(entry, at, ["story", "result", "errors"]);
      const story = readId(fields.story, `${at}.story`);
      if (!storyIds.has(story))
        refuse(`${at}.story`, "names a story that is not in the bundle.");
      return {
        story,
        result: readOneOf(fields.result, `${at}.result`, STORY_TEST_RESULTS),
        errors: readList(
          fields.errors,
          `${at}.errors`,
          BUNDLE_LIMITS.errors,
          readText,
        ),
      };
    },
  );
  return new Set(tests.map(({ story }) => story)).size === tests.length
    ? tests
    : refuse("storyTests", "has a story twice.");
}

const STORY_TEST_RESULTS = ["passed", "failed", "skipped"] as const;

export function readFolderSize(
  value: unknown,
  where = "storybook",
): ReviewBundle["storybook"] {
  const fields = readFields(value, where, ["files", "bytes"]);
  return {
    files: readCount(fields.files, `${where}.files`),
    bytes: readCount(fields.bytes, `${where}.bytes`),
  };
}

function readDigests(value: unknown): ReviewBundle["digests"] {
  const fields = readFields(value, "digests", ["file", "storybook", "images"]);
  return {
    file: readMatch(fields.file, "digests.file", HASH),
    storybook: readMatch(fields.storybook, "digests.storybook", HASH),
    images:
      fields.images === null
        ? null
        : readMatch(fields.images, "digests.images", HASH),
  };
}

// ---- Values

/** Refuses a key that is missing, and one that nobody asked for. */
export function readFields(
  value: unknown,
  where: string,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (!isRecord(value)) return refuse(where, "must be an object.");
  for (const key of required)
    if (!Object.hasOwn(value, key)) refuse(where, `has no "${key}".`);
  for (const key of Object.keys(value))
    if (!required.includes(key) && !optional.includes(key))
      refuse(where, `has the unknown key ${shorten(key)}.`);
  return value;
}

function readEntries<T>(
  value: unknown,
  where: string,
  most: number,
  read: (key: string, value: unknown, where: string) => T,
): Record<string, T> {
  if (!isRecord(value)) return refuse(where, "must be an object.");
  const entries = Object.entries(value);
  if (entries.length > most) refuse(where, `has more than ${most} entries.`);
  return Object.fromEntries(
    entries.map(([key, entry]) => [
      key,
      read(key, entry, `${where}[${shorten(key)}]`),
    ]),
  );
}

export function readList<T>(
  value: unknown,
  where: string,
  most: number,
  read: (value: unknown, where: string) => T,
): T[] {
  if (!Array.isArray(value)) return refuse(where, "must be a list.");
  if (value.length > most) refuse(where, `has more than ${most} entries.`);
  return value.map((entry: unknown, index) =>
    read(entry, `${where}[${index}]`),
  );
}

export function readOneOf<T extends string>(
  value: unknown,
  where: string,
  known: readonly T[],
): T {
  return (
    known.find((entry) => entry === value) ??
    refuse(where, `must be one of ${known.join(", ")}.`)
  );
}

export function readMatch(
  value: unknown,
  where: string,
  pattern: RegExp,
): string {
  return typeof value === "string" && pattern.test(value)
    ? value
    : refuse(where, "has a wrong value.");
}

export const readCommit = (value: unknown, where: string): string | null =>
  value === null ? null : readMatch(value, where, COMMIT_ID);

export const readPath = (value: unknown, where: string): string =>
  typeof value === "string" && isRepositoryPath(value)
    ? value
    : refuse(where, "is not a path from the root of the repository.");

/** An id of Storybook. The page puts it into an address. */
export function readId(value: unknown, where: string): string {
  const id = readName(value, where);
  return /\s/.test(id) ? refuse(where, "has a space.") : id;
}

function readName(value: unknown, where: string): string {
  return typeof value === "string" &&
    value.trim() !== "" &&
    value.length <= BUNDLE_LIMITS.name &&
    !HIDDEN.test(value)
    ? value
    : refuse(where, "must be a short text on one line.");
}

export function readText(value: unknown, where: string): string {
  return typeof value === "string" &&
    value.length <= BUNDLE_LIMITS.text &&
    !HIDDEN_TEXT.test(value)
    ? value
    : refuse(
        where,
        `must be a text of at most ${BUNDLE_LIMITS.text} characters.`,
      );
}

export const readCount = (value: unknown, where: string): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : refuse(where, "must be a whole number.");

const shorten = (key: string): string => JSON.stringify(key.slice(0, 80));
