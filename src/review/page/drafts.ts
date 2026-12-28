/**
 * The comments that a person writes and has not added yet. A draft keeps the
 * variation and the element that it is about, whatever the preview shows
 * meanwhile. Drafts are in the storage of the tab, so they outlive a reload, and
 * they count as unknown data when they come back.
 */
import { isRecord } from "../../host/values";
import { describePin, LONGEST_COMMENT, type PageComment } from "./marks";
import { isLost, type PreviewVersion } from "./version";

/** What the page keeps of a picked element. */
export interface DraftElement {
  /** The selector and the tag. */
  path: string;
  name: string;
  text: string;
  /**
   * `PreviewVersion.id` of the preview that the person picked it in. In another
   * version the element is lost, because its selector can find another one.
   * Then nobody can add the draft until the person picks the element again or
   * says that it is about none. Null for one that is lost in every version.
   */
  version: string | null;
}

/** A draft has a text or an element. Without both there is no draft. */
export interface Draft {
  text: string;
  /** Such as "outline/phone/dark". Null when there was no preview. */
  variation: string | null;
  element: DraftElement | null;
}

/** `shown` is the variation on the screen. A new draft is about that one. */
export function writeDraft(
  draft: Draft | null,
  text: string,
  shown: string | null,
): Draft | null {
  if (text === "" && !draft?.element) return null;
  const variation = draft?.variation ?? shown;
  return { element: null, ...draft, text, variation };
}

/** The element is in the preview on the screen, so the draft moves there. */
export const pickElement = (
  draft: Draft | null,
  { path, name, text }: Pick<DraftElement, "path" | "name" | "text">,
  shown: string | null,
  { id }: PreviewVersion,
): Draft => ({
  text: draft?.text ?? "",
  variation: shown,
  element: { path, name, text, version: id },
});

export const forgetElement = ({ text, variation }: Draft): Draft | null =>
  text === "" ? null : { text, variation, element: null };

/**
 * The element belongs to the other variation, so it does not come along. The
 * question about a lost one does.
 */
export const moveDraft = (
  draft: Draft,
  shown: string,
  version: PreviewVersion,
): Draft | null =>
  draft.element && isLost(draft, version)
    ? {
        ...{ text: draft.text, variation: shown },
        element: { ...draft.element, version: null },
      }
    : forgetElement({ ...draft, variation: shown });

/** The variation of the draft when it is not the one on the screen, or null. */
export const placeElsewhere = (
  draft: Draft | null,
  shown: string | null,
): string | null =>
  draft && draft.variation !== shown ? draft.variation : null;

/** Null without a text, and while the element is lost. */
export function commentOf(
  draft: Draft,
  version: PreviewVersion,
): PageComment | null {
  const { text, variation, element } = draft;
  const words = text.trim();
  if (!words || isLost(draft, version)) return null;
  return {
    text: element ? `${describePin(element)}: ${words}` : words,
    ...(variation !== null && { variation }),
    ...(element && {
      pin: { path: element.path, name: element.name, version: version.id },
    }),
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

export const formatDrafts = (drafts: Drafts): string =>
  JSON.stringify([...drafts]);

const LONGEST_NAME = 5000;
const isShort = (value: unknown): value is string =>
  typeof value === "string" && value.length <= LONGEST_NAME;

export function readDrafts(stored: string | null): Drafts {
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
      const [story, value]: unknown[] = entry;
      const draft = readDraft(value);
      return isShort(story) && draft ? [[story, draft]] : [];
    }),
  );
}

function readDraft(value: unknown): Draft | null {
  if (!isRecord(value)) return null;
  const { text, variation, element } = value;
  if (typeof text !== "string" || text.length > LONGEST_COMMENT) return null;
  if (variation !== null && !isShort(variation)) return null;
  const read = readElement(element);
  return text === "" && !read ? null : { text, variation, element: read };
}

function readElement(value: unknown): DraftElement | null {
  const { path, name, text, version } = isRecord(value) ? value : {};
  return isShort(path) && isShort(name) && typeof text === "string"
    ? {
        ...{ path, name, text },
        version: typeof version === "string" ? version : null,
      }
    : null;
}
