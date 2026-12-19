/**
 * Stands in for `next/link` in Storybook. The real module and vinext's shim both
 * read `process` when they load, and Storybook's dev server does not define it.
 *
 * Import nothing but React here. The preview page loads this file on its own.
 */
import type { ComponentProps, ReactElement } from "react";

type QueryValue = string | number | bigint | boolean | null | undefined;

/** The parts of a Next.js URL object that name a page inside the app. */
export interface UrlObject {
  pathname?: string | null;
  query?: string | Record<string, QueryValue | readonly QueryValue[]> | null;
  hash?: string | null;
}

export interface LinkProps extends Omit<ComponentProps<"a">, "href"> {
  href: string | UrlObject;
  prefetch?: boolean | "auto" | "unstable_forceStale" | null;
  replace?: boolean;
  scroll?: boolean;
  shallow?: boolean;
  passHref?: boolean;
  legacyBehavior?: boolean;
  locale?: string | false;
  onNavigate?: (event: { preventDefault: () => void }) => void;
}

/** Renders a plain anchor, and drops the props that only Next.js reads. */
export default function Link({
  href,
  prefetch: _prefetch,
  replace: _replace,
  scroll: _scroll,
  shallow: _shallow,
  passHref: _passHref,
  legacyBehavior: _legacyBehavior,
  locale: _locale,
  onNavigate: _onNavigate,
  ...rest
}: LinkProps): ReactElement {
  return <a href={formatHref(href)} {...rest} />;
}

function formatHref(href: string | UrlObject): string {
  if (typeof href === "string") return href;
  const { pathname, query, hash } = href;
  return (
    (pathname ?? "") +
    withPrefix("?", formatQuery(query)) +
    withPrefix("#", hash ?? "")
  );
}

function formatQuery(query: UrlObject["query"]): string {
  if (typeof query === "string") return query;
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query ?? {})) {
    for (const item of Array.isArray(value) ? value : [value]) {
      // Next.js also writes an empty value for null and undefined.
      params.append(name, String(item ?? ""));
    }
  }
  return params.toString();
}

function withPrefix(prefix: string, text: string): string {
  return !text || text.startsWith(prefix) ? text : prefix + text;
}
