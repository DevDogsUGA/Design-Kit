/** A list of files that a mark or a check is about. */
import { sha256 } from "../core/transaction";

/** Hashes by path from the folder of the app. Many marks have the same one. */
export type FileList = Record<string, string>;

/** The path of the installed packages in a list. */
export const PACKAGES_PATH = "node_modules";
/**
 * Not a path. The names of the settings and of the files in `.storybook`, because
 * a new one changes the previews without an edit of another file.
 */
export const SETTING_NAMES = "names of settings";
/**
 * Not a path. The names of the public files that share their address with another
 * one. A new public file changes a preview only when something already asked for
 * its address, and an earlier mark is about a preview without that file. So no
 * other new public file counts. With a second file at an address, the answer to
 * the same question can be another one.
 */
export const RIVAL_NAMES = "names of public files with the same address";

export const hashOfNames = (names: readonly string[]): string =>
  sha256([...names].sort().join("\n"));

/** The name of a list in the saved review. */
export const nameOfList = (list: FileList): string =>
  sha256(JSON.stringify(sortByPath(Object.entries(list)))).slice(0, 16);

export const sortByPath = (entries: readonly [string, string][]): FileList =>
  Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : 1)));
