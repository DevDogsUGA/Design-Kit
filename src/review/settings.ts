/**
 * Reads and writes design-kit.json for the settings window of the studio. A save
 * changes only the settings that the person changed.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse, type ParseError } from "jsonc-parser";
import { renderManagedTemplates } from "../cli/doctor";
import { removeExcludes } from "../cli/promote";
import { canLock, describeRunning, withFilesLock } from "../cli/recover";
import {
  COLOR_SCHEMES,
  CONFIG_FILE_NAME,
  type DesignKitConfig,
  DesignKitConfigError,
  readDesignKitConfig,
  validateDesignKitConfig,
} from "../core/config";
import {
  addItem,
  filterItems,
  hasCommentAt,
  type KeyPath,
  losesComment,
  removeKey,
  removeValue,
  setValue,
} from "../core/json-edit";
import {
  detectPackageManagerMetadata,
  formatDesignKitCommand,
  type PackageManager,
} from "../core/paths";
import { toPosixPath } from "../core/stories";
import { FileConflict, sha256, withFileTransaction } from "../core/transaction";
import type { ColorScheme } from "../theme/types";
import { checkStoryCoverage } from "../vitest/story-coverage";
import type { VariationKey } from "./contract";
import { DEVICE_IDS, type Device, DEVICES, type DeviceSize } from "./project";
import {
  createReview,
  type Facts,
  noteThemes,
  type SavedReview,
} from "./rules";
import {
  type EditedSize,
  PATH_KEYS,
  type Reopened,
  type Settings,
  type SettingsAnswer,
  type SettingsChanges,
  type SettingsFile,
  type SettingsProblem,
  type SettingsRequest,
  type UpdateHint,
} from "./settings-form";
import { isRecord, readList } from "./values";

const PACKAGE_MANAGERS = [
  "npm",
  "pnpm",
  "yarn",
  "bun",
] as const satisfies readonly PackageManager[];
const EXCLUDE_KEY = "storyCoverage.exclude";
/** The keys that have a field in the window. */
const FIELDS: readonly string[] = [
  "colorSchemes",
  "disableTelemetry",
  "packageManager",
  EXCLUDE_KEY,
  ...PATH_KEYS.map((key) => `paths.${key}`),
  ...DEVICE_IDS.flatMap((device) =>
    ["width", "height"].map((side) => `review.breakpoints.${device}.${side}`),
  ),
];

// ---- Reading

export function readSettings(appDir: string): SettingsFile {
  const path = join(appDir, CONFIG_FILE_NAME);
  return describeFile(
    appDir,
    existsSync(path) ? readFileSync(path) : Buffer.alloc(0),
  );
}

function describeFile(appDir: string, bytes: Buffer): SettingsFile {
  const value = parseText(bytes.toString("utf8"));
  const checked = value === null ? null : validateDesignKitConfig(value);
  const settings = value && toSettings(value);
  const problems =
    checked === null
      ? unreadable(appDir).map((text) => ({ field: null, text }))
      : checked.ok
        ? []
        : checked.errors.map(toProblem);
  const { kitVersion, framework, templateHashes, upstreamComponents } =
    value ?? {};
  return {
    path: join(appDir, CONFIG_FILE_NAME),
    version: sha256(bytes),
    settings,
    problems,
    missing:
      settings && problems.length === 0
        ? PATH_KEYS.filter(
            (key) => !existsSync(join(appDir, settings.paths[key])),
          )
        : [],
    stale: settings && problems.length === 0 ? findStale(appDir, settings) : [],
    detectedPackageManager: detectPackageManagerMetadata(appDir),
    written: {
      kitVersion: textOf(kitVersion),
      framework: textOf(framework),
      files: isRecord(templateHashes) ? Object.keys(templateHashes) : [],
      components: isRecord(upstreamComponents)
        ? Object.entries(upstreamComponents).map(([name, entry]) => ({
            name,
            version: isRecord(entry) ? textOf(entry.shadcnVersion) : "",
          }))
        : [],
    },
  };
}

/** Null for a text that is no JSON object. */
function parseText(text: string): Record<string, unknown> | null {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  return errors.length === 0 && isRecord(value) ? value : null;
}

/** What the config reader says about a file without a JSON object. */
function unreadable(appDir: string): readonly string[] {
  try {
    readDesignKitConfig(appDir);
  } catch (error) {
    if (error instanceof DesignKitConfigError) return error.errors;
    throw error;
  }
  return ["The file changed at this moment. Open the settings again."];
}

const textOf = (value: unknown): string =>
  typeof value === "string" ? value : "";

