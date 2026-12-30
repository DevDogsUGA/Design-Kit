/**
 * Waits until the dev builder serves the new bytes of an edited file, or
 * restarts Storybook when the builder keeps serving old code.
 */
import { setTimeout as sleep } from "node:timers/promises";
import {
  fromRoot,
  isScript,
  pathKey,
  type PreviewFiles,
  readBytes,
} from "./preview-files";

const LOOK_MS = 25;
const FRESH_PARAM = "__design_kit_check";
const SOURCE_MAP_TAIL =
  /\r?\n?\/\/# sourceMappingURL=data:application\/json;(?:charset=[\w-]+;)?base64,[\w+/=]+\s*$/;

/** Null means the builder did not answer. A status means it answered with an error. */
export type BuilderAnswer = string | { status: number } | null;

export interface SettlerOptions {
  root: string;
  files: PreviewFiles;
  ask: (address: string) => Promise<BuilderAnswer>;
  waitMs: number;
  isRestarting: () => boolean;
  onRestart: (reason: string) => void;
}

export interface Settler {
  /**
   * Checks whether the builder serves the current disk content for a file that
   * may have been pre-transformed before its first preview request.
   */
  verify: (file: string) => Promise<boolean>;
  /** True when the bytes on disk differ from the last confirmed bytes. */
  hasChangedBytes: (file: string) => boolean;
  /** Starts waiting for `file` to settle, cancelling any older settle for it. */
  start: (file: string) => void;
  /** Waits until all active settle loops finish. */
  waitAll: () => Promise<void>;
  /** Stops all active settle loops when Storybook restarts. */
  abortAll: () => void;
}

