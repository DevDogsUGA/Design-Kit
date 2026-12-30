/**
 * Waits until the dev builder serves the new bytes of an edited file, or
 * restarts Storybook when nothing shows that it does.
 *
 * Two answers of the builder that agree are no proof, because a plugin can give
 * the old text to both. So this keeps what the builder answered for the code of
 * before, and an edit has arrived only when the answer is another one.
 */
import { extname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  fileAtAddress,
  fromRoot,
  isScript,
  pathKey,
  type PreviewFiles,
  readBytes,
} from "./preview-files";
import { isSameCode } from "./same-code";

const LOOK_MS = 25;
/** The longest time between two answers from a new address. */
const FRESH_MS = 800;
/**
 * How long an answer has to stay after several edits at once, because it can be
 * about one of the earlier ones.
 */
const QUIET_MS = 1000;
/** Requests at the same time for the answers of before an edit. */
const LEARNERS = 6;
const FRESH_PARAM = "__design_kit_check";
const SOURCE_MAP_TAIL =
  /\r?\n?\/\/# sourceMappingURL=data:application\/json;(?:charset=[\w-]+;)?base64,[\w+/=]+\s*$/;

/** Null means the builder did not answer. A status means it answered with an error. */
export type BuilderAnswer = string | { status: number } | null;
type Answer = Exclude<BuilderAnswer, null>;
type Sources = ReadonlyMap<string, Buffer | null>;

/** What the builder answered for an address while its files had these bytes. */
interface Confirmed {
  answer: Answer;
  /** Null when the answer can be of older bytes. */
  sources: Sources | null;
  /** False when a new address gives another answer for the same bytes. */
  isComparable: boolean;
}

interface AddressState {
  confirmed: Confirmed | null;
  /** What the files had when a preview first asked for the address. */
  noted: Sources;
  learning: Promise<void> | null;
  /** What the files had since the confirmed answer. */
  versions: { last: Sources | null; hasEmpty: boolean; count: number };
}

/** What one wait knows about one address. */
interface Look {
  served: string | null;
  /** When the served answer began to be this one. */
  since: number;
  /** How many looks in a row gave it. */
  count: number;
  fresh: { query: string; body: Answer; served: string; at: number } | null;
  pauseMs: number;
}

type Verdict = "current" | "waiting" | "unclear";

export interface SettlerOptions {
  root: string;
  files: PreviewFiles;
  ask: (address: string) => Promise<BuilderAnswer>;
  waitMs: number;
  /** A file can have changed after the builder read it for an import. */
  canBeOlder: (file: string) => boolean;
  isRestarting: () => boolean;
  onRestart: (reason: string) => void;
}