/** The window also opens for a file with errors, so that a person can fix them. */
function toSettings(config: Record<string, unknown>): Settings {
  const paths = isRecord(config.paths) ? config.paths : {};
  const review = isRecord(config.review) ? config.review : {};
  const sizes = isRecord(review.breakpoints) ? review.breakpoints : {};
  const coverage = isRecord(config.storyCoverage) ? config.storyCoverage : {};
  const { colorSchemes, disableTelemetry, packageManager } = config;
  const readSize = (device: Device): EditedSize => {
    const size = sizes[device];
    if (size === undefined) {
      const { width, height } = DEVICES[device];
      return { width, height };
    }
    const read = (value: unknown) => (typeof value === "number" ? value : null);
    return isRecord(size)
      ? { width: read(size.width), height: read(size.height) }
      : { width: null, height: null };
  };
  return {
    colorSchemes: Array.isArray(colorSchemes)
      ? COLOR_SCHEMES.filter((scheme) => colorSchemes.includes(scheme))
      : null,
    paths: {
      draft: textOf(paths.draft),
      ui: textOf(paths.ui),
      components: textOf(paths.components),
      routes: textOf(paths.routes),
      hooks: textOf(paths.hooks),
      foundations: textOf(paths.foundations),
      theme: textOf(paths.theme),
    },
    sizes: {
      desktop: readSize("desktop"),
      tablet: readSize("tablet"),
      phone: readSize("phone"),
    },
    disableTelemetry: disableTelemetry === true,
    packageManager:
      PACKAGE_MANAGERS.find((name) => name === packageManager) ?? null,
    exclude: Array.isArray(coverage.exclude)
      ? coverage.exclude.filter((entry) => typeof entry === "string")
      : [],
  };
}

/** Each sentence of the config reader starts with the key that it is about. */
function toProblem(text: string): SettingsProblem {
  const field = FIELDS.find((key) => text.startsWith(`${key} `)) ?? null;
  return { field, text };
}

/**
 * Approve and `promote` take a component off the list. They leave an entry whose
 * component is gone, or has an agreed story already, and the story coverage test
 * fails for it. Only such an entry is for a person to remove.
 */
function findStale(
  appDir: string,
  { exclude }: Settings,
): SettingsFile["stale"] {
  if (exclude.length === 0) return [];
  let failures: ReturnType<typeof checkStoryCoverage>["failures"];
  try {
    ({ failures } = checkStoryCoverage({ rootDir: appDir, exclude }));
  } catch {
    // A path can lead to a file in place of a folder. The window must still
    // open, because a person repairs the path there.
    return [];
  }
  const reasons = new Map(
    failures.flatMap(({ file, rule, message }) =>
      rule === "stale-exclude" ? [[file, message]] : [],
    ),
  );
  return exclude.flatMap((path) => {
    const reason = reasons.get(normalizeEntry(path));
    // The rest of the message names the list, which is on screen.
    return reason === undefined
      ? []
      : [{ path, text: reason.replace(/ Remove the entry from .*$/, "") }];
  });
}

const normalizeEntry = (path: string): string =>
  posix.normalize(path.replaceAll("\\", "/"));

// ---- A request

export function parseSettingsRequest(
  value: unknown,
): { ok: true; request: SettingsRequest } | { ok: false; error: string } {
  if (isRecord(value) && typeof value.version === "string") {
    const changes = readChanges(value.changes);
    if (changes)
      return { ok: true, request: { version: value.version, changes } };
  }
  return { ok: false, error: "These are no settings of design-kit.json." };
}

/** Null when a key or a type is wrong. The config reader checks the values. */
function readChanges(value: unknown): SettingsChanges | null {
  if (!isRecord(value)) return null;
  const changes: SettingsChanges = {};
  for (const [key, entry] of Object.entries(value)) {
    switch (key) {
      case "colorSchemes": {
        const schemes = entry === null ? null : readList(entry, readScheme);
        if (!schemes && entry !== null) return null;
        changes.colorSchemes = schemes;
        break;
      }
      case "paths": {
        const paths = readKeys(entry, PATH_KEYS, readText);
        if (!paths) return null;
        changes.paths = paths;
        break;
      }
      case "sizes": {
        const sizes = readKeys(entry, DEVICE_IDS, readEditedSize);
        if (!sizes) return null;
        changes.sizes = sizes;
        break;
      }
      case "disableTelemetry":
        if (typeof entry !== "boolean") return null;
        changes.disableTelemetry = entry;
        break;
      case "packageManager": {
        const name = PACKAGE_MANAGERS.find((known) => known === entry) ?? null;
        if (name === null && entry !== null) return null;
        changes.packageManager = name;
        break;
      }
      case "removed": {
        const removed = readList(entry, readText);
        if (!removed) return null;
        changes.removed = removed;
        break;
      }
      default:
        return null;
    }
  }
  return changes;
}

