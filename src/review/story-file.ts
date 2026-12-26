/** Which files belong together. Both the studio and the frame scripts load it. */

const withoutSuffix = (file: string) =>
  file.replace(/(\.stories)?\.[^./]+$/, "");

/**
 * True for the component of a story file. A component is next to its story and
 * has the same name. `file` can be longer, as a path on a dev server is.
 */
export const isComponentOf = (file: string, story: string): boolean =>
  !/\.stories\.[^./]+$/.test(file) &&
  `/${withoutSuffix(file)}`.endsWith(`/${withoutSuffix(story)}`);
