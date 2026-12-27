/**
 * The settings that the studio edits, and what the server and the window agree
 * on. The server reads and writes design-kit.json in `settings.ts`. This file is
 * safe to load in a browser.
 *
 *   GET  /_design-kit/settings            SettingsFile
 *   POST /_design-kit/settings            SettingsRequest in, SettingsAnswer out
 *   GET  /_design-kit/settings/reopened?desktop=1280x800&tablet=...&phone=...
 *                                         { reopened: Reopened | null }
 *                                         With &schemes=light,dark when the
 *                                         color schemes change too.
 */
import type { DesignKitPaths } from "../core/config";
import type { PackageManager } from "../core/paths";
import type { ColorScheme } from "../theme/types";
import { DEVICE_IDS, type Device } from "./project";

export type PathKey = keyof DesignKitPaths;
export const PATH_KEYS = [
  "draft",
  "ui",
  "components",
  "routes",
  "hooks",
  "foundations",
  "theme",
] as const satisfies readonly PathKey[];

/** Null for an empty field. */
export interface EditedSize {
  width: number | null;
  height: number | null;
}

export interface Settings {
  /** Null when the file does not say. Then the theme file decides. */
  colorSchemes: ColorScheme[] | null;
  paths: Record<PathKey, string>;
  /** With the default of each device that the file leaves out. */
  sizes: Record<Device, EditedSize>;
  disableTelemetry: boolean;
  packageManager: PackageManager | null;
  /** `storyCoverage.exclude`. */
  exclude: string[];
}

/** Only what the person changed. */
export interface SettingsChanges {
  /** Null removes the key. */
  colorSchemes?: ColorScheme[] | null;
  paths?: Partial<Record<PathKey, string>>;
  /** A default size leaves the file. */
  sizes?: Partial<Record<Device, EditedSize>>;
  disableTelemetry?: boolean;
  /** Null removes the key. */
  packageManager?: PackageManager | null;
  /** Entries of `storyCoverage.exclude` to remove. */
  removed?: string[];
}

export interface SettingsProblem {
  /**
   * The key of the setting, such as "paths.ui" or
   * "review.breakpoints.phone.width". Null for a problem that the window has no
   * field for.
   */
  field: string | null;
  text: string;
}

export interface SettingsFile {
  /** Absolute. */
  path: string;
  /** Changes with every byte of the file. */
  version: string;
  /** Null for a file that is missing or is no JSON object. */
  settings: Settings | null;
  problems: SettingsProblem[];
  /** Paths that lead to no file and no folder. */
  missing: PathKey[];
  /** The entries of `exclude` that no longer apply, with the reason. */
  stale: { path: string; text: string }[];
  /** From a lockfile or package.json, which both win over the setting. */
  detectedPackageManager: PackageManager | null;
  /** What Design-Kit writes for itself. */
  written: {
    kitVersion: string;
    framework: string;
    files: string[];
    components: { name: string; version: string }[];
  };
}

export interface SettingsRequest {
  /** `SettingsFile.version` of the file on screen. */
  version: string;
  changes: SettingsChanges;
}

export type SettingsAnswer =
  | { kind: "saved"; file: SettingsFile; update: UpdateHint | null }
  /** The file is not the one on screen, so nothing was saved. */
  | { kind: "changed"; file: SettingsFile }
  | { kind: "invalid"; problems: SettingsProblem[] }
  /** Something else changes the app's files now. */
  | { kind: "refused"; error: string };

/** The generated files do not follow the settings by themselves. */
export interface UpdateHint {
  command: string;
  /** Storybook reads .storybook/main.ts only when it starts. */
  needsRestart: boolean;
}

/** What new preview sizes and color schemes open again. */
export interface Reopened {
  variations: number;
  items: number;
}

/** Null when the file leaves the list out. */
const isSameList = (
  a: readonly string[] | null,
  b: readonly string[] | null,
): boolean =>
  a === null || b === null
    ? a === b
    : a.length === b.length && a.every((entry) => b.includes(entry));

function changedEntries<K extends string, T>(
  keys: readonly K[],
  before: Record<K, T>,
  after: Record<K, T>,
): Partial<Record<K, T>> | undefined {
  const changed: Partial<Record<K, T>> = {};
  let isChanged = false;
  for (const key of keys) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    changed[key] = after[key];
    isChanged = true;
  }
  return isChanged ? changed : undefined;
}

export function changesOf(from: Settings, to: Settings): SettingsChanges {
  const { colorSchemes, disableTelemetry, packageManager } = to;
  const paths = changedEntries(PATH_KEYS, from.paths, to.paths);
  const sizes = changedEntries(DEVICE_IDS, from.sizes, to.sizes);
  const removed = from.exclude.filter((path) => !to.exclude.includes(path));
  return {
    ...(!isSameList(from.colorSchemes, colorSchemes) && { colorSchemes }),
    ...(paths && { paths }),
    ...(sizes && { sizes }),
    ...(disableTelemetry !== from.disableTelemetry && { disableTelemetry }),
    ...(packageManager !== from.packageManager && { packageManager }),
    ...(removed.length > 0 && { removed }),
  };
}

/** Each path, each device and each removed entry counts as one. */
export const countChanges = ({
  paths = {},
  sizes = {},
  removed = [],
  ...rest
}: SettingsChanges): number =>
  Object.keys(paths).length +
  Object.keys(sizes).length +
  removed.length +
  Object.keys(rest).length;

/**
 * Puts the edits of the person, from `from` to `to`, on the settings of a file
 * that changed since the window read it.
 */
export function rebase(from: Settings, to: Settings, now: Settings): Settings {
  const { paths, sizes, removed = [], ...rest } = changesOf(from, to);
  const mergeSize = (device: Device): EditedSize => {
    const [before, after] = [from.sizes[device], to.sizes[device]];
    const pick = (side: keyof EditedSize) =>
      after[side] === before[side] ? now.sizes[device][side] : after[side];
    return sizes?.[device]
      ? { width: pick("width"), height: pick("height") }
      : now.sizes[device];
  };
  return {
    ...now,
    ...rest,
    paths: { ...now.paths, ...paths },
    sizes: {
      desktop: mergeSize("desktop"),
      tablet: mergeSize("tablet"),
      phone: mergeSize("phone"),
    },
    exclude: now.exclude.filter((path) => !removed.includes(path)),
  };
}

// ---- The theme of the studio, which only this browser knows

export const THEME_CHOICES = ["system", "light", "dark"] as const;
export type ThemeChoice = (typeof THEME_CHOICES)[number];

/** `wasDark` is what a version before 0.5.0 saved. */
export function readThemeChoice(saved: unknown, wasDark: unknown): ThemeChoice {
  const choice = THEME_CHOICES.find((known) => known === saved);
  if (choice) return choice;
  if (typeof wasDark !== "boolean") return "system";
  return wasDark ? "dark" : "light";
}
