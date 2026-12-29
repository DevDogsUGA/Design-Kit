/** Reads from Git in a folder that may hold the files of a stranger. */
import { runCommand } from "../core/transaction";

/** A Git hook sets these, and they would name another repository or index. */
export const NO_REPOSITORY = {
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_PREFIX: undefined,
};

/** Throws when the command fails. `input` goes to its standard input. */
export async function readGit(
  cwd: string,
  args: readonly string[],
  input?: string,
): Promise<string> {
  const { status, stdout, stderr, error } = await runCommand("git", args, {
    cwd,
    env: { ...NO_REPOSITORY, GIT_OPTIONAL_LOCKS: "0" },
    ...(input !== undefined && { input }),
  });
  if (status !== 0)
    throw new Error(
      `"git ${args[0]}" failed in ${cwd}. ${error?.message ?? stderr.trim()}`,
    );
  return stdout;
}
