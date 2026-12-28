/** Requests to the API of a Git host, and one meaning for each way they fail. */
import {
  HostError,
  type HostProblem,
  invalid,
  type InvalidReason,
} from "./types";
import { isRecord } from "./values";

export interface HttpOptions {
  /** An argument, so that tests need no network. */
  fetch: typeof fetch;
  token?: string;
}

export type HttpMethod = "GET" | "POST" | "PUT";

export interface Answer {
  /** Null for an answer without a body. */
  value: unknown;
  headers: Headers;
  /**
   * Removes the token from a text of the host. GraphQL reports its errors with
   * status 200, so the caller has to use this for them. Cut the text after it.
   */
  clean: (text: string) => string;
}

export type Send = (
  method: HttpMethod,
  path: string,
  body?: Record<string, unknown>,
) => Promise<Answer>;

interface Api {
  /** The name of the host, for messages. */
  name: string;
  url: string;
  headers?: Record<string, string>;
  /** Finds the known reasons for a refused request. */
  reasonOf?: (status: number, text: string, path: string) => InvalidReason;
}

const TIMEOUT_MS = 30_000;
/** GitHub asks for this pause when it names no time. */
const DEFAULT_PAUSE_MS = 60_000;
const LONGEST_REASON = 300;

export function createSend(api: Api, options: HttpOptions): Send {
  // A browser refuses `options.fetch(...)`, because `this` is then not a window.
  const { fetch: request, token } = options;
  // The error of `fetch` for a wrong header has the token in it. An empty one is
  // most often a variable that is not set.
  if (token !== undefined && !/^[\x21-\x7e]+$/.test(token))
    throw new HostError(
      { kind: "unauthorized" },
      `The token for ${api.name} is empty, or has a character that no token has.`,
    );
  const clean = (text: string) =>
    token === undefined ? text : text.replaceAll(token, "[token]");

  return async (method, path, body) => {
    let response: Response;
    let text: string;
    try {
      response = await request(`${api.url}${path}`, {
        method,
        headers: {
          ...api.headers,
          ...(token !== undefined && { Authorization: `Bearer ${token}` }),
          ...(body && { "Content-Type": "application/json" }),
        },
        ...(body && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      text = await response.text();
    } catch {
      // The error can name the headers, so none of it goes on.
      throw new HostError(
        { kind: "network" },
        `${api.name} did not answer "${method} ${clean(path)}".`,
      );
    }
    const value = readJson(text);
    if (response.ok) {
      if (value === undefined)
        throw invalid(
          `${api.name} answered "${method} ${clean(path)}" without JSON.`,
        );
      return { value, headers: response.headers, clean };
    }
    // A cut before `clean` could leave the first part of a token.
    const reason = clean(describe(value)).slice(0, LONGEST_REASON);
    throw toError(
      response,
      reason,
      `${api.name} answered "${method} ${clean(path)}" with ${response.status}${reason && `: ${reason}`}`,
      api.reasonOf?.(response.status, reason, path) ?? "other",
    );
  };
}

/** Undefined for text that is no JSON. */
function readJson(text: string): unknown {
  if (text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The text of an error. GitHub has `message` and a list `errors`. GitLab has
 * `message`, which can be an object with lists, or `error`.
 */
function describe(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value))
    return value.map(describe).filter(Boolean).join(", ");
  if (!isRecord(value)) return "";
  const { message, error, errors } = value;
  if (message === undefined && error === undefined && errors === undefined)
    return Object.values(value).map(describe).filter(Boolean).join(", ");
  return [message, error, errors].map(describe).filter(Boolean).join(". ");
}

function toError(
  { status, headers }: Response,
  reason: string,
  message: string,
  invalidReason: InvalidReason,
): HostError {
  if (status === 429 || (status === 403 && isLimit(headers, reason)))
    return rateLimited(headers, message, status);
  const toProblem = (): HostProblem => {
    if (status === 401) return { kind: "unauthorized" };
    if (status === 403) return { kind: "forbidden" };
    if (status === 404 || status === 410) return { kind: "not-found" };
    if (status === 408 || status >= 500) return { kind: "network" };
    return { kind: "invalid", reason: invalidReason };
  };
  return new HostError(toProblem(), message, status);
}

/** GitHub uses 403 for a missing permission and for a limit. */
const isLimit = (headers: Headers, reason: string): boolean =>
  headers.get("x-ratelimit-remaining") === "0" ||
  headers.has("retry-after") ||
  /rate limit/i.test(reason);

export function rateLimited(
  headers: Headers,
  message: string,
  status: number,
): HostError {
  const retryAt = new Date(readRetryTime(headers)).toISOString();
  return new HostError({ kind: "rate-limited", retryAt }, message, status);
}

/**
 * `retry-after` has seconds. The other two have a Unix time, which only counts
 * when that limit is used up. The last one is from GitLab.
 * https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
 * https://docs.gitlab.com/administration/settings/user_and_ip_rate_limits/#response-headers
 */
function readRetryTime(headers: Headers): number {
  const read = (name: string) => {
    const value = headers.get(name);
    return value !== null && /^\d{1,11}$/.test(value) ? Number(value) : null;
  };
  const pause = read("retry-after");
  if (pause !== null) return Date.now() + pause * 1000;
  const reset =
    headers.get("x-ratelimit-remaining") === "0"
      ? read("x-ratelimit-reset")
      : read("ratelimit-reset");
  return reset === null ? Date.now() + DEFAULT_PAUSE_MS : reset * 1000;
}

const PAGE_SIZE = 100;
const LIST_TRIES = 4;

/**
 * Reads every page of a list. It fails as a whole when one page fails. When
 * someone deletes an entry between two pages, the first one of the next page
 * moves to a page that was read already. So a list with several pages counts
 * only after two readings in a row had the same entries.
 */
export async function listPages<T extends { id: string }>(
  send: Send,
  path: string,
  read: (value: unknown) => T[],
): Promise<T[]> {
  let before: string | null = null;
  for (let attempt = 1; attempt <= LIST_TRIES; attempt++) {
    const entries = await readPages(send, path, read);
    const ids = entries.map(({ id }) => id).join();
    if (entries.length < PAGE_SIZE || ids === before) return entries;
    before = ids;
  }
  throw invalid("The list changed during each reading. Try again.");
}

async function readPages<T>(
  send: Send,
  path: string,
  read: (value: unknown) => T[],
): Promise<T[]> {
  const entries: T[] = [];
  for (let page = 1; ; page++) {
    const { value } = await send(
      "GET",
      `${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE_SIZE}&page=${page}`,
    );
    const found = read(value);
    entries.push(...found);
    if (found.length < PAGE_SIZE) return entries;
  }
}
