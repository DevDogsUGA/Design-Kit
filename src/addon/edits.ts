/**
 * Gives each preview the code of its time, and says which previews an edit makes
 * old. It knows an edit from two places: the watcher of the builder, and the
 * times of the files when a preview opens. The watcher can be seconds late, and
 * the builder would then give the new preview the old code.
 */
import { readdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Edit } from "../review/frame-messages";
import {
  fromRoot,
  isScript,
  pathOf,
  type PreviewFiles,
  readText,
} from "./preview-files";
import { canTakeOver } from "./takeover";

export type FileEvent = "add" | "change" | "unlink";

/** How long a preview waits for the watcher. After that, Storybook restarts. */
const WAIT_MS = 12_000;
/**
 * How long the builder may work on an edit that nobody can check in a source map.
 * Only a script has one, and a plugin can change the text before the map gets it.
 * Then the answer has to change, and after an edit to a comment it may not.
 */
const SAME_MS = 2000;
const LOOK_MS = 25;
/** The clock of a file system can be a little behind. */
const CLOCK_MS = 100;
const KEPT_EDITS = 500;

export interface EditsOptions {
  root: string;
  files: PreviewFiles;
  /** From `listExtensions`. */
  extensions: () => readonly string[];
  /** What the builder serves at an address now. Null for an error. */
  ask: (address: string) => Promise<string | null>;
  tell: (edit: Edit) => void;
  /** Starts Storybook again. It may still return. */
  restart: (reason: string) => void;
  waitMs?: number;
}

export interface Edits {
  /** The watcher of the builder reported a file. */
  report: (event: FileEvent, path: string) => void;
  /**
   * Waits until a new preview gets the code of now, and returns its number. Null
   * when Storybook has to start again first.
   */
  open: () => Promise<number | null>;
  /** The edits after a number. Null when they are no longer known. */
  since: (number: number) => Edit[] | null;
}

