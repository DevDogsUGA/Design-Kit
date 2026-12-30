/** Proves each normal builder answer for specific versions of its input files. */
import { statSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  fromRoot,
  pathKey,
  type PreviewFiles,
  readBytes,
  stampOf,
} from "./preview-files";

const LOOK_MS = 25;
/** A Tailwind class took 113 ms to show in the fixture. */
const REPLY_MS = 1000;
const COMPARE = "__design_kit_check=1";
const MAP_TAIL =
  /(?:^|\r?\n)[ \t]*\/\/[#@] sourceMappingURL=[^\s"'`]+\s*$|\s*\/\*[#@] sourceMappingURL=[^*]*\*\/\s*$/;

/** Null means the builder gave no answer. */
export type BuilderAnswer = string | { status: number } | null;
type Answer = Exclude<BuilderAnswer, null>;
type FileEvent = "add" | "change" | "unlink";

interface FileVersion {
  stamp: string | undefined;
  bytes: Buffer | null;
  number: number;
  /** The watcher can report the same write that a disk read already found. */
  awaitsNotice: boolean;
  sawAdd: boolean;
}

interface Proof {
  files: Map<string, number>;
  answer: Answer;
  comparable: boolean;
}

interface Address {
  url: string;
  proof?: Proof;
  running?: Promise<void>;
}

export function createSettler({
  root,
  files,
  ask,
  waitMs,
  startedAt,
  isNew,
  isRestarting,
  onRestart,
}: {
  root: string;
  files: PreviewFiles;
  ask: (address: string, signal: AbortSignal) => Promise<BuilderAnswer>;
  waitMs: number;
  startedAt: number;
  isNew: (file: string) => boolean;
  isRestarting: () => boolean;
  onRestart: (
    reason: string,
    file?: string,
    related?: readonly string[],
  ) => void;
}) {
  const addresses = new Map<string, Address>();
  const versions = new Map<string, FileVersion>();
  const replyMs = Math.min(waitMs, REPLY_MS);

  function observe(file: string, event?: FileEvent): FileVersion {
    const key = pathKey(file);
    const stamp = stampOf(file);
    const bytes = readBytes(file);
    const before = versions.get(key);
    if (!before) {
      const fresh = isNew(file);
      const number = fresh
        ? event && event !== "add"
          ? 2
          : 1
        : Number(event !== undefined);
      const current = {
        stamp,
        bytes,
        number,
        awaitsNotice: fresh && event === undefined,
        sawAdd: event === "add",
      };
      versions.set(key, current);
      return current;
    }
    const differs = before.stamp !== stamp || !sameBytes(before.bytes, bytes);
    if (!differs && event === undefined) return before;
    const number = before.number + Number(differs || !before.awaitsNotice);
    const current = {
      stamp,
      bytes,
      number,
      awaitsNotice: event === undefined,
      sawAdd: before.sawAdd || event === "add",
    };
    versions.set(key, current);
    return current;
  }

  const inputs = (url: string): Map<string, number> =>
    new Map(files.sourcesOf(url).map((file) => [file, observe(file).number]));

  const count = (
    before: Map<string, number>,
    next: Map<string, number>,
  ): number => {
    let changed = 0;
    for (const [file, version] of before)
      changed += (next.get(file) ?? observe(file).number) - version;
    for (const [file, version] of next)
      if (!before.has(file)) changed += unchanged(file, version) ? 0 : Infinity;
    return changed;
  };

  const unchanged = (file: string, number: number) =>
    number === 0 &&
    (statSync(file, { throwIfNoEntry: false })?.ctimeMs ?? Infinity) <
      startedAt;
  const fromStart = (source: Map<string, number>) =>
    [...source].every(([file, number]) => unchanged(file, number));

  function newlyCreated(own: string, source: Map<string, number>): boolean {
    return (
      isNew(own) &&
      [...source].every(([file, number]) =>
        isNew(file)
          ? number === 1 &&
            versions.get(pathKey(file))?.sawAdd === true &&
            hasFirstContent(file)
          : unchanged(file, number),
      )
    );
  }

  async function answerAt(url: string, until: number): Promise<BuilderAnswer> {
    const signal = AbortSignal.timeout(Math.max(1, until - Date.now()));
    return ask(url, signal).catch(() => null);
  }

  async function compareBeforeEdit(
    url: string,
    answer: Answer,
    source: Map<string, number>,
    until: number,
  ) {
    const other = await answerAt(
      url + (url.includes("?") ? "&" : "?") + COMPARE,
      until,
    );
    return (
      other !== null &&
      count(source, inputs(url)) === 0 &&
      sameAnswer(answer, normalViteAddress(other))
    );
  }

  async function prove(state: Address) {
    const { url } = state;
    const own = files.sourcesOf(url)[0];
    if (own === undefined) return;
    const until = Date.now() + replyMs;
    const initial = state.proof === undefined;
    const first = inputs(url);
    while (!isRestarting()) {
      const before = state.proof;
      const source = inputs(url);
      const changed = before ? count(before.files, source) : Infinity;
      if (changed === 0) return;
      const answer = await answerAt(url, until);
      if (isRestarting()) return;
      const after = inputs(url);
      if (answer !== null && count(source, after) === 0) {
        if (
          initial &&
          count(first, source) === 0 &&
          (fromStart(source) || newlyCreated(own, source))
        ) {
          const comparable = await compareBeforeEdit(
            url,
            answer,
            source,
            until,
          );
          state.proof = { files: source, answer, comparable };
          if (count(source, inputs(url)) === 0) return;
          break;
        }
        // A raw answer can identify its own bytes without an older answer.
        const content = observe(own).bytes;
        if (source.size === 1 && isFileAnswer(url, answer, content)) {
          state.proof = {
            files: source,
            answer,
            comparable: before?.comparable ?? false,
          };
          return;
        }
        if (
          before?.comparable &&
          changed === 1 &&
          !sameAnswer(before.answer, answer)
        ) {
          state.proof = { files: source, answer, comparable: true };
          return;
        }
        // No other reply can prove several edits or an incomparable transform.
        if (before && (changed !== 1 || !before.comparable)) break;
        if (initial && !fromStart(source) && !isNew(own)) break;
      }
      if (Date.now() >= until) break;
      await sleep(LOOK_MS);
    }
    if (!isRestarting()) {
      const last = state.proof?.files;
      const changed = [...inputs(url)].flatMap(([file, number]) =>
        last
          ? last.get(file) === number
            ? []
            : [file]
          : unchanged(file, number)
            ? []
            : [file],
      );
      const file = changed.length === 1 ? changed[0] : undefined;
      onRestart(
        `The builder keeps the old ${fromRoot(root, file ?? own)}.`,
        file,
        changed.length > 0 ? changed : [own],
      );
    }
  }

  function start(state: Address) {
    state.running ??= prove(state).finally(() => {
      state.running = undefined;
    });
  }

  return {
    learn(url: string) {
      if (addresses.has(url)) return;
      const state: Address = { url };
      addresses.set(url, state);
      start(state);
    },
    notice(file: string, event: FileEvent) {
      observe(file, event);
      for (const url of files.addressesOf(file)) {
        const state = addresses.get(url);
        if (state) start(state);
      }
    },
    hasChanged(file: string) {
      const number = observe(file).number;
      return files.addressesOf(file).some((url) => {
        const proof = addresses.get(url)?.proof;
        if (proof === undefined) return false;
        const previous = proof.files.get(file);
        return previous === undefined
          ? !unchanged(file, number)
          : previous !== number;
      });
    },
    recheck() {
      for (const state of addresses.values())
        if (state.proof && count(state.proof.files, inputs(state.url)) !== 0)
          start(state);
    },
    async waitAll() {
      while (!isRestarting()) {
        const active = [...addresses.values()].flatMap(
          ({ running }) => running ?? [],
        );
        if (active.length === 0) return;
        await Promise.all(active);
      }
    },
  };
}

/** An add notice can arrive after a second write. A link can change ctime alone. */
function hasFirstContent(file: string): boolean {
  const found = statSync(file, { bigint: true, throwIfNoEntry: false });
  return (
    found !== undefined &&
    found.birthtimeNs !== 0n &&
    found.mtimeNs === found.birthtimeNs
  );
}

const sameBytes = (left: Buffer | null, right: Buffer | null): boolean =>
  left === null || right === null ? left === right : left.equals(right);

/** Vite puts the probe URL in its hot context and stylesheet ID. */
function normalViteAddress(answer: Answer): Answer {
  return typeof answer === "string"
    ? answer.replace(
        /((?:import\.meta\.hot = __vite__createHotContext\(|const __vite__id = )"[^"\r\n]*?)[?&]__design_kit_check=1(?=")/g,
        "$1",
      )
    : answer;
}

/** Remove source maps and hot update times before comparing code. */
function sameAnswer(first: Answer, second: Answer): boolean {
  if (typeof first !== "string" || typeof second !== "string")
    return (
      typeof first === "object" &&
      typeof second === "object" &&
      first.status === second.status
    );
  return clean(first) === clean(second);
}
function clean(text: string): string {
  return text
    .replace(MAP_TAIL, "")
    .replace(
      /([?&])t=\d{13}(&|(?=["'`\s)#]|$))/g,
      (_, before: string, after: string) => (after ? before : ""),
    );
}

function isFileAnswer(
  url: string,
  answer: Answer,
  bytes: Buffer | null,
): boolean {
  if (!bytes || typeof answer !== "string") return false;
  if (bytes.equals(Buffer.from(answer))) return true;
  // Vite wraps raw text in a JSON string that the preview reads as data.
  const literal = /[?&]raw(?:[=&]|$)/.test(url)
    ? /^\s*export default ("(?:[^"\\]|\\.)*");?\s*$/.exec(
        answer.replace(MAP_TAIL, ""),
      )?.[1]
    : undefined;
  if (literal === undefined) return false;
  try {
    const text: unknown = JSON.parse(literal);
    return typeof text === "string" && bytes.equals(Buffer.from(text));
  } catch {
    return false;
  }
}
