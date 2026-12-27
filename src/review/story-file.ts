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

/**
 * The path of a file in a stack of React, as Vite writes it. React names the file
 * of a server component "about://React/Server/file:///<path>".
 */
export function pathInStack(name: string, page: string): string {
  const file = /^about:\/\/React\/[^/]+\/(file:.*)$/s.exec(name)?.[1];
  const { pathname } = new URL(file ?? name, page);
  return (file === undefined ? "" : "/@fs") + decodeURIComponent(pathname);
}
