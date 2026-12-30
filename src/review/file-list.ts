/** A list of files that a mark or a check is about. */
import { sha256 } from "../core/transaction";

/** Hashes by path from the folder of the app. Many marks have the same one. */
export type FileList = Record<string, string>;

/** The path of the installed packages in a list. */
export const PACKAGES_PATH = "node_modules";

/** The name of a list in the saved review. */
export const nameOfList = (list: FileList): string =>
  sha256(JSON.stringify(sortByPath(Object.entries(list)))).slice(0, 16);

export const sortByPath = (entries: readonly [string, string][]): FileList =>
  Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : 1)));
