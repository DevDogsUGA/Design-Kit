import { plainText } from "../gate/decide";

/**
 * A name from a bundle for a message. GitHub reads a line of a log that starts
 * with "::", or has "##[" in it, as a command. The quotes stop the first one.
 */
export const shownName = (name: string): string =>
  JSON.stringify(plainText(name, 200).replaceAll("##[", "## ["));