export interface Settler {
  /** Remembers the answer for a new address, for the edits that come later. */
  learn: (address: string) => void;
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
  canBeOlder,
  isRestarting,
  onRestart,
}: SettlerOptions): Settler {
  /** Deduplicates concurrent requests to the same address. */
  const inFlight = new Map<string, Promise<BuilderAnswer>>();
  /** Last confirmed disk bytes for each file. */
  const confirmedBytes = new Map<string, Buffer | null>();
  const states = new Map<string, AddressState>();
  /** Active settle loop per file, so a newer edit cancels the older one. */
  const settling = new Map<
    string,
    {
      controller: AbortController;
      done: Promise<void>;
      bytes: Buffer | null;
    }
  >();
  let freshCounter = 0;

  /**
   * Some transforms match the name at the very end of the address. Vite decodes
   * the query in its answer, so a name that needs encoding gives only its
   * extension.
   */
  function nextQuery(address: string): string {
    const name = address.split("?")[0]?.split("/").at(-1) ?? "";
    const end = /^[\w.-]+$/.test(name) ? `-${name}` : extname(name);
    return `${FRESH_PARAM}=${(freshCounter += 1)}${end}`;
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

  function stateOf(address: string): AddressState {
    let state = states.get(address);
    if (state === undefined) {
      state = {
        ...{ confirmed: null, learning: null, noted: readSources(address) },
        versions: { last: null, hasEmpty: false, count: 0 },
      };
      states.set(address, state);
    }
    return state;
  }

  const readSources = (address: string): Sources =>
    new Map(
      files.sourcesOf(address).map((file) => [pathKey(file), readBytes(file)]),
    );

  /** Counts each file that has other bytes than at the last look. */
  function countVersions(state: AddressState, sources: Sources) {
    const { versions, confirmed } = state;
    const last = versions.last ?? confirmed?.sources ?? null;
    versions.last = sources;
    for (const [key, bytes] of sources) {
      if (last?.has(key) && sameBytes(last.get(key) ?? null, bytes)) continue;
      // Without the bytes of before, only the edit of now is known.
      if (last === null && versions.count > 0) continue;
      versions.count += 1;
      if (bytes?.length === 0) versions.hasEmpty = true;
    }
  }

  /** The answer itself shows the text of the file on the disk. */
  function isOwnText(file: string, answer: Answer, bytes: Buffer | null) {
    if (typeof answer !== "string" || bytes === null) return false;
    const text = bytes.toString("utf8");
    // Vite writes the text of the disk into the map also when a plugin gives old
    // code without a map. Compilers of scripts and of MDX give a map.
    const hasMap = isScript(file) || file.endsWith(".mdx");
    return answer === text || (hasMap && sourceIn(answer) === text);
  }

  // ---- The answers of before an edit

  const waiting: (() => void)[] = [];
  let learners = 0;
  async function takeTurn<T>(work: () => Promise<T>): Promise<T> {
    if (learners >= LEARNERS)
      await new Promise<void>((resolve) => waiting.push(resolve));
    learners += 1;
    try {
      return await work();
    } finally {
      learners -= 1;
      waiting.shift()?.();
    }
  }

  async function learnOnce(address: string, state: AddressState) {
    const file = fileAtAddress(root, address);
    if (file === null || isRestarting()) return;
    // After an edit, the answer can be of before it.
    const sources = state.noted;
    const isEdited = () =>
      state.confirmed !== null || !areSame(readSources(address), sources);
    if (isEdited()) return;
    const served = await askOnce(address);
    if (served === null || isEdited()) return;
    if (isOwnText(file, served, readBytes(file))) {
      state.confirmed = { answer: served, sources, isComparable: true };
      return;
    }
    const query = nextQuery(address);
    const fresh = await askOnce(withQuery(address, query));
    if (fresh === null || isEdited()) return;
    const isComparable = isSameAnswer(served, fresh, query);
    const isOlder =
      !isComparable &&
      files.sourcesOf(address).some((source) => canBeOlder(source));
    state.confirmed = isOlder
      ? // The new address has the new text, so the other answer is an old one.
        { answer: served, sources: null, isComparable: true }
      : { answer: served, sources, isComparable };
  }

  function learnAt(address: string): Promise<void> {
    const state = stateOf(address);
    if (state.confirmed !== null) return Promise.resolve();
    state.learning ??= takeTurn(() => learnOnce(address, state)).finally(() => {
      state.learning = null;
    });
    return state.learning;
  }

  async function verify(file: string): Promise<boolean> {
    const checks = await Promise.all(
      files.addressesOf(file).map(async (address) => {
        await learnAt(address);
        const sources = stateOf(address).confirmed?.sources;
        return sources != null && areSame(sources, readSources(address));
      }),
    );
    return checks.every(Boolean);
  }

  // ---- The answers after an edit

  function hasChangedBytes(file: string): boolean {
    const key = pathKey(file);
    const bytes = readBytes(file);
    const before = confirmedBytes.has(key)
      ? (confirmedBytes.get(key) ?? null)
      : files.firstBytesOf(file);
    if (sameBytes(bytes, before)) return false;
    // An edit of another sheet can have brought the new bytes of this one.
    const addresses = files.addressesOf(file);
    return !(
      addresses.length > 0 &&
      addresses.every((address) => {
        const known = states.get(address)?.confirmed?.sources?.get(key);
        return known !== undefined && sameBytes(known, bytes);
      })
    );
  }

  /** The answer of a new address, which Vite reads from the disk. */
  async function askFresh(
    address: string,
    served: string,
    look: Look,
  ): Promise<{ query: string; body: Answer } | null> {
    const { fresh } = look;
    if (
      fresh !== null &&
      fresh.served === served &&
      Date.now() - fresh.at < look.pauseMs
    )
      return fresh;
    if (fresh !== null && fresh.served === served)
      look.pauseMs = Math.min(look.pauseMs * 2, FRESH_MS);
    const query = nextQuery(address);
    const at = Date.now();
    const body = await askOnce(withQuery(address, query));
    if (body === null) return null;
    look.fresh = { query, body, served, at };
    return look.fresh;
  }

  async function checkAddress(
    file: string,
    address: string,
    look: Look,
    signal: AbortSignal,
  ): Promise<Verdict> {
    const state = stateOf(address);
    const sources = readSources(address);
    countVersions(state, sources);
    const served = await askOnce(address);
    if (signal.aborted || served === null) return "waiting";
    const text = textOf(served);
    if (look.served !== text)
      Object.assign(look, { served: text, since: Date.now(), count: 0 });
    look.count += 1;

    const { confirmed, versions } = state;
    const own = fileAtAddress(root, address) ?? file;
    function confirm(isComparable = confirmed?.isComparable ?? true): Verdict {
      if (served === null || !areSame(readSources(address), sources))
        return "waiting";
      state.confirmed = { answer: served, sources, isComparable };
      state.versions = { last: null, hasEmpty: false, count: 0 };
      return "current";
    }
    if (isOwnText(own, served, readBytes(own))) return confirm();

    const isQuiet = versions.count < 2 || Date.now() - look.since >= QUIET_MS;
    const isOld = confirmed !== null && text === textOf(confirmed.answer);
    const isUnchanged =
      confirmed?.sources != null && areSame(confirmed.sources, sources);
    if (confirmed !== null && !confirmed.isComparable) {
      if (isOld) {
        const canStay = isUnchanged || isSameSources(confirmed, sources, own);
        return canStay && isQuiet ? confirm() : "waiting";
      }
      // Nothing else tells the answer for an earlier edit from the last one.
      if (versions.count - Number(versions.hasEmpty) > 1) return "unclear";
      return look.count > 1 && isQuiet ? confirm() : "waiting";
    }
    if (
      isOld &&
      typeof served === "string" &&
      !isUnchanged &&
      !isSameSources(confirmed, sources, own)
    ) {
      const target = addressIn(root, served, address, own);
      if (target === null) return "waiting";
      // The browser asks for the file itself at that address.
      if (states.has(target)) return confirm();
      const answer = await askOnce(target);
      if (answer !== null && isOwnText(own, answer, readBytes(own)))
        return confirm();
      return "waiting";
    }
    const fresh = await askFresh(address, text, look);
    if (signal.aborted || fresh === null) return "waiting";
    if (typeof served === "object") {
      // The normal address must show the error too. A failed probe alone cannot
      // tell us whether the normal address still serves old code. An error is
      // no old code, so it needs no other answer from before.
      const isError = served.status === 404 || served.status === 500;
      return isError && isSameAnswer(served, fresh.body, fresh.query)
        ? confirm()
        : "waiting";
    }
    // Without an answer from before, nobody knows whether this one is new.
    if (confirmed === null) return "waiting";
    return isQuiet && isSameAnswer(served, fresh.body, fresh.query)
      ? confirm()
      : "waiting";
  }

  /** The files changed only where the code stays the same. */
  function isSameSources(
    confirmed: Confirmed | null,
    sources: Sources,
    own: string,
  ): boolean {
    const before = confirmed?.sources;
    if (before == null || before.size !== sources.size) return false;
    return [...sources].every(([key, bytes]) => {
      const old = before.get(key);
      if (old === undefined) return false;
      if (sameBytes(old, bytes)) return true;
      return (
        old !== null &&
        bytes !== null &&
        isSameCode(
          old.toString("utf8"),
          bytes.toString("utf8"),
          extname(key) || extname(own),
        )
      );
    });
  }

  async function settleFile(file: string, signal: AbortSignal): Promise<void> {
    const start = Date.now();
    const looks = new Map<string, Look>();
    const verdicts = new Map<string, Verdict>();
    while (!signal.aborted && !isRestarting()) {
      // Not only once. An event can come while the file is still empty, and no
      // other one follows it.
      const bytes = readBytes(file);
      const addresses = files.addressesOf(file);
      await Promise.all(
        addresses.map(async (address) => {
          let look = looks.get(address);
          if (look === undefined) {
            look = {
              ...{ served: null, since: start, count: 0 },
              ...{ fresh: null, pauseMs: LOOK_MS * 2 },
            };
            looks.set(address, look);
          }
          verdicts.set(
            address,
            await checkAddress(file, address, look, signal),
          );
        }),
      );
      if (signal.aborted || isRestarting()) return;
      const isUnclear = addresses.some(
        (address) => verdicts.get(address) === "unclear",
      );
      if (
        addresses.every((address) => verdicts.get(address) === "current") &&
        sameBytes(readBytes(file), bytes)
      ) {
        confirmedBytes.set(pathKey(file), bytes);
        return;
      }
      if (isUnclear || Date.now() - start > waitMs) {
        for (const address of addresses)
          if (verdicts.get(address) !== "current")
            console.log(describe(address, looks.get(address)));
        onRestart(`The builder keeps the old ${fromRoot(root, file)}.`);
        return;
      }
      await sleep(LOOK_MS, undefined, { signal }).catch(() => {});
    }
  }

  /** For the log, so that a restart that nobody expects explains itself. */
  function describe(address: string, look: Look | undefined): string {
    const before = states.get(address)?.confirmed;
    const { count, hasEmpty } = stateOf(address).versions;
    const parts = [
      `before ${sizeOf(before?.answer)}`,
      `now ${look?.served == null ? "no answer" : sizeOf(look.served)}`,
      `fresh ${sizeOf(look?.fresh?.body)}`,
      `comparable ${before?.isComparable ?? "unknown"}`,
      `versions ${count}${hasEmpty ? " with an empty one" : ""}`,
    ];
    return `The answers for ${address}: ${parts.join(", ")}.`;
  }

  return {
    learn: (address) => void learnAt(address),
    verify,
    hasChangedBytes,
    start(file) {
      const key = pathKey(file);
      const previous = settling.get(key);
      const bytes = readBytes(file);
      // The watcher can report one edit twice.
      if (previous && sameBytes(previous.bytes, bytes)) return;
      previous?.controller.abort();
      // An edit that leaves the bytes unchanged needs no wait or restart unless
      // an earlier edit on the same file was still settling.
      if (!previous && !hasChangedBytes(file)) return;
      // An edit can follow before the first look.
      for (const address of files.addressesOf(file))
        countVersions(stateOf(address), readSources(address));
      const controller = new AbortController();
      const done = settleFile(file, controller.signal).finally(() => {
        if (settling.get(key) === entry) settling.delete(key);
      });
      const entry = { controller, done, bytes };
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

function areSame(left: Sources, right: Sources): boolean {
  return (
    left.size === right.size &&
    [...left].every(([key, bytes]) => {
      const other = right.get(key);
      return other !== undefined && sameBytes(bytes, other);
    })
  );
}

function withQuery(address: string, query: string): string {
  return `${address}${address.includes("?") ? "&" : "?"}${query}`;
}

/** The answer without the times that a hot update writes into its imports. */
function textOf(answer: Answer): string {
  return typeof answer === "string"
    ? answer.replace(
        /([?&])t=\d{10,}(&?)/g,
        (_, before: string, after: string) => (after ? before : ""),
      )
    : `HTTP ${answer.status}`;
}

function isSameAnswer(served: Answer, fresh: Answer, query: string): boolean {
  if (typeof served === "object" || typeof fresh === "object")
    return (
      typeof served === "object" &&
      typeof fresh === "object" &&
      served.status === fresh.status
    );
  return normalizeServed(served, query) === normalizeServed(fresh, query);
}

function normalizeServed(text: string, query: string): string {
  return textOf(text.replace(SOURCE_MAP_TAIL, ""))
    .replaceAll(`?${query}&`, "?")
    .replaceAll(`&${query}`, "")
    .replaceAll(`?${query}`, "");
}

/**
 * The address of the file itself, when an answer has only that one and not the
 * code. That is so for `?url`, a worker, and an imported picture.
 */
function addressIn(
  root: string,
  answer: string,
  address: string,
  file: string,
): string | null {
  const isOnlyAddress =
    /^\s*export default "[^"\\]*";?\s*$/.test(
      answer.replace(SOURCE_MAP_TAIL, ""),
    ) ||
    (/[?&](?:url|worker|sharedworker)(?:[&=]|$)/.test(address) &&
      !/[?&]inline(?:[&=]|$)/.test(address));
  if (!isOnlyAddress) return null;
  for (const [, text = ""] of answer.matchAll(/"([^"\\]+)"/g))
    if (
      text.startsWith("/") &&
      text !== address &&
      fileAtAddress(root, text) === file
    )
      return text;
  return null;
}

const sizeOf = (answer: Answer | null | undefined): string =>
  answer == null
    ? "none"
    : typeof answer === "object"
      ? `HTTP ${answer.status}`
      : `${answer.length} characters ${SOURCE_MAP_TAIL.test(answer) ? "with" : "without"} a source map`;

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
