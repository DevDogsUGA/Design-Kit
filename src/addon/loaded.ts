/**
 * Collects what the review server has to know about the previews: which files
 * they loaded, and what the watcher of the builder saw.
 */
import type { PageLoads } from "../review/frame-messages";
import type { PreviewReport } from "../review/preview-report";
import {
  cleanAddress,
  fileAtAddress,
  parseDevAddress,
  type PreviewFiles,
} from "./preview-files";

type FileEvent = PreviewReport["events"][number];

export interface LoadedFiles {
  /** A page asked for this address. Nobody knows yet which page. */
  ask: (address: string) => void;
  /** A page says which story it shows, and what it has loaded. */
  name: (loads: PageLoads) => void;
  watch: (event: FileEvent) => void;
  report: (extensions: readonly string[]) => PreviewReport;
}

/** A list of a page can arrive after the goodbye of the page. */
const LATE_MS = 10_000;

interface LoadedFile {
  address: string;
  stories: Set<string>;
  /** Every story of the pages that have loaded the file. */
  near: Set<string>;
  /**
   * The newest address by address without a time, because each save gives a new
   * time.
   */
  asked: Map<string, { address: string; isNamed: boolean }>;
}

interface Page {
  stories: Set<string>;
  files: Set<LoadedFile>;
  goneAt: number | null;
}

export function createLoadedFiles(
  root: string,
  files: Pick<PreviewFiles, "sourcesOf">,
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
      if (!file) return;
      const clean = cleanAddress(address);
      if (file.asked.get(clean)?.address !== address)
        file.asked.set(clean, { address, isNamed: false });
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
        const asked = file.asked.get(cleanAddress(address));
        if (asked?.address === address) asked.isNamed = true;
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
      for (const { address, stories, near, asked } of loaded.values()) {
        const isOpen = [...asked.values()].some(({ isNamed }) => !isNamed);
        // A sheet has the text of every sheet that it imports.
        for (const file of files.sourcesOf(address)) {
          const known = found.get(file);
          found.set(file, {
            stories: new Set([...(known?.stories ?? []), ...stories]),
            near: new Set([...(known?.near ?? []), ...near]),
            isOpen: isOpen || known?.isOpen === true,
          });
        }
      }
      return {
        files: [...found].flatMap(([file, { stories, near, isOpen }]) => [
          ...(stories.size > 0 ? [nameStories(file, stories, near)] : []),
          // Another page can have asked for it, and has not said so yet.
          ...(isOpen ? [{ file, stories: null }] : []),
        ]),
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
