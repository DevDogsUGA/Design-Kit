/** What the addon tells the review server about the previews. */
import { resolve } from "node:path";
import type { PageLoads } from "./frame-messages";
import { isRecord, readList } from "./values";

const EVENTS = ["add", "change", "unlink"] as const;

interface FileRequest {
  file: string;
  at: number;
}

/** What the addon knows about the previews of one Storybook process. */
export interface PreviewReport {
  files: {
    /** An absolute path. */
    file: string;
    /**
     * The stories of the pages that have loaded it. Null when a file was asked
     * for and no page has named it.
     */
    stories: string[] | null;
    /**
     * More stories that such a page has shown. A page loads each file once, so
     * they can use it too.
     */
    nearStories?: string[];
    /**
     * The files that import this script, as Vite knows them. Missing when another
     * builder runs, or for a style sheet.
     */
    importers?: string[];
    /**
     * By importer, the names that its finished code takes. An importer is missing
     * when it can use every name, or when nobody can say.
     */
    names?: Record<string, string[]>;
  }[];
  /**
   * The files that a page asked for and has not named, while the request is open
   * and for some seconds after it. `at` is the time of the first such request.
   * Another page can have named them before. Without this list, every file that
   * nobody has named is one.
   */
  asked?: FileRequest[];
  /**
   * The files whose response has not ended. `at` is the time of the first such
   * request. The connection of a page that left is closed, so it has none.
   */
  open?: FileRequest[];
  /** What the watcher of the builder saw since Storybook started. */
  events: { kind: (typeof EVENTS)[number]; file: string; at?: number }[];
  /** `resolve.extensions` of the builder. */
  extensions: string[];
}

export const EMPTY_REPORT: PreviewReport = {
  files: [],
  events: [],
  extensions: [],
};

const readText = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

function readNames(value: unknown): Record<string, string[]> | null {
  if (!isRecord(value)) return null;
  const found = Object.entries(value).map(([file, names]) => ({
    ...{ file: resolve(file), names: readList(names, readText) },
  }));
  return Object.fromEntries(
    found.flatMap(({ file, names }) => (names ? [[file, names]] : [])),
  );
}

const readRequest = (value: unknown): FileRequest | null =>
  isRecord(value) &&
  typeof value.file === "string" &&
  typeof value.at === "number"
    ? { file: resolve(value.file), at: value.at }
    : null;

/** Null for an answer that the addon of this version did not write. */
export function parseReport(value: unknown): PreviewReport | null {
  if (!isRecord(value)) return null;
  const files = readList(value.files, (entry) => {
    if (!isRecord(entry) || typeof entry.file !== "string") return null;
    const stories =
      entry.stories === null ? null : readList(entry.stories, readText);
    if (stories === null && entry.stories !== null) return null;
    const nearStories = readList(entry.nearStories ?? [], readText);
    const importers = readList(entry.importers ?? [], readText);
    const names = readNames(entry.names ?? {});
    if (nearStories === null || importers === null || names === null)
      return null;
    // The addon writes a path with forward slashes, also on Windows.
    return {
      ...{ file: resolve(entry.file), stories },
      ...(nearStories.length > 0 && { nearStories }),
      ...(entry.importers !== undefined && {
        ...{ importers: importers.map((file) => resolve(file)), names },
      }),
    };
  });
  const asked = readList(value.asked ?? [], readRequest);
  const open = readList(value.open ?? [], readRequest);
  const events = readList(value.events, (entry) => {
    if (!isRecord(entry) || typeof entry.file !== "string") return null;
    const kind = EVENTS.find((known) => known === entry.kind);
    return kind
      ? {
          kind,
          file: resolve(entry.file),
          ...(typeof entry.at === "number" && { at: entry.at }),
        }
      : null;
  });
  const extensions = readList(value.extensions, readText);
  return files && asked && open && events && extensions
    ? {
        ...{ files, events, extensions },
        ...(value.asked !== undefined && { asked }),
        ...(value.open !== undefined && { open }),
      }
    : null;
}

export function parsePageLoads(value: unknown): PageLoads | null {
  if (!isRecord(value)) return null;
  const { page, story } = value;
  if (typeof page !== "string" || typeof story !== "string") return null;
  const addresses = readList(value.addresses, readText);
  return addresses && { page, story, addresses, isGone: value.isGone === true };
}
