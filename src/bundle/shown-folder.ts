import { STORYBOOK_FOLDER } from "./bundle-file";

/**
 * The folder of the copied Storybook files in the folder of an app. A browser
 * keeps a file for a while, and files such as `/logo.png` have the same name in
 * each build. So each version has an address of its own.
 */
export const shownFolder = (digest: string | null): string =>
  digest === null
    ? STORYBOOK_FOLDER
    : `${STORYBOOK_FOLDER}-${digest.slice(0, 16)}`;
