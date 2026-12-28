/**
 * Runs the story tests of play functions that failed in a preview. A preview
 * shares the browser's focus with other previews and with the studio, and a story
 * test has a page of its own. So the preview finds a failure, and the test
 * decides. Only a test that ran as asked can turn a failure into a pass.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import spawn from "cross-spawn";
import { findRunner, hasStaleModule } from "../cli/promote";
import { describeRunning } from "../cli/recover";
import { projectFolders } from "../core/paths";
import { prepareStateFolder } from "../core/recovery";
import { findVitestConfig } from "../core/story-tests";
import {
  readStoryRunReport,
  STORY_RUN_VARIABLE,
  type StoryRun,
  type StoryRunReport,
  themeMark,
} from "../vitest/story-run";
import { hasCode } from "./lock";
import type { PlayAnswer, PlayAnswers, PlayTest } from "./play-answers";
import { fileAt } from "./repository";
import { stopTree } from "./child-server";
import { lockStoryTests } from "./test-lock";

/** A first run can prepare the packages of the app for the browser. */
const RUN_LIMIT_MS = 180_000;
/** The checks of an item report one after the other, and one run is enough. */
const GATHER_MS = 1500;
const WATCH_MS = 100;
const RETRY_MS = 1000;
const MAX_OUTPUT = 100_000;
const MAX_ERROR = 600;

// ---- What a run says

export type RunOutcome =
  | { kind: "ended"; report: StoryRunReport | null; status: number | null }
  | { kind: "not-started"; error: string }
  | { kind: "timeout" };

const NO_ANSWER = "The story test gave no answer.";
/** Storybook puts a link above the error, for a Storybook that may not run. */
const STORYBOOK_LINK =
  /^\s*Click to debug the error directly in Storybook: \S+\s*/;

const errorText = (errors: readonly string[]): string =>
  stripVTControlCharacters(errors[0] ?? "")
    .replace(STORYBOOK_LINK, "")
    .trim()
    .slice(0, MAX_ERROR);

const unknown = (why: string): PlayAnswer => ({
  result: "unknown",
  text: `${NO_ANSWER} ${why}`,
});

/** The answer for each asked variation. Without proof, no story passed. */
export function judgeRun(outcome: RunOutcome, test: PlayTest): PlayAnswers {
  const judge = createJudge(outcome, test);
  return Object.fromEntries(
    test.stories.map(({ id, key }) => [key, judge(id)]),
  );
}

function createJudge(
  outcome: RunOutcome,
  test: PlayTest,
): (id: string) => PlayAnswer {
  switch (outcome.kind) {
    case "not-started":
      return () => unknown(`Vitest did not start. ${outcome.error}`);
    case "timeout":
      return () =>
        unknown(`It did not end within ${RUN_LIMIT_MS / 60_000} minutes.`);
    case "ended": {
      const { report, status } = outcome;
      if (!report)
        return () =>
          unknown(
            "Vitest wrote no result. The Vitest config needs createStorybookTestProject from this version of Design-Kit.",
          );
      return (id) => judgeStory(id, test, report, status);
    }
  }
}

function judgeStory(
  id: string,
  { size, theme }: PlayTest,
  { stories, fileErrors, otherErrors, reason }: StoryRunReport,
  status: number | null,
): PlayAnswer {
  if (fileErrors.length > 0)
    return unknown(`The story file has an error. ${errorText(fileErrors)}`);
  const found = stories.filter((story) => story.id === id);
  const [story] = found;
  if (!story)
    return unknown(
      'Vitest has no test for this story. A story with the tag "!test" has none.',
    );
  if (found.length > 1) return unknown("Vitest has two tests for this story.");
  if (story.state === "skipped") return unknown("Vitest skipped the story.");
  const { applied } = story;
  if (!applied)
    return unknown(
      `The story did not start. ${errorText(story.errors)}`.trim(),
    );
  if (applied.width !== size.width || applied.height !== size.height)
    return unknown(
      `The story had ${applied.width} by ${applied.height} pixels, and the preview has ${size.width} by ${size.height}.`,
    );
  if (applied.theme !== themeMark({ theme }))
    return unknown(
      `The story did not get the ${theme ? `${theme} theme` : "theme of the app"}.`,
    );
  if (story.state === "failed")
    return {
      result: "failed",
      text: errorText(story.errors) || "The story test failed.",
    };
  if (story.state !== "passed" || reason === "interrupted")
    return unknown("Vitest stopped before the end.");
  // Vitest cannot say which story such an error is from.
  if (otherErrors.length > 0)
    return unknown(
      `The run had an error outside of its tests. ${errorText(otherErrors)}`,
    );
  // A failed story also ends Vitest with an error. Nothing else may.
  if (status !== 0 && stories.every(({ state }) => state !== "failed"))
    return unknown("Vitest ended with an error after the tests.");
  return { result: "passed" };
}

