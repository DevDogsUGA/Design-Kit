/**
 * Puts the files of two commits into temporary worktrees, outside the repository,
 * for the time of one job. Nothing that the repository or a commit names runs:
 * no hook, no filter such as the one of Git LFS, and no file system monitor.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import spawn from "cross-spawn";
import { runCommand } from "../core/transaction";
import { NO_REPOSITORY, readGit } from "./git";

export interface Commits {
  base: string;
  head: string;
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * `job` gets the folder of each commit. Both folders and Git's entries for them
 * are gone afterwards, also after an error or a stop signal.
 */
export async function withCheckouts<T>(
  repository: string,
  { base, head }: Commits,
  job: (folders: Commits) => Promise<T>,
): Promise<T> {
  const folder = realpathSync.native(
    mkdtempSync(join(tmpdir(), "design-kit-gate-")),
  );
  const added: string[] = [];
  const cleanUp = () => {
    for (const path of added.splice(0)) {
      const { status } = spawn.sync(
        "git",
        ["worktree", "remove", "--force", "--force", path],
        {
          cwd: repository,
          env: { ...process.env, ...NO_REPOSITORY },
          stdio: "ignore",
        },
      );
      if (status !== 0)
        console.error(
          `Git could not remove the temporary worktree ${path}. Run "git worktree prune".`,
        );
    }
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  };
  const stop = (signal: NodeJS.Signals) => {
    cleanUp();
    for (const name of SIGNALS) process.off(name, stop);
    process.kill(process.pid, signal);
  };
  for (const name of SIGNALS) process.on(name, stop);

  async function checkOut(name: string, commit: string): Promise<string> {
    const path = join(folder, name);
    await git(repository, folder, [
      ...["worktree", "add", "--quiet", "--detach", "--no-checkout"],
      ...[path, commit],
    ]);
    added.push(path);
    // A config file can have a part for this worktree alone, so this reads the
    // names of the filters again.
    await git(path, folder, ["reset", "--quiet", "--hard", commit]);
    return path;
  }

  try {
    mkdirSync(join(folder, "hooks"));
    return await job({
      base: await checkOut("base", base),
      head: await checkOut("head", head),
    });
  } finally {
    for (const name of SIGNALS) process.off(name, stop);
    cleanUp();
  }
}

/**
 * Gets two commits from GitHub, as the step of `design-review.yml` does. Git asks
 * for the login only when it needs one, and reads it from GITHUB_TOKEN. So the
 * token is in no argument and in no file.
 */
export async function fetchCommits(
  repository: string,
  { base, head }: Commits,
): Promise<void> {
  const login =
    '!f() { echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f';
  // A depth would cut the history off in the whole clone of a person.
  const isShallow =
    (
      await readGit(repository, ["rev-parse", "--is-shallow-repository"])
    ).trim() === "true";
  const { status, stderr, error } = await runCommand(
    "git",
    [
      ...["-c", "credential.helper=", "-c", `credential.helper=${login}`],
      ...["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"],
      ...["fetch", "--quiet", "--no-tags", "--no-recurse-submodules"],
      ...(isShallow ? ["--depth=1"] : []),
      ...["origin", head, base],
    ],
    { cwd: repository, env: { ...NO_REPOSITORY, GIT_TERMINAL_PROMPT: "0" } },
  );
  if (status !== 0)
    throw new Error(
      `Git could not fetch the commits ${head} and ${base}. ${error?.message ?? stderr.trim()}`,
    );
}

async function git(
  cwd: string,
  folder: string,
  args: readonly string[],
): Promise<void> {
  const env = { ...NO_REPOSITORY, ...(await readOverrides(cwd, folder)) };
  const { status, stderr, error } = await runCommand("git", args, { cwd, env });
  if (status !== 0)
    throw new Error(
      `"git ${args[0]}" failed in ${cwd}. ${error?.message ?? stderr.trim()}`,
    );
}

/**
 * Settings as variables, because a name in `git -c` cannot have an equals sign.
 * They come after the ones that the environment has already.
 */
async function readOverrides(
  cwd: string,
  folder: string,
): Promise<Record<string, string>> {
  const { status, stdout, stderr, error } = await runCommand(
    "git",
    ["config", "--null", "--name-only", "--get-regexp", "^(filter|hook)\\."],
    { cwd, env: NO_REPOSITORY },
  );
  // Git ends with 1 when no name matches.
  if (status !== 0 && status !== 1)
    throw new Error(
      `Git cannot read its settings in ${cwd}. ${error?.message ?? stderr.trim()}`,
    );
  const parts = new Set(
    stdout.split("\0").flatMap((name) => {
      const end = name.lastIndexOf(".");
      return end > name.indexOf(".") ? [name.slice(0, end)] : [];
    }),
  );
  const settings: [name: string, value: string][] = [
    // A link becomes a small text file, so that nothing leads out of the folder.
    ["core.symlinks", "false"],
    ["core.hooksPath", join(folder, "hooks")],
    ["core.fsmonitor", "false"],
    ["core.autocrlf", "false"],
    // With it, files that the person left out would be missing here too.
    ["core.sparseCheckout", "false"],
    ["submodule.recurse", "false"],
    ...[...parts].flatMap((part): [string, string][] =>
      part.startsWith("hook.")
        ? [[`${part}.enabled`, "false"]]
        : [
            [`${part}.smudge`, ""],
            [`${part}.clean`, ""],
            [`${part}.process`, ""],
            [`${part}.required`, "false"],
          ],
    ),
  ];
  const first = Number(process.env.GIT_CONFIG_COUNT || 0);
  return Object.fromEntries([
    ["GIT_CONFIG_COUNT", String(first + settings.length)],
    ...settings.flatMap(([name, value], index) => [
      [`GIT_CONFIG_KEY_${first + index}`, name],
      [`GIT_CONFIG_VALUE_${first + index}`, value],
    ]),
  ]);
}
