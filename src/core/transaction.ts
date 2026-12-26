import type { ChildProcess, StdioOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import spawn from "cross-spawn";
import {
  bringBack,
  type ChangeOptions,
  contentOf,
  dropForGood,
  FileConflict,
  isFile,
  isFolder,
  isNeeded,
  listTree,
  OWNER_ACCESS,
  readSaved,
  removeIfEmpty,
  replaceFile,
  restoreFile,
  type SavedFile,
  type SetAside,
  setAside,
  sha256,
  stateOf,
} from "./files";
import {
  Journal,
  type JournalOptions,
  type KeptFile,
  STATE_FOLDER,
} from "./recovery";

export { FileConflict, sha256 };
export type { KeptFile };

export interface CommandOptions {
  cwd?: string;
  /** Added to the environment of this process. */
  env?: NodeJS.ProcessEnv;
  /** Text for stdin. Stdin is closed when this is missing. */
  input?: string;
  /**
   * Default: stdin is closed, and stdout and stderr are captured. "inherit"
   * writes to the stdout of this process, which must hold only JSON under
   * `--json`.
   */
  stdio?: StdioOptions;
}

export interface CommandOutput {
  /** Null when the command did not start or a signal stopped it. */
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /** Set when the command did not start, for example because it is missing. */
  error?: Error;
}

export type RunCommand = (
  command: string,
  args: readonly string[],
  options?: CommandOptions,
) => CommandOutput | Promise<CommandOutput>;

const IS_WINDOWS = process.platform === "win32";

interface RunningChild {
  child: ChildProcess;
  /** True when the child leads a process group that holds its descendants. */
  ownsGroup: boolean;
  /** Set on a signal. Resolves after the files are back. */
  interrupted?: Promise<void>;
  /** Set when leader exit triggers descendant cleanup before close. */
  stopping?: Promise<void>;
}

/** Children that a transaction stops before it restores files on a signal. */
const runningChildren = new Set<RunningChild>();
const activeTransactions = new Set<FileTransaction>();

/**
 * Runs a command without a shell and resolves when it ends. It never rejects.
 * `cross-spawn` finds the `.cmd` files that npm, pnpm, and yarn use on Windows.
 *
 * During a transaction the command gets its own process group on POSIX, so that
 * a signal can stop its descendants too. Ctrl+C in a terminal does not reach
 * that group, so a command without a transaction stays in the group of this
 * process.
 */
export function runCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions = {},
): Promise<CommandOutput> {
  const { cwd, env, input } = options;
  const ownsGroup = !IS_WINDOWS && activeTransactions.size > 0;
  return new Promise((done) => {
    const child = spawn(command, [...args], {
      cwd,
      env: { ...process.env, ...env },
      detached: ownsGroup,
      stdio: options.stdio ?? [
        input === undefined ? "ignore" : "pipe",
        "pipe",
        "pipe",
      ],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let error: Error | undefined;
    const running: RunningChild = { child, ownsGroup };
    const finish = async (
      status: number | null,
      signal: NodeJS.Signals | null,
    ) => {
      // The caller may restore files next, so descendants must be gone by then.
      await running.interrupted;
      await running.stopping;
      if (
        !running.interrupted &&
        !running.stopping &&
        ownsGroup &&
        (status !== 0 || Boolean(error)) &&
        isRunning(running)
      ) {
        await stopChildren([running], CHILD_EXIT_TIMEOUT_MS);
      }
      if (!isRunning(running)) runningChildren.delete(running);
      done({
        status: error ? null : status,
        signal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        ...(error && { error }),
      });
    };

    runningChildren.add(running);
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (cause) => {
      error = cause;
      // A command that never started may not emit "close".
      if (child.pid === undefined) void finish(null, null);
    });
    // A descendant that inherits stdio pipes delays "close" until it exits.
    // Start stopping the process group immediately on leader failure.
    child.on("exit", (status, signal) => {
      if (
        !running.interrupted &&
        !running.stopping &&
        ownsGroup &&
        (status !== 0 || signal !== null || Boolean(error)) &&
        isRunning(running)
      ) {
        running.stopping = stopChildren([running], CHILD_EXIT_TIMEOUT_MS);
      }
    });
    child.on("close", (status, signal) => void finish(status, signal));
    if (input !== undefined) {
      // A command that exits without reading stdin closes the pipe early.
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    }
  });
}

/**
 * Ends the children and their descendants, and resolves when none is left. It
 * force-kills those that ignore SIGTERM for `graceMs`.
 */
async function stopChildren(
  children: readonly RunningChild[],
  graceMs: number,
): Promise<void> {
  for (const [signal, timeout] of [
    ["SIGTERM", graceMs],
    ["SIGKILL", FORCED_EXIT_TIMEOUT_MS],
  ] as const) {
    const remaining = children.filter(isRunning);
    if (remaining.length === 0) return;
    for (const running of remaining) sendSignal(running, signal);
    const deadline = Date.now() + timeout;
    while (remaining.some(isRunning) && Date.now() < deadline) {
      await sleep(EXIT_POLL_MS);
    }
  }
  for (const running of children) {
    if (!isRunning(running)) runningChildren.delete(running);
  }
}

const SYNC_WAIT = new Int32Array(new SharedArrayBuffer(4));

function stopChildrenSync(
  children: readonly RunningChild[],
  graceMs: number,
): void {
  for (const [signal, timeout] of [
    ["SIGTERM", graceMs],
    ["SIGKILL", FORCED_EXIT_TIMEOUT_MS],
  ] as const) {
    const remaining = children.filter(isRunning);
    if (remaining.length === 0) break;
    for (const running of remaining) sendSignal(running, signal);
    const deadline = Date.now() + timeout;
    while (remaining.some(isRunning) && Date.now() < deadline) {
      Atomics.wait(SYNC_WAIT, 0, 0, EXIT_POLL_MS);
    }
  }
  for (const running of children) {
    if (!isRunning(running)) runningChildren.delete(running);
  }
}

function sendSignal(
  { child, ownsGroup }: RunningChild,
  signal: NodeJS.Signals,
): void {
  if (child.pid === undefined) return;
  if (IS_WINDOWS) {
    // A Windows process does not end its children, but taskkill /T does.
    const { status } = spawn.sync(
      "taskkill",
      ["/T", "/F", "/PID", String(child.pid)],
      { stdio: "ignore", windowsHide: true, timeout: FORCED_EXIT_TIMEOUT_MS },
    );
    if (status !== 0) child.kill(signal);
  } else if (ownsGroup) {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // The group ended since the last check, or isRunning() reports it again.
    }
  } else child.kill(signal);
}

