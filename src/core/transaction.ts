import type { ChildProcess, StdioOptions } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import spawn from "cross-spawn";

/** Returns the lowercase hex SHA-256 hash of `content`. */
export function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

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

interface SavedFile {
  bytes: Buffer;
  mode: number;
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
/** Read, write, and enter permission for the owner of a folder. */
const OWNER_ACCESS = 0o700;
const OWNER_READ_WRITE = 0o600;
const SKIPPED_FOLDERS = new Set(["node_modules", ".git"]);

/**
 * Keeps the original bytes of files so that a failed command can put them back.
 *
 * Call `snapshot` for every file or folder that other code may change, such as
 * the files that `shadcn` writes. `write`, `remove`, and `move` take their own
 * snapshots. SIGINT, SIGTERM, and SIGHUP stop the commands that `runCommand`
 * started, restore the files, and then end the process.
 * Every transaction must end with `commit` or `rollback`, because both remove
 * the signal handlers.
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
  #state: "active" | "interrupted" | "committed" | "rolled-back" = "active";
  #raised = false;

  constructor(options: FileTransactionOptions = {}) {
    this.#options = options;
    activeTransactions.add(this);
    for (const signal of SIGNALS) process.on(signal, this.#onSignal);
  }

  /**
   * Saves files and folders. Folders are saved with everything inside them,
   * except `node_modules` and `.git`. A path that does not exist is recorded as
   * missing. A path that is already saved keeps its first snapshot.
   */
  snapshot(...paths: string[]): void {
    for (const path of paths) this.#save(resolve(path));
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

  /** Writes a file and creates its folder. */
  write(path: string, content: string | Buffer): void {
    const file = this.#prepare(path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }

  remove(path: string): void {
    rmSync(this.#prepare(path), { force: true });
  }

  /** Moves a file. `content` replaces its text at the new path. */
  move(from: string, to: string, content?: string | Buffer): void {
    this.write(to, content ?? readFileSync(from));
    this.remove(from);
  }

  /** Puts one file back to its original state, and keeps the rest. */
  restore(path: string): void {
    const file = resolve(path);
    this.original(file);
    this.#restoreFile(file, this.#files.get(file) ?? null);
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

  /** Keeps every change. Throws after a signal, because the files are back. */
  commit(): void {
    if (this.#state === "interrupted") {
      throw new Error("A signal stopped the transaction.");
    }
    this.#assertActive();
    this.#state = "committed";
    this.#detach();
    for (const running of [...runningChildren]) {
      if (!isRunning(running)) runningChildren.delete(running);
    }
  }

  /**
   * Restores every saved file, and deletes every file and folder created since
   * the snapshot. A second call does nothing.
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

  #prepare(path: string): string {
    this.#assertActive();
    const file = resolve(path);
    this.#save(file);
    this.#options.beforeChange?.(file);
    return file;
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

  #save(path: string): void {
    this.#assertActive();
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

  #restoreFile(path: string, saved: SavedFile | null): void {
    if (saved === null) {
      removeTree(path);
      return;
    }
    if (isFile(path)) {
      const sameMode = statSync(path).mode === saved.mode;
      if (!sameMode) chmodSync(path, saved.mode | OWNER_READ_WRITE);
      if (!readFileSync(path).equals(saved.bytes)) {
        writeFileSync(path, saved.bytes);
      }
      if (!sameMode) chmodSync(path, saved.mode);
      return;
    }
    if (existsSync(path)) removeTree(path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, saved.bytes, { mode: saved.mode });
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
    for (const [path, saved] of this.#files) {
      attempt(() => this.#restoreFile(path, saved));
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
    if (problems.length > 0) {
      throw new AggregateError(
        problems,
        `Design-Kit could not restore every file:\n${problems.map((problem) => `  - ${problem instanceof Error ? problem.message : String(problem)}`).join("\n")}`,
      );
    }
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
    return value;
  } catch (error) {
    transaction.rollback();
    throw error;
  }
}

/** Sends the signal again, now that the default action applies to it. */
function raiseSignal(signal: NodeJS.Signals): void {
  process.kill(process.pid, signal);
}

function readSaved(file: string): SavedFile {
  return { bytes: readFileSync(file), mode: statSync(file).mode };
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** False for a link to a folder. */
function isFolder(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** Deletes a file or folder, including folders that their owner cannot open. */
function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    const unlock = (folder: string) => {
      chmodSync(folder, OWNER_ACCESS);
      for (const name of readdirSync(folder)) {
        if (isFolder(join(folder, name))) unlock(join(folder, name));
      }
    };
    if (isFolder(path)) unlock(path);
    rmSync(path, { recursive: true, force: true });
  }
}

/**
 * Lists parents before children. It does not enter linked folders. `onFolder`
 * runs before each folder is read.
 */
function listTree(
  root: string,
  onFolder?: (folder: string) => void,
): { files: string[]; folders: string[] } {
  const files: string[] = [];
  const folders: string[] = [];
  const visit = (folder: string) => {
    folders.push(folder);
    onFolder?.(folder);
    for (const name of readdirSync(folder)) {
      if (SKIPPED_FOLDERS.has(name)) continue;
      const path = join(folder, name);
      if (lstatSync(path).isDirectory()) visit(path);
      else if (isFile(path)) files.push(path);
    }
  };
  if (existsSync(root)) visit(root);
  return { files, folders };
}

function removeIfEmpty(folder: string): void {
  if (existsSync(folder) && readdirSync(folder).length === 0) {
    rmdirSync(folder);
  }
}
