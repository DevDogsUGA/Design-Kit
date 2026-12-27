/**
 * The branch that GitHub Pages shows. Each push replaces it with one commit
 * without a parent, so its history does not grow.
 *
 * Git runs in a repository of its own, without the settings, hooks, filters and
 * logins of this computer. It never adds a folder by itself. It gets a list of
 * plain files, so no `.gitattributes` or `.git` in them has an effect.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "../core/transaction";
import { plainText } from "../gate/decide";
import { PublishError, shownName } from "./errors";
import { walk } from "./files";

export const SITE_BRANCH = "design-review-pages";
const REF = `refs/heads/${SITE_BRANCH}`;

export interface CheckedOutSite {
  /** A new folder with the files of the branch, or without any. */
  folder: string;
  /** The commit that the files are from. Null when there is no branch yet. */
  tip: string | null;
}

export interface SiteBranch {
  checkOut(): Promise<CheckedOutSite>;
  /**
   * "lost": the branch changed since `checkOut`, and stays as it is now. Start
   * again from `checkOut`, because the new files are not in this folder.
   */
  push(
    site: CheckedOutSite,
    message: string,
  ): Promise<"pushed" | "unchanged" | "lost">;
}

export interface SiteBranchOptions {
  /** An address or a folder. */
  remote: string;
  /** For `https:` only. It never becomes an argument or a file. */
  token?: string;
  /** An empty folder for the repository and the files. The caller deletes it. */
  folder: string;
}

/** They would name another repository, other settings or a program. */
const NOT_INHERITED = {
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_PREFIX: undefined,
  GIT_NAMESPACE: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_CONFIG: undefined,
  GIT_CONFIG_PARAMETERS: undefined,
  GIT_ASKPASS: undefined,
  SSH_ASKPASS: undefined,
  GITHUB_TOKEN: undefined,
  GH_TOKEN: undefined,
};

/** The account of GitHub Actions. */
const NAME = "github-actions[bot]";
const EMAIL = "41898282+github-actions[bot]@users.noreply.github.com";