function isRunning({ child, ownsGroup }: RunningChild): boolean {
  if (child.pid === undefined) return false;
  if (!ownsGroup) return child.exitCode === null && child.signalCode === null;
  try {
    // Signal 0 only checks that the group still has a process.
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export interface FileTransactionOptions {
  /**
   * Keeps the originals in `.design-kit/recovery` of this app until the
   * transaction ends, so that the next command can undo a killed one.
   */
  journal?: JournalOptions;
  /**
   * Whether this process still has the lock of the app's files. Someone can
   * delete it by hand. Then another command may change the same files, so
   * `assertReady` and `commit` throw.
   */
  isHeld?: () => boolean;
  /**
   * Runs before each change that goes through the transaction. Tests throw
   * here to make one step fail.
   */
  beforeChange?: (path: string) => void;
  /** Ends the process after a signal. Default: sends the signal again. */
  raise?: (signal: NodeJS.Signals) => void;
  /**
   * How long child processes get to end after a signal before they are killed.
   * Default: 5000.
   */
  childExitTimeoutMs?: number;
}

export interface TransactionChanges {
  created: string[];
  updated: string[];
  deleted: string[];
}

/**
 * SIGHUP is here because a closed terminal does not reach children that have
 * their own process group.
 */
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const CHILD_EXIT_TIMEOUT_MS = 5000;
/** How long to wait for the operating system to end a killed process. */
const FORCED_EXIT_TIMEOUT_MS = 2000;
const EXIT_POLL_MS = 20;

/**
 * Keeps the original bytes of files so that a failed command can put them back.
 *
 * `write`, `remove`, and `move` save the file that they change. A rollback
 * restores it only when it still has the content that the transaction wrote. The
 * edit of someone else stays, a file that someone deleted stays deleted, and
 * `kept` names both. Only design-kit.json comes back. They also throw
 * `FileConflict` when a file does not have the content that the transaction
 * saved or wrote. A program can have a file open while the transaction takes it
 * away, and save later. So the file stays under another name until the commit,
 * which stops when it has an edit.
 *
 * Call `snapshot` for every file or folder that a command changes on behalf of
 * the transaction, such as the files that `shadcn` writes. Nobody knows what
 * the command writes, so a rollback undoes every change in a snapshot.
 *
 * SIGINT, SIGTERM, and SIGHUP stop the commands that `runCommand` started,
 * restore the files, and then end the process. Every transaction must end with
 * `commit` or `rollback`, because both remove the signal handlers.
 */
export class FileTransaction {
  readonly #options: FileTransactionOptions;
  /** Original files. Null marks a path that did not exist. */
  readonly #files = new Map<string, SavedFile | null>();
  /** Folders whose whole content is in the snapshot. */
  readonly #folders = new Set<string>();
  /** Mode of every folder that existed inside `#folders`. */
  readonly #existingFolders = new Map<string, number>();
  /** Mode of existing parent folders above individually saved files. */
  readonly #parentModes = new Map<string, number>();
  /** Folders above a missing path that did not exist either. */
  readonly #missingParents = new Set<string>();
  /** Paths that `snapshot` got. */
  readonly #tracked = new Set<string>();
  /** What the transaction wrote last. Null for a file that it deleted. */
  readonly #written = new Map<string, Buffer | null>();
  /** The hash of everything that it wrote to a path. Null for a deletion. */
  readonly #hashes = new Map<string, Set<string | null>>();
  /** Files that it took away. Their deletion waits for the commit. */
  readonly #aside = new Set<{ path: string; old: SetAside; file: string }>();
  #turn = 0;
  /** Part of the names of its temporary files. */
  readonly #id = randomBytes(6).toString("hex");
  readonly #journal: Journal;
  /** Edits that are in a file of their own. */
  readonly #edits: KeptFile[] = [];
  #kept: KeptFile[] = [];
  #state: "active" | "interrupted" | "committed" | "rolled-back" = "active";
  #raised = false;

  constructor(options: FileTransactionOptions = {}) {
    this.#options = options;
    this.#journal = new Journal(options.journal, this.#id);
    activeTransactions.add(this);
    for (const signal of SIGNALS) process.on(signal, this.#onSignal);
  }

  /**
   * Saves files and folders. Folders are saved with everything inside them,
   * except `node_modules` and `.git`. A path that does not exist is recorded as
   * missing. A path that is already saved keeps its first snapshot.
   */
  snapshot(...paths: string[]): void {
    const tracked = paths.map((path) => resolve(path));
    this.#save(tracked, tracked);
    for (const path of tracked) this.#tracked.add(path);
  }

  /**
   * Saves the files that `write`, `remove`, and `move` change next. It is
   * optional. One call for many files makes the disk wait only once. Null
   * stands for a deletion.
   */
  prepare(changes: ReadonlyMap<string, string | Buffer | null>): void {
    this.#announce(
      [...changes].map(([path, content]) => [resolve(path), content]),
    );
  }

  /**
   * Call it after a command that may have changed files in the snapshot. A
   * recovery after a kill can then tell its files from the edits of a person.
   */
  recordCommand(): void {
    if (!this.#options.journal) return;
    let changes: TransactionChanges;
    try {
      changes = this.changes();
    } catch {
      // A failed install can leave folders that nobody can open. The rollback
      // opens them.
      return;
    }
    this.#journal.record([
      ...[...changes.created, ...changes.updated].map(
        (path) => [path, sha256(readFileSync(path))] as const,
      ),
      ...changes.deleted.map((path) => [path, null] as const),
    ]);
  }

  /** Every file that the transaction wrote or deleted, by absolute path. */
  get writes(): ReadonlyMap<string, Buffer | null> {
    return this.#written;
  }

  /**
   * After a rollback, the files that keep the edit of someone else, and where
   * the saved originals are. After a commit, the edits that came too late to
   * stop it.
   */
  get kept(): readonly KeptFile[] {
    return this.#kept;
  }

  /** Original bytes of a file. Null when it did not exist. */
  original(path: string): Buffer | null {
    const file = resolve(path);
    const saved = this.#files.get(file);
    if (saved === undefined && !this.#isCovered(file)) {
      throw new Error(`${file} is not in the transaction.`);
    }
    return saved?.bytes ?? null;
  }

  /**
   * Writes a file and creates its folder. `expected` is the content that
   * `content` replaces, or null for a new file. Pass it when it comes from an
   * earlier read, so that a later edit stops the transaction.
   */
  write(
    path: string,
    content: string | Buffer,
    expected?: Buffer | null,
  ): void {
    this.#replace(path, { bytes: Buffer.from(content) }, expected);
  }

  /** `expected` works as in `write`. */
  remove(path: string, expected?: Buffer): void {
    const file = this.#prepare(path, null);
    this.#change(() =>
      this.#dropLater(file, setAside(file, this.#checkOf(file, expected))),
    );
    this.#setWritten(file, null);
  }

  /** Moves a file with its mode. `content` replaces its text at the new path. */
  move(from: string, to: string, content?: string | Buffer): void {
    const source = resolve(from);
    this.#save([source]);
    const bytes = Buffer.from(content ?? readFileSync(source));
    this.#prepare(source, null);
    const { mode } = statSync(source);
    this.#change(() => {
      const old = setAside(source, this.#checkOf(source));
      try {
        this.#replace(to, { bytes, mode });
        // Someone saved the file at its old place after it was set aside.
        if (existsSync(source)) throw new FileConflict(source);
      } catch (error) {
        const copy = old.putBack();
        throw copy === null ? error : new FileConflict(source, copy);
      }
      this.#dropLater(source, old);
    });
    this.#setWritten(source, null);
  }

  /** Puts one file back to its original state, and keeps the rest. */
  restore(path: string): void {
    const file = resolve(path);
    this.original(file);
    restoreFile(file, this.#files.get(file) ?? null, { id: this.#id });
  }

  /** Compares the files on disk with the snapshot. Paths are absolute. */
  changes(): TransactionChanges {
    const changes: TransactionChanges = {
      created: [],
      updated: [],
      deleted: [],
    };
    for (const [path, saved] of this.#files) {
      const exists = isFile(path);
      if (saved === null) {
        if (exists) changes.created.push(path);
        else if (existsSync(path)) {
          changes.created.push(...listTree(path).files);
        }
      } else if (!exists) {
        changes.deleted.push(path);
      } else if (!readFileSync(path).equals(saved.bytes)) {
        changes.updated.push(path);
      }
    }
    for (const folder of this.#folders) {
      for (const file of listTree(folder).files) {
        if (!this.#files.has(file)) changes.created.push(file);
      }
    }
    return {
      created: [...new Set(changes.created)].sort(),
      updated: changes.updated.sort(),
      deleted: changes.deleted.sort(),
    };
  }

  /** Files that someone changed after the transaction took them away. */
  lateEdits(): string[] {
    return [...this.#aside]
      .filter(({ old }) => old.isChanged())
      .map(({ path }) => path);
  }

  /**
   * Ask directly before a step that nobody can undo. Throws when the lock is
   * gone, or when someone changed a file that the transaction took away.
   */
  assertReady(): void {
    if (this.#options.isHeld?.() === false)
      throw new Error(
        `Someone deleted ${STATE_FOLDER}/files-lock, so another command may change the same files. Design-Kit undid this change. Try again.`,
      );
    const [path] = this.lateEdits();
    if (path !== undefined) throw new FileConflict(path);
  }

  /** Keeps every change. Throws after a signal, because the files are back. */
  commit(): void {
    if (this.#state === "interrupted") {
      throw new Error("A signal stopped the transaction.");
    }
    this.#assertActive();
    this.assertReady();
    this.#journal.finish(() => this.#dropAside());
    this.#kept = [...this.#edits];
    this.#state = "committed";
    this.#detach();
    for (const running of [...runningChildren]) {
      if (!isRunning(running)) runningChildren.delete(running);
    }
  }

  /**
   * Restores every file that the transaction changed, and every file in a
   * snapshot. It deletes every file and folder created in a snapshot. A second
   * call does nothing.
   */
  rollback(): void {
    if (this.#state === "committed" || this.#state === "rolled-back") return;
    // After a signal, #finishSignal() still has to run, and it detaches.
    if (this.#state === "active" || this.#raised) {
      this.#state = "rolled-back";
      this.#detach();
    }
    const lingering = [...runningChildren].filter(isRunning);
    if (lingering.length > 0) {
      stopChildrenSync(
        lingering,
        this.#options.childExitTimeoutMs ?? CHILD_EXIT_TIMEOUT_MS,
      );
    }
    this.#restoreAll();
  }

  readonly #onSignal = (signal: NodeJS.Signals): void => {
    if (this.#state !== "active") return;
    this.#state = "interrupted";

    const children = [...runningChildren];
    if (children.length === 0) return this.#finishSignal(signal);
    try {
      this.#restoreAll();
    } catch {
      // #finishSignal() tries again and reports the error.
    }
    const interrupted = stopChildren(
      children,
      this.#options.childExitTimeoutMs ?? CHILD_EXIT_TIMEOUT_MS,
    ).then(() => this.#finishSignal(signal));
    for (const running of children) running.interrupted = interrupted;
  };

  #finishSignal(signal: NodeJS.Signals): void {
    this.#raised = true;
    this.#detach();
    try {
      // A child may have written more files before it stopped.
      this.#restoreAll();
    } catch (error) {
      // The process ends next, so nothing else can report this.
      console.error(error instanceof Error ? error.message : error);
    }
    reportKept(this.#kept);
    (this.#options.raise ?? raiseSignal)(signal);
  }

  #detach(): void {
    activeTransactions.delete(this);
    for (const signal of SIGNALS) {
      process.removeListener(signal, this.#onSignal);
    }
  }

  #assertActive(): void {
    if (this.#state !== "active") {
      throw new Error(`The transaction is ${this.#state}.`);
    }
  }

  #replace(
    path: string,
    content: { bytes: Buffer; mode?: number },
    expected?: Buffer | null,
  ): void {
    const file = this.#prepare(path, content.bytes);
    const options = this.#checkOf(file, expected);
    this.#change(() =>
      this.#dropLater(file, replaceFile(file, content, options)),
    );
    this.#setWritten(file, content.bytes);
    if (options.aside) this.#journal.recordPlaced(file, options.aside.turn);
  }

  #setWritten(file: string, content: Buffer | null): void {
    this.#written.set(file, content);
    const hashes = this.#hashes.get(file) ?? new Set();
    this.#hashes.set(file, hashes.add(content && sha256(content)));
  }

  /** Nobody compares a file in a snapshot, so it does not have to wait. */
  #dropLater(path: string, old: SetAside): void {
    if (this.#isTracked(path)) old.drop();
    else if (old.file !== null) this.#aside.add({ path, old, file: old.file });
  }

  /** False when a file is still there. */
  #dropAside(): boolean {
    let isEmpty = true;
    for (const { path, file } of this.#aside) {
      try {
        const copy = dropForGood(file, path, this.#acceptsOwn(path));
        if (copy !== null) this.#edits.push({ path, original: null, copy });
      } catch {
        // The change is final, so this must not look like a failure.
        isEmpty = false;
      }
    }
    return isEmpty;
  }

  /** Tells the original and what the transaction wrote from an edit. */
  #acceptsOwn(path: string): (current: Buffer | null) => boolean {
    const original = this.#files.get(path)?.bytes ?? null;
    const hashes = this.#hashes.get(path) ?? new Set();
    return (current) =>
      (current === null && isNeeded(path, original)) ||
      contentOf(current, original, hashes) !== "foreign";
  }

  /**
   * Whether someone deleted what the transaction wrote. Null in `#written`
   * stands for a file that the transaction itself took away.
   */
  #isDeleted(path: string): boolean {
    return (
      Boolean(this.#written.get(path)) &&
      !this.#isTracked(path) &&
      !isNeeded(path, this.#files.get(path)?.bytes ?? null) &&
      !existsSync(path)
    );
  }

  /** Remembers where an edit is that could not stay at its path. */
  #change(action: () => void): void {
    try {
      action();
    } catch (error) {
      if (error instanceof FileConflict) this.#keepEdit(error);
      throw error;
    }
  }

  #keepEdit({ path, copy }: FileConflict): void {
    if (copy !== null && !this.#edits.some((edit) => edit.copy === copy))
      this.#edits.push({ path, original: null, copy });
  }

  /** A command may change a file in a snapshot at any time. */
  #checkOf(
    file: string,
    expected = this.#written.has(file)
      ? this.#written.get(file)!
      : (this.#files.get(file)?.bytes ?? null),
  ): ChangeOptions {
    if (this.#isTracked(file)) return { id: this.#id };
    this.#turn += 1;
    return {
      id: this.#id,
      aside: {
        turn: this.#turn,
        path: this.#journal.asidePath(file, this.#turn),
      },
      accepts: (current) =>
        expected === null
          ? current === null
          : (current?.equals(expected) ?? false),
    };
  }

  #prepare(path: string, content: Buffer | null): string {
    const file = resolve(path);
    this.#announce([[file, content]]);
    this.#options.beforeChange?.(file);
    return file;
  }

  /** Saves the originals and the plan before the first change. */
  #announce(changes: [file: string, content: string | Buffer | null][]): void {
    this.#save(changes.map(([file]) => file));
    if (!this.#options.journal) return;
    this.#journal.record(
      changes.map(([file, content]) => [
        file,
        content === null ? null : sha256(content),
      ]),
    );
  }

  #isCovered(path: string): boolean {
    let folder = path;
    while (dirname(folder) !== folder) {
      if (this.#folders.has(folder)) return true;
      folder = dirname(folder);
      if (this.#files.get(folder) === null) return true;
    }
    return false;
  }

  #save(paths: readonly string[], tracked: string[] = []): void {
    this.#assertActive();
    const known = new Set(this.#files.keys());
    const knownParents = new Set(this.#missingParents);
    for (const path of paths) this.#saveOne(path);
    this.#journal.save(
      [...this.#files].filter(
        // A command can create a file or a folder at a tracked path.
        ([path, saved]) =>
          !known.has(path) && (saved !== null || !tracked.includes(path)),
      ),
      {
        tracked,
        folders: [
          ...[...this.#missingParents].filter(
            (folder) => !knownParents.has(folder),
          ),
          ...tracked.filter((path) => this.#files.get(path) === null),
        ],
      },
    );
  }

  #saveOne(path: string): void {
    if (this.#files.has(path) || this.#isCovered(path)) return;
    if (!existsSync(path)) {
      this.#files.set(path, null);
      let parent = dirname(path);
      while (!existsSync(parent)) {
        this.#missingParents.add(parent);
        parent = dirname(parent);
      }
      this.#recordParentModes(parent);
      return;
    }
    this.#recordParentModes(dirname(path));
    if (!statSync(path).isDirectory()) {
      this.#files.set(path, readSaved(path));
      return;
    }
    const tree = listTree(path);
    for (const file of tree.files) {
      if (!this.#files.has(file)) this.#files.set(file, readSaved(file));
    }
    for (const folder of tree.folders) {
      this.#existingFolders.set(folder, statSync(folder).mode);
    }
    this.#folders.add(path);
  }

  #recordParentModes(start: string): void {
    let folder = start;
    while (
      dirname(folder) !== folder &&
      !this.#parentModes.has(folder) &&
      !this.#existingFolders.has(folder)
    ) {
      if (isFolder(folder)) {
        this.#parentModes.set(folder, statSync(folder).mode);
      }
      folder = dirname(folder);
    }
  }

  #restoreAll(): void {
    const problems: unknown[] = [];
    const attempt = (action: () => void) => {
      try {
        action();
      } catch (error) {
        problems.push(error);
      }
    };

    // A failed install may leave folders that their owner cannot open.
    const unlock = (folder: string) => {
      const mode = statSync(folder).mode;
      const original =
        this.#existingFolders.get(folder) ??
        this.#parentModes.get(folder) ??
        mode;
      const next = original | OWNER_ACCESS;
      if (mode !== original || (mode & OWNER_ACCESS) !== OWNER_ACCESS) {
        attempt(() => chmodSync(folder, next));
      }
    };

    // A short path is above the longer ones, so it has to open first.
    for (const folder of [
      ...new Set([...this.#parentModes.keys(), ...this.#missingParents]),
    ].sort()) {
      attempt(() => {
        if (isFolder(folder)) unlock(folder);
      });
    }
    for (const folder of this.#folders) {
      attempt(() => {
        const tree = listTree(folder, unlock);
        for (const file of tree.files) {
          if (!this.#files.has(file)) attempt(() => rmSync(file));
        }
        // Children come after their parents, so delete from the end.
        for (const child of tree.folders.reverse()) {
          if (!this.#existingFolders.has(child)) {
            attempt(() => removeIfEmpty(child));
          }
        }
      });
    }
    // The newest first, because each one replaces what came after it.
    for (const entry of [...this.#aside].reverse()) {
      const { path, file } = entry;
      attempt(() => {
        const accepts = this.#acceptsOwn(path);
        const copies = this.#isDeleted(path)
          ? [dropForGood(file, path, accepts)]
          : existsSync(file)
            ? bringBack(file, path, { id: this.#id, accepts })
            : [];
        for (const copy of copies)
          if (copy !== null) this.#edits.push({ path, original: null, copy });
        this.#aside.delete(entry);
      });
    }
    const kept: [string, SavedFile | null][] = [];
    for (const [path, saved] of this.#files) {
      attempt(() => {
        const original = saved?.bytes ?? null;
        if (this.#isDeleted(path)) {
          if (saved !== null) kept.push([path, saved]);
          return;
        }
        try {
          restoreFile(path, saved, {
            id: this.#id,
            // The edit of someone else stays in a file that no snapshot covers.
            accepts: this.#isTracked(path) ? undefined : this.#acceptsOwn(path),
          });
        } catch (error) {
          if (!(error instanceof FileConflict)) throw error;
          this.#keepEdit(error);
          if (stateOf(path, original, new Set()) !== "original")
            kept.push([path, saved]);
        }
      });
    }
    for (const folder of this.#existingFolders.keys()) {
      attempt(() => mkdirSync(folder, { recursive: true }));
    }
    for (const [folder, mode] of [...this.#existingFolders].reverse()) {
      attempt(() => {
        if (statSync(folder).mode !== mode) chmodSync(folder, mode);
      });
    }
    for (const [folder, mode] of [...this.#parentModes].sort(([a], [b]) =>
      b.localeCompare(a),
    )) {
      attempt(() => {
        if (isFolder(folder) && statSync(folder).mode !== mode) {
          chmodSync(folder, mode);
        }
      });
    }
    for (const folder of [...this.#missingParents].sort().reverse()) {
      attempt(() => removeIfEmpty(folder));
    }
    // The journal of an open transaction stays until #finishSignal().
    if (this.#state === "interrupted" && !this.#raised) return;
    if (problems.length === 0) {
      this.#kept = [...this.#journal.keep(kept), ...this.#edits];
    } else {
      this.#journal.abandon();
      throw new AggregateError(
        problems,
        `Design-Kit could not restore every file:\n${problems.map((problem) => `  - ${problem instanceof Error ? problem.message : String(problem)}`).join("\n")}`,
      );
    }
  }

  #isTracked(path: string): boolean {
    let folder = path;
    while (!this.#tracked.has(folder)) {
      if (dirname(folder) === folder) return false;
      folder = dirname(folder);
    }
    return true;
  }
}

/**
 * Saves `paths`, runs `action`, and commits. When `action` throws, it restores
 * the files and throws the same error.
 */
export async function withFileTransaction<T>(
  paths: readonly string[],
  action: (transaction: FileTransaction) => T | Promise<T>,
  options?: FileTransactionOptions,
): Promise<T> {
  const transaction = new FileTransaction(options);
  try {
    transaction.snapshot(...paths);
    const value = await action(transaction);
    transaction.commit();
    reportKept(transaction.kept);
    return value;
  } catch (error) {
    transaction.rollback();
    if (error instanceof FileConflict && error.copy === null) {
      // The rollback decides where the edit goes.
      const copy = transaction.kept.find(
        (kept) => kept.path === error.path && kept.copy !== undefined,
      )?.copy;
      if (copy !== undefined) throw new FileConflict(error.path, copy);
    }
    throw error;
  }
}

/** For a transaction whose caller cannot say it. */
function reportKept(files: readonly KeptFile[]): void {
  for (const { path, original, copy } of files) {
    console.error(
      copy !== undefined
        ? `${path} changed while Design-Kit replaced it. The file with that change is ${copy}.`
        : `${path} ${existsSync(path) ? "changed while the command ran, so it keeps its new content" : "was deleted while the command ran, so it stays deleted"}.${original === null ? "" : ` The version from before the command is in ${original}.`}`,
    );
  }
}

/** Sends the signal again, now that the default action applies to it. */
function raiseSignal(signal: NodeJS.Signals): void {
  process.kill(process.pid, signal);
}