const readText = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const readScheme = (value: unknown): ColorScheme | null =>
  COLOR_SCHEMES.find((scheme) => scheme === value) ?? null;

function readEditedSize(value: unknown): EditedSize | null {
  if (!isRecord(value)) return null;
  const { width, height } = value;
  const isLength = (length: unknown): length is number | null =>
    length === null || typeof length === "number";
  return isLength(width) && isLength(height) ? { width, height } : null;
}

function readKeys<K extends string, T>(
  value: unknown,
  keys: readonly K[],
  read: (value: unknown) => T | null,
): Partial<Record<K, T>> | null {
  if (!isRecord(value)) return null;
  const result: Partial<Record<K, T>> = {};
  for (const [name, entry] of Object.entries(value)) {
    const key = keys.find((known) => known === name);
    const found = read(entry);
    if (key === undefined || found === null) return null;
    result[key] = found;
  }
  return result;
}

// ---- Saving

/**
 * Writes the changes into design-kit.json, unless the file is another one than
 * the person saw, or a command changes the app's files now.
 */
export async function saveSettings(
  appDir: string,
  { version, changes }: SettingsRequest,
): Promise<SettingsAnswer> {
  const running = await describeRunning(appDir);
  if (running !== null)
    return { kind: "refused", error: `${running} Save again when it ends.` };
  // A deleted file. A lock would leave a folder behind.
  if (!canLock(appDir)) return { kind: "changed", file: readSettings(appDir) };
  try {
    return await withFilesLock(
      appDir,
      "review",
      async (recovery, isHeld): Promise<SettingsAnswer> => {
        const failure = recovery.find(({ severity }) => severity === "error");
        if (failure)
          return {
            kind: "refused",
            error: [failure.message, failure.fix].filter(Boolean).join(" "),
          };
        const file = join(appDir, CONFIG_FILE_NAME);
        const bytes = existsSync(file) ? readFileSync(file) : null;
        if (bytes === null || sha256(bytes) !== version)
          return { kind: "changed", file: readSettings(appDir) };
        const text = bytes.toString("utf8");
        const before = parseText(text);
        if (before === null)
          return {
            kind: "invalid",
            problems: describeFile(appDir, bytes).problems,
          };
        const next = editConfig(text, withoutRefused(appDir, bytes, changes));
        const checked = validateDesignKitConfig(parseText(next));
        if (!checked.ok)
          return { kind: "invalid", problems: checked.errors.map(toProblem) };
        const templates = renderTemplates(appDir, before);
        if (next !== text)
          await withFileTransaction(
            [],
            (transaction) => transaction.write(file, next, bytes),
            { journal: { appDir, command: "review" }, isHeld },
          );
        return {
          kind: "saved",
          file: describeFile(appDir, Buffer.from(next)),
          update: describeUpdate(appDir, templates, checked.config),
        };
      },
    );
  } catch (error) {
    if (!(error instanceof FileConflict)) throw error;
    return error.copy === null
      ? { kind: "changed", file: readSettings(appDir) }
      : {
          kind: "refused",
          error: `${CONFIG_FILE_NAME} changed at the moment of the save, so nothing was saved. The file with that change is ${toPosixPath(relative(appDir, error.copy))}. Compare the two files.`,
        };
  }
}

/** Only Approve and `promote` can take an entry that still applies off the list. */
function withoutRefused(
  appDir: string,
  bytes: Buffer,
  { removed = [], ...changes }: SettingsChanges,
): SettingsChanges {
  if (removed.length === 0) return changes;
  const { stale } = describeFile(appDir, bytes);
  return {
    ...changes,
    removed: removed.filter((path) =>
      stale.some((entry) => entry.path === path),
    ),
  };
}