export function createEdits({
  root,
  files,
  extensions,
  ask,
  tell,
  restart,
  waitMs = WAIT_MS,
}: EditsOptions): Edits {
  /** The state of a file that the builder knows, and its text then. */
  const known = new Map<
    string,
    { stamp: string; text: string | null; look: number }
  >();
  /** Counts what the builder said, so a preview knows what came after it. */
  let looks = 0;
  /** The names in each folder with a file of a preview. */
  const folders = new Map<string, ReadonlySet<string>>();
  /** Edits that the builder still works on. */
  const settling = new Map<string, Promise<void>>();
  /** The last answer for each address that has no source map. */
  const answers = new Map<string, string | null>();
  const edits: Edit[] = [];
  let revision = 0;
  let openedAt = Date.now();
  let isRestarting = false;

  const stat = (path: string) => statSync(path, { throwIfNoEntry: false });
  function stampOf(file: string): string | undefined {
    const found = stat(file);
    return found?.isFile() ? `${found.mtimeMs} ${found.size}` : undefined;
  }
  function remember(file: string) {
    const stamp = stampOf(file);
    if (stamp === undefined) known.delete(file);
    else {
      const text = isScript(file) ? readText(file) : null;
      known.set(file, { stamp, text, look: (looks += 1) });
    }
  }
  function namesIn(folder: string): Set<string> {
    try {
      return new Set(readdirSync(folder));
    } catch {
      return new Set();
    }
  }
  const pathsIn = (folder: string): string[] =>
    [...namesIn(folder)].map((name) => pathOf(folder, name));

  function restartFor(reason: string) {
    if (isRestarting) return;
    isRestarting = true;
    restart(reason);
  }
  const takesOver = (file: string, others: readonly string[]) =>
    others.some((other) =>
      canTakeOver(fromRoot(root, file), fromRoot(root, other), extensions()),
    );
  /** A new file, which no preview has. */
  function lookAtNew(path: string) {
    const found = stat(path);
    if (!found) return;
    // The builder already chose between the files that were there before.
    const others = files
      .all()
      .filter((file) => files.firstAskedAt(file) < found.ctimeMs + CLOCK_MS);
    // A new folder can hold an `index` file.
    for (const file of found.isDirectory() ? pathsIn(path) : [path])
      if (takesOver(file, others))
        restartFor(`${fromRoot(root, file)} can take over an import.`);
  }
  function lookAtDeleted(file: string) {
    // Then no import led to it.
    if (!files.has(file)) return;
    const stem = file.replace(/\.[^/]*$/, "");
    const near = [dirname(file), dirname(dirname(file)), stem];
    if (
      takesOver(file, [...files.all(), ...near.flatMap(pathsIn)].filter(stat))
    )
      restartFor(`${fromRoot(root, file)} is gone.`);
  }
  /** Returns the names that are new since the last look. */
  function compareFolder(folder: string, since: number): string[] {
    const before = folders.get(folder);
    const now = namesIn(folder);
    folders.set(folder, now);
    if (!before) {
      const gone = files
        .all()
        .filter((file) => pathOf(dirname(file)) === folder && !stat(file));
      for (const file of gone) lookAtDeleted(file);
      const fresh = pathsIn(folder).filter(
        (path) => !files.has(path) && (stat(path)?.ctimeMs ?? 0) > since,
      );
      for (const path of fresh) lookAtNew(path);
      return [];
    }
    const added = [...now].filter((name) => !before.has(name));
    for (const name of added)
      if (!files.has(pathOf(folder, name))) lookAtNew(pathOf(folder, name));
    for (const name of before)
      if (!now.has(name)) lookAtDeleted(pathOf(folder, name));
    return added.map((name) => pathOf(folder, name));
  }

  /**
   * The builder drops its old code only after its plugins have seen the edit, and
   * that can take time. So this asks for the file until its source map has the
   * new text.
   */
  async function settle(file: string, before: string | null) {
    const start = Date.now();
    const [address] = files.addressesOf(file);
    let first: string | null = null;
    while (address !== undefined && !isRestarting) {
      const served = await ask(address);
      const age = Date.now() - start;
      // An error is about the new text, because the old one worked.
      if (served === null) return;
      if (!isScript(file)) {
        const last = answers.get(address);
        answers.set(address, served);
        if ((last !== undefined && last !== served) || age > SAME_MS) return;
      } else {
        // Vite gives no map to a script that it does not change.
        const text = sourceIn(served) ?? served;
        if (text === readText(file)) return;
        first ??= served;
        if (text !== before && (served !== first || age > SAME_MS)) return;
        if (age > waitMs)
          restartFor(`The builder keeps the old ${fromRoot(root, file)}.`);
      }
      await sleep(LOOK_MS);
    }
  }
  /** So that `settle` can tell a new answer from the old one. */
  async function keepAnswers() {
    for (const file of files.all()) {
      const [address] = isScript(file) ? [] : files.addressesOf(file);
      if (address === undefined || answers.has(address)) continue;
      if (settling.has(file)) continue;
      const served = await ask(address);
      if (!answers.has(address)) answers.set(address, served);
    }
  }

  function announce(file: string) {
    const addresses = files.addressesOf(file);
    // Every script has an address of its own, so no preview has this one.
    if (addresses.length === 0 && (isScript(file) || !files.isNamed(file)))
      return;
    revision += 1;
    const edit: Edit = {
      page: revision,
      urls: addresses.length === 0 ? null : addresses,
    };
    edits.push(edit);
    if (edits.length > KEPT_EDITS) edits.shift();
    tell(edit);
  }

  function report(event: FileEvent, path: string) {
    const file = pathOf(path);
    if (isRestarting || file.includes("/node_modules/")) return;
    const before = known.get(file)?.text ?? files.firstTextOf(file);
    remember(file);
    if (files.has(file)) {
      announce(file);
      if (event !== "unlink") {
        const done = settle(file, before).finally(() => {
          if (settling.get(file) === done) settling.delete(file);
        });
        settling.set(file, done);
      }
    } else if (event !== "add") announce(file);
    if (event === "change") return;
    const folder = pathOf(dirname(file));
    // The folder itself can be new too.
    for (const one of [folder, pathOf(dirname(folder))])
      if (folders.has(one)) compareFolder(one, 0);
    if (folders.has(folder)) return;
    if (event === "unlink") lookAtDeleted(file);
    else if (!files.has(file)) lookAtNew(file);
  }

  async function open(): Promise<number | null> {
    const since = openedAt - CLOCK_MS;
    openedAt = Date.now();
    const start = openedAt;
    const startLook = looks;
    const waiting = new Set<string>();
    for (const file of files.all()) {
      const stamp = stampOf(file);
      const last = known.get(file);
      if (stamp === undefined || stamp === last?.stamp) continue;
      // The preview before this one loaded it in the same state.
      if (!last && (stat(file)?.mtimeMs ?? 0) <= since) remember(file);
      else waiting.add(file);
    }
    const near = files
      .all()
      .map((file) => pathOf(dirname(file)))
      // `card.ts` is one folder above `card/index.ts`.
      .flatMap((folder) => [folder, pathOf(dirname(folder))]);
    for (const folder of new Set(near))
      for (const path of compareFolder(folder, since))
        // The builder has to look again for an import that led nowhere.
        if (extensions().some((one) => path.endsWith(one)) && !known.has(path))
          waiting.add(path);
    const isDone = (file: string) =>
      (known.get(file)?.look ?? 0) > startLook || stampOf(file) === undefined;
    while (!isRestarting) {
      for (const file of waiting) if (isDone(file)) waiting.delete(file);
      if (waiting.size === 0) break;
      if (Date.now() - start > waitMs) {
        const [file = ""] = waiting;
        restartFor(`The watcher did not see ${fromRoot(root, file)}.`);
      } else await sleep(LOOK_MS);
    }
    // A later edit has its own message, so only those of now count.
    const number = revision;
    await Promise.all(settling.values());
    if (isRestarting) return null;
    void keepAnswers();
    return number;
  }

  return {
    report,
    open,
    since(number) {
      const [first] = edits;
      if (number < revision && (!first || first.page > number + 1)) return null;
      return edits.filter(({ page }) => page > number);
    },
  };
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