export async function createSiteBranch({
  remote,
  token,
  folder,
}: SiteBranchOptions): Promise<SiteBranch> {
  const store = join(folder, "store");
  const hooks = join(folder, "hooks");
  mkdirSync(hooks, { recursive: true });
  const login =
    token === undefined
      ? null
      : Buffer.from(`x-access-token:${token}`).toString("base64");
  const settings: [name: string, value: string][] = [
    ["core.hooksPath", hooks],
    // A link in the branch becomes a small text file.
    ["core.symlinks", "false"],
    ["core.fsmonitor", "false"],
    ["core.autocrlf", "false"],
    ["core.attributesFile", "/dev/null"],
    ["credential.helper", ""],
    ["gc.auto", "0"],
    ["maintenance.auto", "false"],
    ...(login === null
      ? []
      : [
          loginSetting(remote, login),
          // A server cannot send the login on to another one.
          ["http.followRedirects", "false"] satisfies [string, string],
        ]),
  ];
  const env = {
    ...NOT_INHERITED,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(
      settings.flatMap(([name, value], index) => [
        [`GIT_CONFIG_KEY_${index}`, name],
        [`GIT_CONFIG_VALUE_${index}`, value],
      ]),
    ),
    GIT_AUTHOR_NAME: NAME,
    GIT_AUTHOR_EMAIL: EMAIL,
    GIT_COMMITTER_NAME: NAME,
    GIT_COMMITTER_EMAIL: EMAIL,
  };
  const clean = (text: string) =>
    [token, login]
      .filter((secret) => secret !== undefined && secret !== null)
      .reduce((rest, secret) => rest.replaceAll(secret, "[token]"), text);

  const start = (
    args: readonly string[],
    more: { index?: string; input?: string; cwd?: string } = {},
  ) =>
    runCommand("git", [`--git-dir=${store}`, ...args], {
      cwd: more.cwd ?? folder,
      env: {
        ...env,
        ...(more.index !== undefined && { GIT_INDEX_FILE: more.index }),
      },
      ...(more.input !== undefined && { input: more.input }),
    });
  const failure = (
    command: string | undefined,
    { error, stderr }: Awaited<ReturnType<typeof start>>,
  ) =>
    new PublishError(
      "push-failed",
      `"git ${command}" failed. ${plainText(clean(error?.message ?? stderr), 500)}`,
      `The job needs contents: write, and no rule may stop it from replacing the branch ${SITE_BRANCH}.`,
    );
  const git: (...args: Parameters<typeof start>) => Promise<string> = async (
    args,
    more,
  ) => {
    const output = await start(args, more);
    if (output.status !== 0) throw failure(args[0], output);
    return output.stdout.trim();
  };

  /** The commit of the branch at the remote. */
  const readTip = async (): Promise<string | null> => {
    const lines = (await git(["ls-remote", remote, REF])).split("\n");
    const line = lines.find((text) => text.endsWith(`\t${REF}`));
    return line?.split("\t")[0] ?? null;
  };

  await git(["init", "--quiet", "--bare", "--template="]);
  // This file wins over a .gitattributes on the branch, so that Git writes the
  // bytes of each file as they are.
  mkdirSync(join(store, "info"), { recursive: true });
  writeFileSync(
    join(store, "info/attributes"),
    "* -text -eol -filter -ident -working-tree-encoding\n",
  );
  let tries = 0;

  return {
    checkOut: async () => {
      tries += 1;
      const site = join(folder, `site-${tries}`);
      mkdirSync(site);
      if ((await readTip()) === null) return { folder: site, tip: null };
      await git([
        ...["fetch", "--quiet", "--depth=1", "--no-tags"],
        ...[remote, `+${REF}:${REF}`],
      ]);
      // The branch can move between the two commands, so this asks what came.
      const tip = await git(["rev-parse", "--verify", `${REF}^{commit}`]);
      const index = join(folder, `index-${tries}`);
      await git(["read-tree", tip], { index });
      await git([`--work-tree=${site}`, "checkout-index", "--all"], {
        index,
        cwd: site,
      });
      return { folder: site, tip };
    },

    push: async ({ folder: site, tip }, message) => {
      const tree = await writeTree(site, git, join(folder, `new-${tries}`));
      if (tip !== null && tree === (await git(["rev-parse", `${tip}^{tree}`])))
        return "unchanged";
      const commit = await git(["commit-tree", tree, "-m", message]);
      const output = await start([
        ...["push", "--quiet", "--no-verify"],
        // Without a commit after the colon, the branch must not exist.
        `--force-with-lease=${REF}:${tip ?? ""}`,
        ...[remote, `${commit}:${REF}`],
      ]);
      if (output.status === 0) return "pushed";
      // Two pushes in the same moment can end before the branch has moved.
      if (
        /stale info|cannot lock ref|incorrect old value/i.test(output.stderr) ||
        (await readTip()) !== tip
      )
        return "lost";
      throw failure("push", output);
    },
  };
}

/** GitHub's own checkout action logs in with the same header. */
function loginSetting(remote: string, login: string): [string, string] {
  const url = URL.canParse(remote) ? new URL(remote) : null;
  if (url?.protocol !== "https:")
    throw new Error("A token needs an address that starts with https://.");
  return [`http.${url.origin}/.extraheader`, `AUTHORIZATION: basic ${login}`];
}

/** Every file gets the mode of a plain file, and its bytes stay as they are. */
async function writeTree(
  site: string,
  git: (
    args: readonly string[],
    more?: { index?: string; input?: string; cwd?: string },
  ) => Promise<string>,
  index: string,
): Promise<string> {
  const paths: string[] = [];
  for (const { path, kind } of walk(site)) {
    if (kind === "folder") continue;
    // Git reads one name on each line, and a quote as the start of a code.
    if (kind === "other" || /["\n\r\ufffd]/.test(path))
      throw new PublishError(
        "site-invalid",
        `The branch ${SITE_BRANCH} has the file ${shownName(path)}, which Design-Kit cannot keep.`,
        "Delete the file from the branch.",
      );
    paths.push(path);
  }
  const hashes =
    paths.length === 0
      ? []
      : (
          await git(["hash-object", "-w", "--no-filters", "--stdin-paths"], {
            input: `${paths.join("\n")}\n`,
            cwd: site,
          })
        ).split("\n");
  if (hashes.length !== paths.length)
    throw new Error("Git did not read every file of the site.");
  await git(["read-tree", "--empty"], { index });
  await git(["update-index", "-z", "--index-info"], {
    index,
    input: paths
      .map((path, at) => `100644 ${hashes[at] ?? ""}\t${path}\0`)
      .join(""),
  });
  return git(["write-tree"], { index });
}
