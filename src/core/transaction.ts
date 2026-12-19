import type { ChildProcess, StdioOptions } from "node:child_process";
import { createHash } from "node:crypto";
import {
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

/** Children that a transaction stops before it restores files on a signal. */
const runningChildren = new Set<ChildProcess>();

/**
 * Runs a command without a shell and resolves when it ends. It never rejects.
 * `cross-spawn` finds the `.cmd` files that npm, pnpm, and yarn use on Windows.
 */
export function runCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions = {},
): Promise<CommandOutput> {
  const { cwd, env, input } = options;
  return new Promise((done) => {
    const child = spawn(command, [...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: options.stdio ?? [
        input === undefined ? "ignore" : "pipe",
        "pipe",
        "pipe",
      ],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let error: Error | undefined;
    const finish = (status: number | null, signal: NodeJS.Signals | null) => {
      runningChildren.delete(child);
      done({
        status: error ? null : status,
        signal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        ...(error && { error }),
      });
    };

    runningChildren.add(child);
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (cause) => {
      error = cause;
      // A command that never started may not emit "close".
      if (child.pid === undefined) finish(null, null);
    });
    child.on("close", finish);
    if (input !== undefined) {
      // A command that exits without reading stdin closes the pipe early.
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    }
  });
}

export interface FileTransactionOptions {
  /**
   * Runs before each change that goes through the transaction. Tests throw
   * here to make one step fail.
   */
  beforeChange?: (path: string) => void;
  /** Ends the process after a signal. Default: sends the signal again. */
  raise?: (signal: NodeJS.Signals) => void;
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

const SIGNALS = ["SIGINT", "SIGTERM"] as const;
/** How long a signal waits for child processes to stop writing files. */
const CHILD_EXIT_TIMEOUT_MS = 5000;
const SKIPPED_FOLDERS = new Set(["node_modules", ".git"]);

/**
 * Keeps the original bytes of files so that a failed command can put them back.
 *
 * Call `snapshot` for every file or folder that other code may change, such as
 * the files that `shadcn` writes. `write`, `remove`, and `move` take their own
 * snapshots. SIGINT and SIGTERM restore the files and then end the process.
 * Every transaction must end with `commit` or `rollback`, because both remove
 * the signal handlers.
 */
export class FileTransaction {
  readonly #options: FileTransactionOptions;
  /** Original files. Null marks a path that did not exist. */
  readonly #files = new Map<string, SavedFile | null>();
  /** Folders whose whole content is in the snapshot. */
  readonly #folders = new Set<string>();
  /** Every folder that existed inside `#folders`. */
  readonly #existingFolders = new Set<string>();
  /** Folders above a missing path that did not exist either. */
  readonly #missingParents = new Set<string>();
  #state: "active" | "interrupted" | "committed" | "rolled-back" = "active";
  #raised = false;

  constructor(options: FileTransactionOptions = {}) {
    this.#options = options;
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
  }

  /**
   * Restores every saved file, and deletes every file and folder created since
   * the snapshot. A second call does nothing.
   */
  rollback(): void {
    if (this.#state === "committed" || this.#state === "rolled-back") return;
    this.#state = "rolled-back";
    this.#detach();
    this.#restoreAll();
  }

  readonly #onSignal = (signal: NodeJS.Signals): void => {
    if (this.#state !== "active") return;
    this.#state = "interrupted";

    const finish = () => {
      if (this.#raised) return;
      this.#raised = true;
      clearTimeout(timer);
      this.#detach();
      try {
        // A child may have written more files before it stopped.
        this.#restoreAll();
      } finally {
        (this.#options.raise ?? raiseSignal)(signal);
      }
    };
    const timer = setTimeout(finish, CHILD_EXIT_TIMEOUT_MS);

    const children = [...runningChildren];
    if (children.length === 0) return finish();
    try {
      this.#restoreAll();
    } catch {
      // finish() tries again and reports the error.
    }
    let remaining = children.length;
    for (const child of children) {
      // "close" waits until no descendant holds the output pipes.
      child.once("close", () => {
        remaining -= 1;
        if (remaining === 0) finish();
      });
      child.kill(signal);
    }
  };

  #detach(): void {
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
      return;
    }
    if (!statSync(path).isDirectory()) {
      this.#files.set(path, readSaved(path));
      return;
    }
    const tree = listTree(path);
    for (const file of tree.files) {
      if (!this.#files.has(file)) this.#files.set(file, readSaved(file));
    }
    for (const folder of tree.folders) this.#existingFolders.add(folder);
    this.#folders.add(path);
  }

  #restoreFile(path: string, saved: SavedFile | null): void {
    if (saved === null) {
      rmSync(path, { recursive: true, force: true });
      return;
    }
    if (isFile(path) && readFileSync(path).equals(saved.bytes)) return;
    if (existsSync(path) && !isFile(path)) rmSync(path, { recursive: true });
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

    for (const folder of this.#folders) {
      attempt(() => {
        const tree = listTree(folder);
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
    for (const folder of this.#existingFolders) {
      attempt(() => mkdirSync(folder, { recursive: true }));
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

/** Lists parents before children. It does not enter linked folders. */
function listTree(root: string): { files: string[]; folders: string[] } {
  const files: string[] = [];
  const folders: string[] = [];
  const visit = (folder: string) => {
    folders.push(folder);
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
