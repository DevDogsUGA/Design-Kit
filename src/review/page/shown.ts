/**
 * `shown.json` next to `gate.json`. The command that puts the page together
 * writes it, and names in it which Storybook files it copied for each app. A
 * bundle can say anything about itself, so its own digests cannot tell that.
 * This file is safe to load in Node and in a browser.
 */
import { STORYBOOK_FOLDER } from "../../bundle/bundle-file";
import { isRecord } from "../../host/values";

export const SHOWN_FILE_NAME = "shown.json";
/** Characters of the whole file. */
export const LONGEST_SHOWN = 1_000_000;

/** The SHA-256 of the copied Storybook files, by the id of the app. */
export type ShownDigests = ReadonlyMap<string, string>;

/**
 * The folder of the copied Storybook files in the folder of an app. A browser
 * keeps a file for a while, and files such as `/logo.png` have the same name in
 * each build. So each version has an address of its own.
 */
export const shownFolder = (digest: string | null): string =>
  digest === null
    ? STORYBOOK_FOLDER
    : `${STORYBOOK_FOLDER}-${digest.slice(0, 16)}`;

const HASH = /^[0-9a-f]{64}$/;

export const formatShown = (digests: ShownDigests): string =>
  `${JSON.stringify({
    apps: Object.fromEntries(
      [...digests].map(([id, shownDigest]) => [id, { shownDigest }]),
    ),
  })}\n`;

/** Leaves out each app without a digest that it can read. */
export function readShown(text: string): ShownDigests {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return new Map();
  }
  const apps = isRecord(value) && isRecord(value.apps) ? value.apps : {};
  return new Map(
    Object.entries(apps).flatMap(([id, app]): [string, string][] =>
      isRecord(app) &&
      typeof app.shownDigest === "string" &&
      HASH.test(app.shownDigest)
        ? [[id, app.shownDigest]]
        : [],
    ),
  );
}
