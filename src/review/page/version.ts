/**
 * Which version of a preview a person looked at. A comment names its element with
 * a selector, and in another version the same selector can find another element.
 * So the page draws an element only in the version that the person picked it in.
 */
import { DEVICE_IDS } from "../project";
import type { Draft } from "./drafts";
import type { BundleState, PageItem } from "./items";
import type { PageComment } from "./marks";
import type { Pin } from "./preview";

export interface PreviewVersion {
  id: string;
  /** False when nobody can tell what the previews show. The page draws nothing. */
  isKnown: boolean;
}

/**
 * Another load of the page has another text, so an element that someone picked
 * in an unknown version stays usable only until a reload.
 */
const LOAD = Math.random().toString(36).slice(2);

const NO_VERSION: PreviewVersion = { id: `unknown ${LOAD}`, isKnown: false };

/** After the page found a newer build, any preview on it can be of that one. */
export const OUTDATED_VERSION: PreviewVersion = {
  id: `outdated ${LOAD}`,
  isKnown: false,
};

/**
 * Has everything that decides what the previews of the component show: the built
 * files, and what the page itself takes from `review.json` to open and size them.
 */
export function versionOf(
  { shown }: Pick<PageItem, "shown">,
  state: BundleState | undefined,
  shownDigest: string | undefined,
): PreviewVersion {
  if (!shown || !state || state.kind === "none" || shownDigest === undefined)
    return NO_VERSION;
  const { devices, colorSchemes } = state.bundle;
  const parts = [
    shownDigest,
    DEVICE_IDS.map((id) => [devices[id].width, devices[id].height]),
    colorSchemes,
    shown.kind,
    shown.stories.map(({ id }) => id),
  ];
  return { id: JSON.stringify(parts), isKnown: true };
}

/** True for a draft whose element the person has to pick again. */
export const isLost = (
  { element }: Pick<Draft, "element">,
  { id }: PreviewVersion,
): boolean => element !== null && element.version !== id;

/** What the page outlines in the preview on the screen. */
export function pinsOf({
  comments,
  draft,
  variation,
  version,
  isConfirmed,
}: {
  comments: readonly PageComment[];
  draft: Draft | null;
  /** The one on the screen. */
  variation: string | null;
  version: PreviewVersion;
  /**
   * The page has looked for a newer build since this preview rendered, and there
   * is none. Each preview loads its files anew, so one from before says nothing.
   */
  isConfirmed: boolean;
}): Pin[] {
  if (!isConfirmed || !version.isKnown) return [];
  const picked =
    draft && draft.variation === variation && !isLost(draft, version)
      ? draft.element
      : null;
  return [
    ...comments.flatMap(({ pin, variation: of }, index) =>
      pin && of === variation && pin.version === version.id
        ? [
            {
              ...{ id: String(index), label: String(index + 1) },
              ...{ path: pin.path, name: pin.name },
            },
          ]
        : [],
    ),
    ...(picked
      ? [
          {
            ...{ id: "picked", label: "New comment" },
            ...{ path: picked.path, name: picked.name },
          },
        ]
      : []),
  ];
}
