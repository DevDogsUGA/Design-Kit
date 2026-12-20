/**
 * Stands in for `next/link` in Storybook. The real module and vinext's shim both
 * read `process` when they load, and Storybook's dev server does not define it.
 *
 * Import nothing but React here. The preview page loads this file on its own.
 */
import type { ComponentProps, ReactElement } from "react";

type QueryValue = string | number | bigint | boolean | null | undefined;

/** The parts of a URL object that Next.js reads. `search` wins over `query`. */
export interface UrlObject {
  protocol?: string | null;
  slashes?: boolean | null;
  auth?: string | null;
  host?: string | null;
  hostname?: string | null;
  port?: string | number | null;
  pathname?: string | null;
  search?: string | null;
  query?: string | Record<string, QueryValue | readonly QueryValue[]> | null;
  hash?: string | null;
}

export interface LinkProps extends Omit<ComponentProps<"a">, "href"> {
  href: string | UrlObject;
  /** The URL to render when `href` is a route pattern such as `/users/[id]`. */
  as?: string | UrlObject;
  prefetch?: boolean | "auto" | "unstable_forceStale" | null;
  replace?: boolean;
  scroll?: boolean;
  shallow?: boolean;
  passHref?: boolean;
  legacyBehavior?: boolean;
  locale?: string | false;
  onNavigate?: (event: { preventDefault: () => void }) => void;
  unstable_dynamicOnHover?: boolean;
  transitionTypes?: string[] | string;
}

/** Renders a plain anchor, and drops the props that only Next.js reads. */
export default function Link({
  href,
  as,
  prefetch: _prefetch,
  replace: _replace,
  scroll: _scroll,
  shallow: _shallow,
  passHref: _passHref,
  legacyBehavior: _legacyBehavior,
  locale: _locale,
  onNavigate: _onNavigate,
  unstable_dynamicOnHover: _unstable_dynamicOnHover,
  transitionTypes: _transitionTypes,
  ...rest
}: LinkProps): ReactElement {
  return <a href={formatHref(as || href)} {...rest} />;
}

const SLASHED_PROTOCOLS = /https?|ftp|gopher|file/;

/** Follows `formatUrl` in Next.js, which vinext copies. */
function formatHref(href: string | UrlObject): string {
  if (typeof href === "string") return href;
  const pathname = (href.pathname ?? "").replace(/[?#]/g, encodeURIComponent);
  const search = withPrefix("?", href.search || formatQuery(href.query));
  const protocol = (href.protocol ?? "").replace(/[^:]$/, "$&:");
  const host = formatHost(href);
  const hasSlashes =
    href.slashes ||
    (host !== "" && (!protocol || SLASHED_PROTOCOLS.test(protocol)));
  return (
    protocol +
    (hasSlashes ? `//${host}${withPrefix("/", pathname)}` : host + pathname) +
    search.replace("#", "%23") +
    withPrefix("#", href.hash ?? "")
  );
}

/** `host` includes the port, so it wins over `hostname` and `port`. */
function formatHost({ auth, host, hostname, port }: UrlObject): string {
  if (!host && !hostname) return "";
  const login = auth ? `${encodeURIComponent(auth).replace(/%3A/i, ":")}@` : "";
  if (host) return login + host;
  // An IPv6 address needs brackets.
  const name = hostname!.includes(":") ? `[${hostname}]` : hostname!;
  return login + name + (port ? `:${port}` : "");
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
