/**
 * Stands in for `next/navigation` in Storybook. The real module and vinext's
 * shim both read `process` when they load, and Storybook's dev server does not
 * define it.
 *
 * Import nothing here. The preview page loads this file on its own. Each hook
 * returns the same object on every render, as Next.js does, so a component can
 * list the result as an effect dependency. Every story shares those objects, so
 * they are frozen.
 */

/** Search params that throw on every method that would change them. */
export class ReadonlyURLSearchParams extends URLSearchParams {
  override append(): never {
    throw readonlyError();
  }
  override delete(): never {
    throw readonlyError();
  }
  override set(): never {
    throw readonlyError();
  }
  override sort(): never {
    throw readonlyError();
  }
}

export interface AppRouterInstance {
  push: (href: string, options?: { scroll?: boolean }) => void;
  replace: (href: string, options?: { scroll?: boolean }) => void;
  refresh: () => void;
  back: () => void;
  forward: () => void;
  prefetch: (href: string, options?: unknown) => void;
}

const noop = () => {};
const router: AppRouterInstance = /* @__PURE__ */ Object.freeze({
  push: noop,
  replace: noop,
  refresh: noop,
  back: noop,
  forward: noop,
  prefetch: noop,
});
const searchParams = /* @__PURE__ */ Object.freeze(
  /* @__PURE__ */ new ReadonlyURLSearchParams(),
);
const params = /* @__PURE__ */ Object.freeze({});
// Next.js types the result as a mutable array, so the stub does too.
const segments = /* @__PURE__ */ Object.freeze<string[]>([]) as string[];

export function usePathname(): string {
  return "/";
}

export function useSearchParams(): ReadonlyURLSearchParams {
  return searchParams;
}

export function useParams<T = Record<string, string | string[]>>(): T {
  return params as T;
}

export function useRouter(): AppRouterInstance {
  return router;
}

export function useSelectedLayoutSegment(
  _parallelRouteKey?: string,
): string | null {
  return null;
}

export function useSelectedLayoutSegments(
  _parallelRouteKey?: string,
): string[] {
  return segments;
}

export function redirect(url: string, _type?: "push" | "replace"): never {
  throw navigationError(`redirect(${JSON.stringify(url)})`);
}

export function permanentRedirect(
  url: string,
  _type?: "push" | "replace",
): never {
  throw navigationError(`permanentRedirect(${JSON.stringify(url)})`);
}

export function notFound(): never {
  throw navigationError("notFound()");
}

function navigationError(call: string): Error {
  return new Error(
    `${call} from next/navigation does nothing in Storybook. Render the component without calling it.`,
  );
}

function readonlyError(): Error {
  return new Error("useSearchParams() returns read-only search params.");
}