export function createSettler({
  root,
  files,
  ask,
  waitMs,
  isRestarting,
  onRestart,
}: SettlerOptions): Settler {
  /** Deduplicates concurrent requests to the same address. */
  const inFlight = new Map<string, Promise<BuilderAnswer>>();
  /** Last confirmed disk bytes for each file. */
  const confirmedBytes = new Map<string, Buffer | null>();
  /** Active settle loop per file, so a newer edit cancels the older one. */
  const settling = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();
  /** Deduplicates concurrent verify calls for the same file. */
  const verifying = new Map<string, Promise<boolean>>();
  let freshCounter = 0;

  function nextQuery(address: string): string {
    const name = address.split("?")[0]?.split("/").at(-1) ?? "";
    // Some transforms match the extension at the very end of the address.
    return `${FRESH_PARAM}=${(freshCounter += 1)}-${encodeURIComponent(name)}`;
  }

  function askOnce(address: string): Promise<BuilderAnswer> {
    const running = inFlight.get(address);
    if (running) return running;
    const done = Promise.resolve()
      .then(() => ask(address))
      .catch(() => null)
      .finally(() => {
        if (inFlight.get(address) === done) inFlight.delete(address);
      });
    inFlight.set(address, done);
    return done;
  }

  function baselineBytesOf(file: string): Buffer | null {
    const key = pathKey(file);
    return (
      confirmedBytes.get(key) ??
      (confirmedBytes.has(key) ? null : files.firstBytesOf(file))
    );
  }

  function hasChangedBytes(file: string): boolean {
    const current = readBytes(file);
    const before = baselineBytesOf(file);
    return !sameBytes(current, before);
  }

  function verify(file: string): Promise<boolean> {
    const key = pathKey(file);
    const running = verifying.get(key);
    if (running) return running;
    const done = verifyOnce(file).finally(() => {
      if (verifying.get(key) === done) verifying.delete(key);
    });
    verifying.set(key, done);
    return done;
  }

  async function verifyOnce(file: string): Promise<boolean> {
    const bytes = readBytes(file);
    return checkAddresses(file, bytes, new Map());
  }

  async function checkAddresses(
    file: string,
    bytes: Buffer | null,
    freshChecks: Map<
      string,
      { query: string; body: Exclude<BuilderAnswer, null> }
    >,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const diskText = bytes?.toString("utf8");
    const checks = await Promise.all(
      files.addressesOf(file).map(async (address) => {
        const served = await askOnce(address);
        if (signal?.aborted || served === null) return false;
        if (
          typeof served === "string" &&
          isScript(file) &&
          (sourceIn(served) ?? served) === diskText
        )
          return true;
        let fresh = freshChecks.get(address);
        if (fresh === undefined) {
          const query = nextQuery(address);
          const body = await askOnce(withQuery(address, query));
          if (body === null) return false;
          fresh = { query, body };
          freshChecks.set(address, fresh);
        }
        if (typeof served === "string" && typeof fresh.body === "string")
          return (
            normalizeServed(served, fresh.query) ===
            normalizeServed(fresh.body, fresh.query)
          );
        // The normal address must show the error too. A failed probe alone
        // cannot tell us whether the normal address still serves old code.
        return (
          typeof served === "object" &&
          typeof fresh.body === "object" &&
          served.status === fresh.body.status &&
          (served.status === 404 || served.status === 500)
        );
      }),
    );
    return checks.every(Boolean) && sameBytes(readBytes(file), bytes);
  }

  async function settleFile(file: string, signal: AbortSignal): Promise<void> {
    const start = Date.now();
    const bytes = readBytes(file);
    const freshChecks = new Map<
      string,
      { query: string; body: Exclude<BuilderAnswer, null> }
    >();

    while (!signal.aborted && !isRestarting()) {
      const isCurrent = await checkAddresses(file, bytes, freshChecks, signal);
      if (signal.aborted || isRestarting()) return;
      if (isCurrent) {
        confirmedBytes.set(pathKey(file), bytes);
        return;
      }
      if (Date.now() - start > waitMs) {
        onRestart(`The builder keeps the old ${fromRoot(root, file)}.`);
        return;
      }
      await sleep(LOOK_MS, undefined, { signal }).catch(() => {});
    }
  }

  return {
    verify,
    hasChangedBytes,
    start(file) {
      const key = pathKey(file);
      const previous = settling.get(key);
      if (previous) previous.controller.abort();
      // An edit that leaves the bytes unchanged needs no wait or restart unless
      // an earlier edit on the same file was still settling.
      if (!previous && !hasChangedBytes(file)) return;
      const controller = new AbortController();
      const done = settleFile(file, controller.signal).finally(() => {
        if (settling.get(key) === entry) settling.delete(key);
      });
      const entry = { controller, done };
      settling.set(key, entry);
    },
    async waitAll() {
      while (settling.size > 0 && !isRestarting()) {
        await Promise.all([...settling.values()].map(({ done }) => done));
      }
    },
    abortAll() {
      for (const { controller } of settling.values()) controller.abort();
      settling.clear();
    },
  };
}

function sameBytes(left: Buffer | null, right: Buffer | null): boolean {
  return left === null || right === null ? left === right : left.equals(right);
}

function withQuery(address: string, query: string): string {
  return `${address}${address.includes("?") ? "&" : "?"}${query}`;
}

function stripSourceMap(text: string): string {
  return text.replace(SOURCE_MAP_TAIL, "");
}

function normalizeServed(text: string, query: string): string {
  return stripSourceMap(text)
    .replaceAll(`?${query}&`, "?")
    .replaceAll(`&${query}`, "")
    .replaceAll(`?${query}`, "");
}

/** The first source text in the map at the end of a script. */
export function sourceIn(script: string): string | null {
  const map =
    /\/\/# sourceMappingURL=data:application\/json;(?:charset=[\w-]+;)?base64,([\w+/=]+)\s*$/.exec(
      script,
    )?.[1];
  if (map === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(map, "base64").toString());
    const texts: unknown =
      typeof parsed === "object" &&
      parsed !== null &&
      "sourcesContent" in parsed
        ? parsed.sourcesContent
        : null;
    const first: unknown = Array.isArray(texts) ? texts[0] : null;
    return typeof first === "string" ? first : null;
  } catch {
    return null;
  }
}
