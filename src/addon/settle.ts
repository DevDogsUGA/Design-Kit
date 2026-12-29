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
  readText,
} from "./preview-files";

const LOOK_MS = 25;
const FRESH_PARAM = "__design_kit_check";
const SOURCE_MAP_TAIL =
  /\r?\n?\/\/# sourceMappingURL=data:application\/json;(?:charset=[\w-]+;)?base64,[\w+/=]+\s*$/;

export interface SettlerOptions {
  root: string;
  files: PreviewFiles;
  ask: (address: string) => Promise<string | null>;
  waitMs: number;
  isRestarting: () => boolean;
  onRestart: (reason: string) => void;
}

export interface Settler {
  /** Fetches and stores the current served output of an address once. */
  prime: (file: string, address: string) => void;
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
  const inFlight = new Map<string, Promise<string | null>>();
  /** Last confirmed output from the builder for each address. */
  const lastServed = new Map<string, string>();
  /** Last confirmed disk bytes for each file. */
  const confirmedBytes = new Map<string, Buffer>();
  /** Active settle loop per file, so a newer edit cancels the older one. */
  const settling = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();
  /** Deduplicates concurrent verify calls for the same file. */
  const verifying = new Map<string, Promise<boolean>>();
  let freshCounter = 0;

  const nextQuery = () => `${FRESH_PARAM}=${(freshCounter += 1)}`;

  function askOnce(address: string): Promise<string | null> {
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
    return confirmedBytes.get(pathKey(file)) ?? files.firstBytesOf(file);
  }

  function hasChangedBytes(file: string): boolean {
    const current = readBytes(file);
    const before = baselineBytesOf(file);
    if (current === null || before === null) return true;
    return !current.equals(before);
  }

  function confirm(
    file: string,
    address: string,
    bytes: Buffer | null,
    served: string,
  ) {
    lastServed.set(address, served);
    if (bytes !== null) confirmedBytes.set(pathKey(file), bytes);
  }

  function prime(file: string, address: string) {
    const key = pathKey(file);
    if (isRestarting() || lastServed.has(address) || settling.has(key)) return;
    void askOnce(address).then((served) => {
      if (served !== null && !lastServed.has(address) && !settling.has(key))
        lastServed.set(address, served);
    });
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
    const [address] = files.addressesOf(file);
    if (address === undefined) return true;
    const served = await askOnce(address);
    if (served === null) return true;
    const diskText = readText(file);
    if (isScript(file) && diskText !== null) {
      if ((sourceIn(served) ?? served) === diskText) {
        lastServed.set(address, served);
        return true;
      }
    }
    const query = nextQuery();
    const fresh = await askOnce(withQuery(address, query));
    if (
      fresh !== null &&
      normalizeServed(served, query) === normalizeServed(fresh, query)
    ) {
      lastServed.set(address, served);
      return true;
    }
    // When the builder skips transforming a fresh-query non-script (such as
    // Vite's JSON plugin), fresh is raw disk text while served is ESM output.
    if (
      fresh === null ||
      (!isScript(file) &&
        diskText !== null &&
        stripSourceMap(fresh) === diskText &&
        stripSourceMap(served) !== diskText)
    ) {
      lastServed.set(address, served);
      return true;
    }
    return false;
  }

  async function settleFile(file: string, signal: AbortSignal): Promise<void> {
    const start = Date.now();
    const [address] = files.addressesOf(file);
    if (address === undefined) return;
    const diskBytes = readBytes(file);
    const diskText = diskBytes !== null ? diskBytes.toString("utf8") : null;
    const beforeBytes = baselineBytesOf(file);
    const beforeText =
      beforeBytes !== null ? beforeBytes.toString("utf8") : null;
    let baseline = lastServed.get(address);
    let freshCheck: { query: string; body: string | null } | undefined;

    while (!signal.aborted && !isRestarting()) {
      const served = await askOnce(address);
      if (signal.aborted || isRestarting()) return;
      // An error is about the new text, because the old one worked.
      if (served === null) return;
      if (
        isScript(file) &&
        diskText !== null &&
        (sourceIn(served) ?? served) === diskText
      ) {
        confirm(file, address, diskBytes, served);
        return;
      }
      if (freshCheck === undefined) {
        const query = nextQuery();
        const body = await askOnce(withQuery(address, query));
        if (signal.aborted || isRestarting()) return;
        freshCheck = { query, body };
      }
      if (
        freshCheck.body !== null &&
        normalizeServed(served, freshCheck.query) ===
          normalizeServed(freshCheck.body, freshCheck.query)
      ) {
        confirm(file, address, diskBytes, served);
        return;
      }
      const baselineMatchesRaw =
        baseline !== undefined &&
        beforeText !== null &&
        stripSourceMap(baseline) === beforeText;
      const freshSkippedTransform =
        freshCheck.body === null ||
        (!baselineMatchesRaw &&
          diskText !== null &&
          stripSourceMap(freshCheck.body) === diskText &&
          stripSourceMap(served) !== diskText);
      if (freshSkippedTransform) {
        if (baseline === undefined) {
          baseline = served;
          if (!lastServed.has(address)) lastServed.set(address, served);
        } else if (served !== baseline) {
          confirm(file, address, diskBytes, served);
          return;
        }
      }
      if (Date.now() - start > waitMs) {
        onRestart(`The builder keeps the old ${fromRoot(root, file)}.`);
        return;
      }
      await sleep(LOOK_MS, undefined, { signal }).catch(() => {});
    }
  }

  return {
    prime,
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
