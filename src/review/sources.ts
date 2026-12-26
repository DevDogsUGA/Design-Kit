/** The app's files behind each item: what it uses, and a hash of each file. */
import type { DesignKitConfig } from "../core/config";
import type { ReviewItem } from "./items";

export interface ItemSources {
  /** As in `ApprovalFile.files`. */
  files: Record<string, string>;
  /** Ids of the nearest other items whose files this one imports. */
  uses: string[];
}

export interface SourceReader {
  /** By item id. Unchanged files come from a cache. */
  read: (items: readonly ReviewItem[]) => Promise<Record<string, ItemSources>>;
}

export function createSourceReader(_options: {
  appDir: string;
  config: DesignKitConfig;
}): SourceReader {
  return {
    read: (items) =>
      Promise.resolve(
        Object.fromEntries(
          items.map(({ id }) => [id, { files: {}, uses: [] }]),
        ),
      ),
  };
}