/** Changes the text of design-kit.json, and keeps its comments and its layout. */
export function editConfig(
  text: string,
  {
    colorSchemes,
    paths = {},
    sizes = {},
    disableTelemetry,
    packageManager,
    removed = [],
  }: SettingsChanges,
): string {
  let next = text;
  if (colorSchemes !== undefined)
    next =
      colorSchemes === null
        ? removeKey(next, "colorSchemes")
        : editSchemes(next, colorSchemes);
  for (const key of PATH_KEYS) {
    const path = paths[key];
    if (path !== undefined) next = setValue(next, ["paths", key], path);
  }
  for (const device of DEVICE_IDS) {
    const size = sizes[device];
    if (!size) continue;
    const key: KeyPath = ["review", "breakpoints", device];
    const { width, height } = DEVICES[device];
    const isDefault = size.width === width && size.height === height;
    const without = isDefault ? removeValue(next, key) : null;
    // A comment about the size stays, so the size does too.
    next =
      without !== null && !losesComment(next, without)
        ? without
        : setValue(next, key, size);
  }
  if (disableTelemetry !== undefined)
    next = setValue(next, ["disableTelemetry"], disableTelemetry);
  if (packageManager !== undefined)
    next =
      packageManager === null
        ? removeKey(next, "packageManager")
        : setValue(next, ["packageManager"], packageManager);
  return removed.length > 0
    ? removeExcludes(next, removed.map(normalizeEntry), { keepsComments: true })
    : next;
}

function editSchemes(text: string, schemes: readonly ColorScheme[]): string {
  const key: KeyPath = ["colorSchemes"];
  const next = COLOR_SCHEMES.filter((scheme) => schemes.includes(scheme));
  const current = parseText(text)?.colorSchemes;
  if (!Array.isArray(current) || !hasCommentAt(text, key))
    return setValue(text, key, next);
  // Each comment stays, so only the entries that differ change.
  const added = next.filter((scheme) => !current.includes(scheme));
  return filterItems(
    added.reduce((edited, scheme) => addItem(edited, key, scheme), text),
    key,
    (entry) => next.some((scheme) => scheme === entry),
  );
}

// ---- What follows from a save

/** Null for a config with errors, which generates nothing. */
function renderTemplates(
  appDir: string,
  config: unknown,
): ReturnType<typeof renderManagedTemplates> | null {
  const checked = validateDesignKitConfig(config);
  return checked.ok ? renderManagedTemplates(appDir, checked.config) : null;
}

/** `design-kit update` writes the generated files again. */
function describeUpdate(
  appDir: string,
  before: ReturnType<typeof renderManagedTemplates> | null,
  config: DesignKitConfig,
): UpdateHint | null {
  const after = renderManagedTemplates(appDir, config);
  if (isDeepStrictEqual(before, after)) return null;
  const mainOf = (templates: typeof before) =>
    templates?.find(({ path }) => path === ".storybook/main.ts")?.content;
  return {
    command: formatDesignKitCommand(appDir, "update"),
    needsRestart: mainOf(before) !== mainOf(after),
  };
}

/** What the previews would show after a save. */
export type Previews = Pick<Facts, "devices" | "colorSchemes">;

/**
 * Null for settings that design-kit.json cannot have. The query has the color
 * schemes only when they change.
 */
export function readPreviews(
  config: DesignKitConfig,
  query: URLSearchParams,
): Partial<Previews> | null {
  const devices = readSizes(config, query);
  const names = query.get("schemes");
  if (names === null) return devices && { devices };
  const colorSchemes = readList(names.split(","), readScheme);
  return devices && colorSchemes && { devices, colorSchemes };
}

/** Null for sizes that design-kit.json cannot have. */
export function readSizes(
  config: DesignKitConfig,
  query: URLSearchParams,
): Record<Device, DeviceSize> | null {
  const read = (device: Device): DeviceSize => {
    const [width, height] = (query.get(device) ?? "").split("x").map(Number);
    return { width: width ?? 0, height: height ?? 0 };
  };
  const sizes = {
    desktop: read("desktop"),
    tablet: read("tablet"),
    phone: read("phone"),
  };
  const candidate = { ...config, review: { breakpoints: sizes } };
  return validateDesignKitConfig(candidate).ok ? sizes : null;
}

/**
 * Asks the rules of the review what other previews would open again. A variation
 * in a color scheme that the app no longer has is gone, and not open.
 */
export function countReopened(
  facts: Facts,
  given: SavedReview,
  previews: Partial<Previews>,
): Reopened {
  const saved = noteThemes(given, facts);
  const next = { ...facts, ...previews };
  const before = createReview(facts, saved);
  const after = createReview(next, saved);
  const isLeft = (key: VariationKey) =>
    next.colorSchemes.some((scheme) => key.endsWith(`/${scheme}`));
  const count = { variations: 0, items: 0 };
  for (const { id } of facts.items) {
    const kept = after.approvedVariations(id);
    count.variations += before
      .approvedVariations(id)
      .filter((key) => isLeft(key) && !kept.includes(key)).length;
    const isApproved = (review: typeof before) =>
      review.review(id).status === "approved";
    if (isApproved(before) && !isApproved(after)) count.items += 1;
  }
  return count;
}
