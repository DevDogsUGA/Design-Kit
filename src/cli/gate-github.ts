import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { CommandResult } from "../core/cli-types";
import {
  type AppsReading,
  checkNamedApps,
  listApps,
  readApps,
  readAppsSettings,
} from "../gate/apps";
import { type Commits, fetchCommits, withCheckouts } from "../gate/checkouts";
import type { GateSettings } from "../gate/decide";
import { readGit } from "../gate/git";
import { type GateJobDecision, type ReadChange, runGateJob } from "../gate/job";
import { formatSummary } from "../gate/summary";
import {
  type Changes,
  readChanges,
  writeGateFile,
} from "../gate/write-gate-file";
import {
  createGitHubClient,
  createGitHubGatekeeper,
  listGitHubBelow,
  readGitHubHead,
} from "../host/github";
import { HostError } from "../host/types";
import { createGitHubPulls } from "../host/github-pulls";
import { findRepository } from "../review/repository";
import { createResult, errorDiagnostic, refuse } from "./add";
import { type GitHubGateOptions, reportOf } from "./gate";

/** Tests replace the network and the clock. */
export interface GitHubGateDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

type Files = AppsReading & {
  /** It is in a repository that has both commits. */
  folder: string;
  settings: GateSettings;
  changes: Changes;
};

/**
 * The trusted job. It runs in a checkout of the default branch, and the folders
 * of the pull request are data. It ends with 0 when it set the status, also when
 * the review waits, because a person sees that in the status. A recheck also ends
 * with 0 when the old success is still right.
 */
export async function runGitHubGate(
  options: GitHubGateOptions,
  deps: GitHubGateDeps = {},
): Promise<CommandResult> {
  const env = deps.env ?? process.env;
  const result = createResult("gate");
  const token = env.GITHUB_TOKEN;
  if (!token)
    return refuse(result, 2, {
      ...errorDiagnostic(
        "gate.no-token",
        "The variable GITHUB_TOKEN is not set.",
      ),
      fix: "Give the token of the job to this step, with statuses: write.",
    });
  const installed = findRepository(options.cwd)?.root;
  if (installed === undefined)
    return refuse(
      result,
      2,
      errorDiagnostic(
        "gate.no-repository",
        `${options.cwd} is in no checkout of the default branch.`,
      ),
    );
  const base = resolve(options.baseDir);
  const head = resolve(options.headDir);
  const [owner = "", repo = ""] = options.repository.split("/");
  const host = { owner, repo, token, fetch: deps.fetch ?? fetch };

  const readFiles = async (
    change: ReadChange,
    { base, head }: Commits,
  ): Promise<Files> => {
    // The merge base can be older than the kit of an app.
    const roots = [base, installed];
    const folders =
      options.apps.length > 0
        ? await checkNamedApps(options.apps, roots)
        : await listApps(roots);
    const reading = await readApps({
      ...{ base, head, installed, folders },
      defaultBranch: roots,
    });
    const changes = await readChanges(
      head,
      { base: change.base.commit, head: change.head },
      reading,
    );
    return {
      ...reading,
      folder: head,
      changes,
      settings: readAppsSettings(installed, folders),
    };
  };

  const out = options.out === undefined ? null : resolve(options.out);
  /** True while the file is there and no status stands for it. */
  let isUnproven = false;
  const save = async ({ change, decision, files }: GateJobDecision<Files>) => {
    if (out === null) return;
    const text = await writeGateFile(files.folder, {
      ...{ host: "github", repository: options.repository, change },
      ...{ reading: files, changes: files.changes, decision },
      authorCanApprove: files.settings.authorCanApprove,
      createdAt: (deps.now ?? (() => new Date()))(),
    });
    isUnproven = true;
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, text);
  };

  try {
    const pull = { ...host, number: options.pull };
    const job = await runGateJob<Files>({
      client: createGitHubClient(pull),
      readHead: () => readGitHubHead(pull),
      listOthers: async (commit) =>
        (await createGitHubPulls(host).listOpen())
          .filter(
            ({ number, head }) => head === commit && number !== options.pull,
          )
          .map(({ number }) => number),
      listBelow: () => listGitHubBelow(pull),
      gatekeeper: createGitHubGatekeeper(host),
      url: options.pageUrl ?? runUrlOf(env),
      isRecheck: options.recheck === true,
      save,
      withFiles: async (change, attempt, use) => {
        const commits = { base: change.base.commit, head: change.head };
        // Someone can push, or the merge base can move, between the checkout of
        // the folders and this command.
        if (
          attempt === 1 &&
          (await readCommit(base)) === commits.base &&
          (await readCommit(head)) === commits.head
        ) {
          await checkFiles(base, "--base-dir");
          await checkFiles(head, "--head-dir");
          return use(await readFiles(change, { base, head }));
        }
        await fetchCommits(installed, commits);
        return withCheckouts(installed, commits, async (folders) =>
          use(await readFiles(change, folders)),
        );
      },
    });
    if (job.kind !== "set") {
      const text =
        job.kind === "shared"
          ? job.text
          : `The pull request, its reviews or its merge base changed during each try, so the status of ${job.head} is pending. Run the check again.`;
      return withSummary(env, `${text}\n`, { ...result, nextSteps: [text] });
    }
    isUnproven = false;
    const { change, decision, files } = job;
    const { changes } = files;
    const summary = formatSummary({
      decision,
      notes: [...changes.notes, ...files.notes],
      withoutApproval: files.withoutApproval,
      head: change.head,
    });
    return withSummary(env, summary, {
      ...result,
      created: options.out === undefined ? [] : [options.out],
      gate: reportOf(change.base.commit, change.head, decision, files, [
        ...changes.notes,
        ...files.notes,
      ]),
    });
  } catch (error) {
    if (!(error instanceof HostError)) throw error;
    const { problem, message } = error;
    return refuse(result, 1, {
      ...errorDiagnostic("gate.host-failed", message),
      fix:
        problem.kind === "rate-limited"
          ? `GitHub takes requests again at ${problem.retryAt}. Run the job again then.`
          : "Run the job again. This run has no result. Look at the status before you merge, because GitHub may still show a success that is not right.",
    });
  } finally {
    // The page must not show a result that no status stands for.
    if (isUnproven && out !== null) rmSync(out, { force: true });
  }
}

const readCommit = async (folder: string): Promise<string> =>
  (await readGit(folder, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();

/** The files have to belong to the commit that gets the status. */
async function checkFiles(folder: string, flag: string): Promise<void> {
  const changed = await readGit(folder, [
    ...["diff-index", "--cached", "--name-only", "-z", "HEAD", "--"],
  ]);
  if (changed !== "")
    throw new Error(
      `The folder of ${flag} does not have the files of its commit.`,
    );
}

/** The page of this run on GitHub. */
function runUrlOf(env: NodeJS.ProcessEnv): string | undefined {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = env;
  return GITHUB_SERVER_URL && GITHUB_REPOSITORY && GITHUB_RUN_ID
    ? `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
    : undefined;
}

/** The status is set by now, so a summary that fails is only a warning. */
function withSummary(
  env: NodeJS.ProcessEnv,
  text: string,
  result: CommandResult,
): CommandResult {
  if (!env.GITHUB_STEP_SUMMARY) return result;
  try {
    appendFileSync(env.GITHUB_STEP_SUMMARY, text);
    return result;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ...result,
      diagnostics: [
        ...result.diagnostics,
        {
          id: "gate.no-summary",
          severity: "warning",
          message: `The page of the run has no summary. ${reason}`,
        },
      ],
    };
  }
}
