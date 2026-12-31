/**
 * Collects what the review server has to know about the previews: which files
 * they loaded, and what the watcher of the builder saw.
 */
import type { PageLoads } from "../review/frame-messages";
import type { PreviewReport } from "../review/preview-report";
import type { Importers } from "./module-graph";
import {
  cleanAddress,
  fileAtAddress,
  isSheet,
  parseDevAddress,
  type PreviewFiles,
} from "./preview-files";

type FileEvent = PreviewReport["events"][number];

export interface LoadedFiles {
  /**
   * A page asked for this address. Nobody knows yet which page. Call the answer
   * when the response has ended, or when its connection is closed.
   */
  ask: (address: string) => () => void;
  /** A page says which story it shows, and what it has loaded. */
  name: (loads: PageLoads) => void;
  watch: (event: FileEvent) => void;
  report: (extensions: readonly string[]) => PreviewReport;
}

/** A list of a page can arrive after the goodbye of the page. */
const LATE_MS = 10_000;
/**
 * A page that has not named a file for so long after the end of the response has
 * left without a word.
 */
const ASKED_MS = 10_000;

interface LoadedFile {
  address: string;
  stories: Set<string>;
  /** Every story of the pages that have loaded the file. */
  near: Set<string>;
  /**
   * The newest address by address without a time, because each save gives a new
   * time.
   */
  asked: Map<string, Asked>;
  /** The ones from before a newer address, while a page can still load them. */
  older: Asked[];
}

interface Asked {
  address: string;
  /** True as soon as one page has named it. */
  isNamed: boolean;
  /** How many requests no page has named yet. */
  open: number;
  /** When each request came that has no end yet. */
  loading: number[];
  /** When the first of them came. */
  at: number;
  /** When the last response ended. */
  endedAt: number;
}

/** True while a page can still say that it has loaded this. */
const isWaiting = ({ open, loading, endedAt }: Asked): boolean =>
  loading.length > 0 || (open > 0 && Date.now() - endedAt < ASKED_MS);

interface Page {
  stories: Set<string>;
  files: Set<LoadedFile>;
  goneAt: number | null;
}

export function createLoadedFiles(
  root: string,
  files: Pick<PreviewFiles, "sourcesOf">,
  importersOf: (file: string) => Importers | null = () => null,
): LoadedFiles {
  const loaded = new Map<string, LoadedFile>();
  const pages = new Map<string, Page>();
  /** By kind and file, because a file can change a thousand times. */
  const events = new Map<string, FileEvent>();

  function fileOf(address: string): LoadedFile | null {
    const path = parseDevAddress(root, address);
    if (path === null) return null;
    const known = loaded.get(path);
    if (known) return known;
    if (fileAtAddress(root, address) === null) return null;
    const found: LoadedFile = {
      address: cleanAddress(address),
      stories: new Set(),
      near: new Set(),
      asked: new Map(),
      older: [],
    };
    loaded.set(path, found);
    return found;
  }

  /** Keeps what the page said about its files, because each file has it too. */
  function forgetPages() {
    for (const [name, { goneAt }] of pages)
      if (goneAt !== null && Date.now() - goneAt > LATE_MS) pages.delete(name);
  }

  return {
    ask(address) {
      const file = fileOf(address);
      if (!file) return () => {};
      const clean = cleanAddress(address);
      const known = file.asked.get(clean);
      const isSame = known?.address === address;
      if (known && !isSame)
        file.older = [...file.older, known].filter(isWaiting);
      const now = { at: Date.now(), endedAt: Date.now() };
      const asked: Asked = isSame
        ? known
        : { address, isNamed: false, open: 0, loading: [], ...now };
      file.asked.set(clean, asked);
      if (!isWaiting(asked)) Object.assign(asked, { open: 0, ...now });
      asked.open += 1;
      const at = Date.now();
      asked.loading.push(at);
      let hasEnded = false;
      return () => {
        if (hasEnded) return;
        hasEnded = true;
        asked.loading.splice(asked.loading.indexOf(at), 1);
        asked.endedAt = Date.now();
      };
    },
    name({ page: name, story, addresses, isGone }) {
      const page = pages.get(name) ?? {
        ...{ stories: new Set(), files: new Set(), goneAt: null },
      };
      pages.set(name, page);
      if (isGone) page.goneAt = Date.now();
      page.stories.add(story);
      for (const address of addresses) {
        const file = fileOf(address);
        if (!file) continue;
        page.files.add(file);
        file.stories.add(story);
        const asked = [
          file.asked.get(cleanAddress(address)),
          ...file.older,
        ].find((one) => one?.address === address);
        if (!asked) continue;
        asked.isNamed = true;
        // A page can also name what it had in its own cache. No page names a file
        // before the end of its response.
        asked.open = Math.max(asked.loading.length, asked.open - 1);
      }
      for (const { near } of page.files)
        for (const shown of page.stories) near.add(shown);
    },
    watch(event) {
      const name = `${event.kind} ${event.file}`;
      // The newest one is the last.
      events.delete(name);
      events.set(name, event);
    },
    report(extensions) {
      forgetPages();
      const found = new Map<
        string,
        { stories: Set<string>; near: Set<string>; isOpen: boolean }
      >();
      const askedAt = new Map<string, number>();
      const openAt = new Map<string, number>();
      for (const { address, stories, near, asked, older } of loaded.values()) {
        const isOpen = [...asked.values()].some(({ isNamed }) => !isNamed);
        const waiting = [...asked.values(), ...older].filter(isWaiting);
        const first = Math.min(...waiting.map(({ at }) => at));
        const loading = waiting.flatMap((one) => one.loading);
        // A sheet has the text of every sheet that it imports.
        for (const file of files.sourcesOf(address)) {
          if (waiting.length > 0)
            askedAt.set(file, Math.min(first, askedAt.get(file) ?? first));
          if (loading.length > 0)
            openAt.set(
              file,
              Math.min(...loading, openAt.get(file) ?? Infinity),
            );
          const known = found.get(file);
          found.set(file, {
            stories: new Set([...(known?.stories ?? []), ...stories]),
            near: new Set([...(known?.near ?? []), ...near]),
            isOpen: isOpen || known?.isOpen === true,
          });
        }
      }
      return {
        files: [...found].flatMap(([file, { stories, near, isOpen }]) => {
          const importers = isSheet(file) ? null : importersOf(file);
          return [
            ...(stories.size > 0 ? [nameStories(file, stories, near)] : []),
            // Another page can have asked for it, and has not said so yet.
            ...(isOpen ? [{ file, stories: null }] : []),
          ].map((entry) => ({
            ...entry,
            ...(importers && {
              importers: importers.files,
              names: importers.names,
            }),
          }));
        }),
        asked: [...askedAt].map(([file, at]) => ({ file, at })),
        open: [...openAt].map(([file, at]) => ({ file, at })),
        events: [...events.values()],
        extensions: [...extensions],
      };
    },
  };
}

function nameStories(
  file: string,
  named: ReadonlySet<string>,
  near: ReadonlySet<string>,
): PreviewReport["files"][number] {
  const nearStories = [...near].filter((story) => !named.has(story));
  return {
    ...{ file, stories: [...named] },
    ...(nearStories.length > 0 && { nearStories }),
  };
}
