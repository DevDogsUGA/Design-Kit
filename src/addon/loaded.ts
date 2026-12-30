/**
 * Collects what the review server has to know about the previews: which files
 * they loaded, and what the watcher of the builder saw.
 */
import type { PageLoads } from "../review/frame-messages";
import type { PreviewReport } from "../review/preview-report";
import { fileAtAddress, type PreviewFiles } from "./preview-files";

type FileEvent = PreviewReport["events"][number];

export interface LoadedFiles {
  /** A page asked for this address. Nobody knows yet which page. */
  ask: (address: string) => void;
  /** A page says which story it shows, and what it has loaded. */
  name: (loads: PageLoads) => void;
  watch: (event: FileEvent) => void;
  report: (extensions: readonly string[]) => PreviewReport;
}

export function createLoadedFiles(
  root: string,
  files: Pick<PreviewFiles, "sourcesOf">,
): LoadedFiles {
  /** By address that has a file. Empty until a page names it. */
  const stories = new Map<string, Set<string>>();
  /** By kind and file, because a file can change a thousand times. */
  const events = new Map<string, FileEvent>();

  function storiesOf(address: string): Set<string> | null {
    // A hot update adds the time, and a page can add a hash.
    const known = stories.get(address);
    if (known) return known;
    if (fileAtAddress(root, address) === null) return null;
    const found = new Set<string>();
    stories.set(address, found);
    return found;
  }

  return {
    ask: (address) => void storiesOf(address),
    name({ story, addresses }) {
      for (const address of addresses) storiesOf(address)?.add(story);
    },
    watch(event) {
      const name = `${event.kind} ${event.file}`;
      // The newest one is the last.
      events.delete(name);
      events.set(name, event);
    },
    report(extensions) {
      const found = new Map<string, Set<string>>();
      const unnamed = new Set<string>();
      for (const [address, named] of stories)
        // A sheet has the text of every sheet that it imports.
        for (const file of files.sourcesOf(address)) {
          const known = found.get(file) ?? new Set();
          for (const story of named) known.add(story);
          found.set(file, known);
          if (named.size === 0) unnamed.add(file);
        }
      return {
        files: [...found].flatMap(([file, named]) => [
          ...(named.size > 0 ? [{ file, stories: [...named] }] : []),
          // Another page can have asked for it, and has not said so yet.
          ...(unnamed.has(file) ? [{ file, stories: null }] : []),
        ]),
        events: [...events.values()],
        extensions: [...extensions],
      };
    },
  };
}
