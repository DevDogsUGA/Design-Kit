/**
 * The comments that a person writes and has not added yet. A draft keeps the
 * variation and the element that it is about, whatever the preview shows
 * meanwhile. Drafts are in the storage of the tab, so they outlive a reload, and
 * they count as unknown data when they come back.
 */
import { isRecord } from "../../host/values";
import {
  describePin,
  LONGEST_COMMENT,
  type PageComment,
  type VersionOf,
} from "./marks";

/** What the page keeps of a picked element. */
export interface DraftElement {
  /** The selector and the tag. */
  path: string;
  name: string;
  text: string;
}

/**
 * A draft has a text, an element, or an open question about a lost one. Without
 * all of them there is no draft.
 */
export interface Draft {
  text: string;
  /** Such as "outline/phone/dark". Null when there was no preview. */
  variation: string | null;
  element: DraftElement | null;
  /**
   * The element in words, when the person picked it in other previews. Its
   * selector can lead to another element by now. Nobody can add the draft until
   * the person picks the element again or says that it is about none.
   */
  lost?: string;
}

/** `shown` is the variation on the screen. A new draft is about that one. */
export function writeDraft(
  draft: Draft | null,
  text: string,
  shown: string | null,
): Draft | null {
  if (text === "" && !draft?.element && draft?.lost === undefined) return null;
  const variation = draft?.variation ?? shown;
  return { element: null, ...draft, text, variation };
}

/** The element is in the preview on the screen, so the draft moves there. */
export const pickElement = (
  draft: Draft | null,
  { path, name, text }: DraftElement,
  shown: string | null,
): Draft => ({
  text: draft?.text ?? "",
  variation: shown,
  element: { path, name, text },
});

export const forgetElement = ({ text, variation }: Draft): Draft | null =>
  text === "" ? null : { text, variation, element: null };

/**
 * The element belongs to the other variation, so it does not come along. The
 * question about a lost one does.
 */
export const moveDraft = (draft: Draft, shown: string): Draft | null =>
  draft.lost === undefined
    ? forgetElement({ ...draft, variation: shown })
    : { ...draft, variation: shown };

/** The variation of the draft when it is not the one on the screen, or null. */
export const placeElsewhere = (
  draft: Draft | null,
  shown: string | null,
): string | null =>
  draft && draft.variation !== shown ? draft.variation : null;

/** Null without a text, and while nobody knows what it is about. */
export function commentOf({
  text,
  variation,
  element,
  lost,
}: Draft): PageComment | null {
  const words = text.trim();
  if (!words || lost !== undefined) return null;
  return {
    text: element ? `${describePin(element)}: ${words}` : words,
    ...(variation !== null && { variation }),
    ...(element && { pin: { path: element.path, name: element.name } }),
  };
}

// ---- Storage

/** By the key of the item. */
export type Drafts = ReadonlyMap<string, Draft>;

/** The drafts of the page. They outlive the panel of their item. */
export interface DraftStore {
  get: (story: string) => Draft | null;
  /** Null removes the draft. */
  set: (story: string, draft: Draft | null) => void;
}

export const formatDrafts = (drafts: Drafts, versionOf: VersionOf): string =>
  JSON.stringify(
    [...drafts].map(([story, draft]) => [story, draft, versionOf(story)]),
  );

const LONGEST_NAME = 5000;
const isShort = (value: unknown): value is string =>
  typeof value === "string" && value.length <= LONGEST_NAME;

export function readDrafts(
  stored: string | null,
  versionOf: VersionOf,
): Drafts {
  let entries: unknown;
  try {
    entries = JSON.parse(stored ?? "[]");
  } catch {
    return new Map();
  }
  if (!Array.isArray(entries)) return new Map();
  return new Map(
    entries.flatMap((entry: unknown): [string, Draft][] => {
      if (!Array.isArray(entry)) return [];
      const [story, value, version]: unknown[] = entry;
      if (!isShort(story)) return [];
      const read = readDraft(value);
      const draft =
        read?.element && version !== versionOf(story)
          ? loseElement(read, read.element)
          : read;
      return draft ? [[story, draft]] : [];
    }),
  );
}

function loseElement(draft: Draft, element: DraftElement): Draft | null {
  const rest = forgetElement(draft);
  return rest && { ...rest, lost: describePin(element) };
}

function readDraft(value: unknown): Draft | null {
  if (!isRecord(value)) return null;
  const { text, variation, element, lost } = value;
  if (typeof text !== "string" || text.length > LONGEST_COMMENT) return null;
  if (variation !== null && !isShort(variation)) return null;
  const { path, name, text: words } = isRecord(element) ? element : {};
  const read =
    isShort(path) && isShort(name) && typeof words === "string"
      ? { path, name, text: words }
      : null;
  if (text === "" && !read && !isShort(lost)) return null;
  return {
    ...{ text, variation, element: read },
    ...(!read && isShort(lost) && { lost }),
  };
}