// ---- One run

/** Null when `signal` stopped it. */
export type RunPlayTest = (
  appDir: string,
  test: PlayTest,
  signal: AbortSignal,
) => Promise<PlayAnswers | null>;

export const runPlayTest: RunPlayTest = async (appDir, test, signal) => {
  let last = await runOnce(appDir, test, signal);
  // Vite can replace its prepared packages during the first run.
  if (!signal.aborted && last.isStale)
    last = await runOnce(appDir, test, signal);
  return signal.aborted ? null : judgeRun(last.outcome, test);
};

async function runOnce(
  appDir: string,
  { storyFiles, stories, size, theme }: PlayTest,
  signal: AbortSignal,
): Promise<{ outcome: RunOutcome; isStale: boolean }> {
  const config = findVitestConfig(projectFolders(appDir));
  if (config === null)
    return {
      outcome: { kind: "not-started", error: "The app has no Vitest config." },
      isStale: false,
    };
  const folder = await mkdtemp(join(tmpdir(), "design-kit-story-test-"));
  try {
    const run: StoryRun = {
      stories: stories.map(({ id }) => id),
      ...size,
      theme,
      report: join(folder, "report.json"),
    };
    const [command, ...prefix] = findRunner(appDir);
    const { end, output } = await runProcess(
      command,
      [
        ...[...prefix, "vitest", "run"],
        ...storyFiles.map((file) => join(appDir, file)),
        ...["--root", dirname(config), "--config", config],
        "--coverage.enabled=false",
      ],
      {
        cwd: appDir,
        env: { ...process.env, [STORY_RUN_VARIABLE]: JSON.stringify(run) },
        signal,
      },
    );
    return {
      outcome:
        end.kind === "ended"
          ? { ...end, report: await readReport(run.report) }
          : end,
      isStale:
        end.kind === "ended" &&
        end.status !== 0 &&
        hasStaleModule({ stdout: output, stderr: "" }),
    };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function readReport(path: string): Promise<StoryRunReport | null> {
  try {
    return readStoryRunReport(await readFile(path, "utf8"));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

type ProcessEnd =
  | { kind: "ended"; status: number | null }
  | Exclude<RunOutcome, { kind: "ended" }>;

/** Ends with every process that the command started. */
async function runProcess(
  command: string,
  args: readonly string[],
  {
    cwd,
    env,
    signal,
  }: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal },
): Promise<{ end: ProcessEnd; output: string }> {
  const child = spawn(command, [...args], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream?.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-MAX_OUTPUT);
    });
  const ended = new Promise<ProcessEnd>((resolve) => {
    child.once("error", ({ message }) =>
      resolve({ kind: "not-started", error: message }),
    );
    child.once("exit", (status) => resolve({ kind: "ended", status }));
  });
  const limit = new AbortController();
  const timeout = sleep(RUN_LIMIT_MS, { kind: "timeout" } as const, {
    signal: AbortSignal.any([signal, limit.signal]),
  }).catch((): ProcessEnd => ({ kind: "timeout" }));
  const end = await Promise.race([ended, timeout]);
  limit.abort();
  // Also after a normal end, because a process of the group can stay.
  await stopTree(
    child,
    ended.then(() => ""),
  );
  return { end, output };
}

// ---- One run at a time

export interface StoryTester {
  /**
   * The tests that the current review needs. A run that is not in the list stops.
   * Pass none while the app's files may change.
   */
  update: (tests: readonly PlayTest[]) => void;
  /** Stops the run, and waits for the end of its processes. */
  close: () => Promise<void>;
}

export interface StoryTesterOptions {
  appDir: string;
  /** Reads the app again. False when the item has other code now. */
  confirm: (test: PlayTest) => Promise<boolean>;
  /** False when the item has other code now, so nothing was saved. */
  save: (test: PlayTest, answers: PlayAnswers) => Promise<boolean>;
  run?: RunPlayTest;
  gatherMs?: number;
}

export function createStoryTester({
  appDir,
  confirm,
  save,
  run = runPlayTest,
  gatherMs = GATHER_MS,
}: StoryTesterOptions): StoryTester {
  const closing = new AbortController();
  let wanted: readonly PlayTest[] = [];
  let changedAt = 0;
  let current: { name: string; stop: AbortController } | null = null;
  let working: Promise<void> | null = null;

  const pause = (milliseconds: number) =>
    sleep(milliseconds, undefined, { signal: closing.signal }).catch(() => {});

  async function work(): Promise<void> {
    while (!closing.signal.aborted) {
      const left = changedAt + gatherMs - Date.now();
      if (left > 0) {
        await pause(left);
        continue;
      }
      const [test] = wanted;
      if (!test) break;
      const stop = new AbortController();
      current = { name: nameOf(test), stop };
      // An error here is about files or a lock, and the next try can work.
      const isDone = await decide(test, stop).catch(() => false);
      current = null;
      if (!isDone) await pause(RETRY_MS);
    }
    working = null;
  }

  /** False when there is no answer about the current code. */
  async function decide(
    test: PlayTest,
    stop: AbortController,
  ): Promise<boolean> {
    prepareStateFolder(appDir);
    const lock = await lockStoryTests(appDir);
    if (!lock) return false;
    // The save can wait for a command, which waits for this lock.
    const answers = await runWatched(test, stop).finally(lock.release);
    return answers !== null && (await save(test, answers));
  }

  /** Null when the code changed, or when a command began. */
  async function runWatched(
    test: PlayTest,
    stop: AbortController,
  ): Promise<PlayAnswers | null> {
    if ((await describeRunning(appDir)) !== null) return null;
    const files = await watchFiles(appDir, test.files);
    const ended = new AbortController();
    const watching = watch(files, stop, ended.signal);
    try {
      // It reads the files after the watch began, so no edit falls in between.
      if (!(await confirmUntil(test, stop.signal))) return null;
      const answers = await run(appDir, test, stop.signal);
      const isOld = (await files.haveChanged()) || stop.signal.aborted;
      return isOld ? null : answers;
    } finally {
      ended.abort();
      await watching;
    }
  }

  /**
   * False as soon as the run has to stop. `confirm` can wait for a withdrawal in
   * this studio, and the withdrawal waits for the lock of this run.
   */
  async function confirmUntil(
    test: PlayTest,
    signal: AbortSignal,
  ): Promise<boolean> {
    const done = new AbortController();
    const stopped = sleep(RUN_LIMIT_MS, false, {
      signal: AbortSignal.any([signal, done.signal]),
    }).catch(() => false);
    try {
      return (await Promise.race([confirm(test), stopped])) && !signal.aborted;
    } finally {
      done.abort();
    }
  }

  /** Stops the run at the first edit, and when a command begins. */
  async function watch(
    files: WatchedFiles,
    stop: AbortController,
    ended: AbortSignal,
  ): Promise<void> {
    while (!ended.aborted && !stop.signal.aborted) {
      const isOver = await Promise.all([
        files.haveChanged(),
        describeRunning(appDir),
      ]).then(
        ([hasChanged, running]) => hasChanged || running !== null,
        () => true,
      );
      if (isOver) stop.abort();
      else await sleep(WATCH_MS, undefined, { signal: ended }).catch(() => {});
    }
  }

  return {
    update(tests) {
      if (closing.signal.aborted) return;
      const known = new Set(wanted.map(describeTest));
      // The end of a run also changes the list, and the next one can start.
      if (tests.some((test) => !known.has(describeTest(test))))
        changedAt = Date.now();
      wanted = tests;
      if (current && !tests.some((test) => nameOf(test) === current?.name))
        current.stop.abort();
      if (tests.length > 0) working ??= work();
    },
    async close() {
      closing.abort();
      current?.stop.abort();
      await working;
    },
  };
}

/** The same for a run that lacks a story which failed later. */
const nameOf = ({ item, code, device, theme }: PlayTest): string =>
  JSON.stringify([item, code, device, theme]);

const describeTest = (test: PlayTest): string =>
  nameOf(test) + JSON.stringify(test.stories);

// ---- The files that a run reads

interface WatchedFiles {
  /** True from the first change on, also when someone takes it back. */
  haveChanged: () => Promise<boolean>;
}

/**
 * A plugin of the app can write a file again with the same content, so only the
 * content counts.
 */
async function watchFiles(
  appDir: string,
  paths: readonly string[],
): Promise<WatchedFiles> {
  const read = async (path: string) => {
    // A path into another package starts at the real folder of the app.
    const file = fileAt(appDir, path);
    if (file === null) return { file: path, stamp: null };
    try {
      const { mtimeMs, ctimeMs, size } = await stat(file);
      return { file, stamp: `${mtimeMs} ${ctimeMs} ${size}` };
    } catch (error) {
      if (hasCode(error, "ENOENT", "ENOTDIR")) return { file, stamp: null };
      throw error;
    }
  };
  const hash = async (file: string) =>
    createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
  const known = new Map<
    string,
    { stamp: string | null; hash: string | null }
  >();
  for (const path of paths) {
    const { file, stamp } = await read(path);
    known.set(path, { stamp, hash: stamp === null ? null : await hash(file) });
  }
  let hasChanged = false;
  return {
    async haveChanged() {
      for (const [path, before] of known) {
        if (hasChanged) break;
        const { file, stamp } = await read(path);
        if (stamp === before.stamp) continue;
        const now = stamp === null ? null : await hash(file);
        if (now === before.hash) known.set(path, { stamp, hash: now });
        else hasChanged = true;
      }
      return hasChanged;
    },
  };
}
