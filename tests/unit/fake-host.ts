/** A `fetch` for tests of the Git hosts. It keeps every request that it gets. */
import { expect } from "vitest";
import { HostError, type HostProblem } from "../../src/host/types";

export interface FakeRequest {
  method: string;
  /** With the query, and without the host. */
  path: string;
  body: unknown;
  headers: Headers;
}

export interface FakeAnswer {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export function fakeFetch(
  answer: (request: FakeRequest, count: number) => FakeAnswer,
) {
  const requests: FakeRequest[] = [];
  const send: typeof fetch = async function (this: unknown, input, init) {
    // A browser throws "Illegal invocation" for any other `this`.
    if (this !== undefined && this !== globalThis)
      throw new TypeError("Illegal invocation");
    const { host, pathname, search } = new URL(String(input));
    const request: FakeRequest = {
      method: init?.method ?? "GET",
      path: `${host === "api.github.com" ? "" : host}${pathname}${search}`,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      headers: new Headers(init?.headers),
    };
    requests.push(request);
    const { status = 200, body, headers } = answer(request, requests.length);
    return new Response(
      body === undefined
        ? null
        : typeof body === "string"
          ? body
          : JSON.stringify(body),
      { status, ...(headers && { headers }) },
    );
  };
  return { fetch: send, requests };
}

/** The error of a call that has to fail. */
export async function failureOf(job: Promise<unknown>): Promise<HostError> {
  const error = await job.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (!(error instanceof HostError))
    throw new Error(`No HostError, but ${String(error)}`);
  return error;
}

export async function expectProblem(
  job: Promise<unknown>,
  problem: Partial<HostProblem>,
): Promise<void> {
  expect((await failureOf(job)).problem).toMatchObject(problem);
}
