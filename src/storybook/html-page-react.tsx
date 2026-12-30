import { type ReactElement, useLayoutEffect, useRef } from "react";
import { type HtmlPageSource, mountHtmlPage } from "./html-page";

/**
 * Shows a page that a server sends as HTML. A change of a prop mounts the page
 * again. Keep `globals` outside the function that renders the story, because a
 * new object is a change too.
 */
export function HtmlPage({
  html,
  css,
  script,
  globals,
}: HtmlPageSource): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (root.current)
      return mountHtmlPage(root.current, { html, css, script, globals });
  }, [html, css, script, globals]);
  return <div ref={root} />;
}
