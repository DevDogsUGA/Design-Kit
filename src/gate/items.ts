/** Turns the review hashes of two commits into the plain data that `decide` takes. */
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DesignKitConfigError, readDesignKitConfig } from "../core/config";
import type { PackageSources } from "../review/package-sources";
import type { DecideItem, GateSettings } from "./decide";
import {
  compareItems,
  readReviewHashes,
  type ReviewHashes,
  type ReviewHashOptions,
} from "./hashes";

export interface DecideItems {
  items: DecideItem[];
  /** Whole sentences. They inform and hold nothing back. */
  notes: string[];
}

/** With what the items come from, for the list of their changed files. */
export interface ReadItems extends DecideItems {
  before: ReviewHashes;
  after: ReviewHashes;
}

export interface DecideItemsOptions extends Omit<ReviewHashOptions, "root"> {
  /** A checkout of the merge base, and one of the head. */
  base: string;
  head: string;
}

/**
 * Throws `DesignKitConfigError` when the head has no valid design-kit.json. A
 * base without one has no items, so every item of the head is new.
 */
export async function readDecideItems({
  base,
  head,
  app,
  installed,
}: DecideItemsOptions): Promise<ReadItems> {
  // Both commits often have the same text to say.
  const unread = new Set<string>();
  // The merge base is a commit of the default branch. With one value for both
  // commits, a pull request cannot take a file out of the comparison.
  const packageSources = readPackageSources(join(base, app));
  const options = {
    ...{ app, installed, packageSources },
    onNote: (note: string) => void unread.add(note),
  };
  const after = await readReviewHashes({ ...options, root: head });
  const before = await readBaseHashes({ ...options, root: base });
  if (!isDeepStrictEqual(readPackageSources(join(head, app)), packageSources))
    unread.add(
      "The pull request changes review.packageSources in design-kit.json. The check uses the value of the default branch, so the new one starts after the merge.",
    );
  const { items, notes } = listDecideItems(before ?? {}, after);
  return {
    items,
    notes: [
      ...(before === null
        ? [
            "The default branch has no valid design-kit.json, so every component counts as new.",
          ]
        : []),
      ...unread,
      ...notes,
    ],
    before: before ?? {},
    after,
  };
}

/**
 * Empty without a valid design-kit.json. Then each package counts as a whole. A
 * package with an empty map is left out, because the map says nothing about it.
 */
function readPackageSources(appDir: string): PackageSources {
  try {
    const { review } = readDesignKitConfig(appDir);
    return Object.fromEntries(
      Object.entries(review?.packageSources ?? {}).filter(
        ([, sources]) => Object.keys(sources).length > 0,
      ),
    );
  } catch (error) {
    if (!(error instanceof DesignKitConfigError)) throw error;
    return {};
  }
}

/** Null when the commit has no valid design-kit.json. */
export async function readBaseHashes(
  options: ReviewHashOptions,
): Promise<ReviewHashes | null> {
  try {
    return await readReviewHashes(options);
  } catch (error) {
    if (!(error instanceof DesignKitConfigError)) throw error;
    return null;
  }
}

export function listDecideItems(
  base: ReviewHashes,
  head: ReviewHashes,
): DecideItems {
  /** The items by reason, because one package can be the reason for all. */
  const unchecked = new Map<string, string[]>();
  const onlyStories: string[] = [];
  const items = Object.entries(compareItems(base, head)).map(
    ([story, state]): DecideItem => {
      const hash = Object.hasOwn(head, story) ? head[story] : undefined;
      if (hash === undefined) return { story, state: "removed" };
      if (state === "unchanged" || state === "removed") {
        if (hash.kind === "unknown" && hash.isOnlyStory)
          onlyStories.push(story);
        else if (hash.kind === "unknown")
          for (const reason of hash.reasons)
            unchecked.set(reason, [...(unchecked.get(reason) ?? []), story]);
        return { story, state };
      }
      if (hash.kind === "unknown")
        return { story, state: "unknown", reasons: hash.reasons };
      return {
        story,
        state: state === "added" ? "added" : "changed",
        hash: hash.hash,
      };
    },
  );
  const notes = [...unchecked].map(
    ([reason, stories]) =>
      `${reason}. The files of ${firstOf(stories)} did not change, so this needs no review.`,
  );
  if (onlyStories.length > 0)
    notes.push(
      `The check cannot read the type of the story ${firstOf(onlyStories)}. The story did not change, so nothing waits for it, but a change of the files behind it is not noticed.`,
    );
  return { items, notes };
}

const firstOf = ([first = "", ...others]: readonly string[]): string =>
  others.length > 0 ? `${first} and ${others.length} more` : first;

/**
 * `appDir` is the app in a checkout of the default branch, never of the head.
 * Without a valid config there, no author can approve.
 */
export function readGateSettings(appDir: string): GateSettings {
  try {
    const { review } = readDesignKitConfig(appDir);
    return { authorCanApprove: review?.authorCanApprove === true };
  } catch (error) {
    if (!(error instanceof DesignKitConfigError)) throw error;
    return { authorCanApprove: false };
  }
}
