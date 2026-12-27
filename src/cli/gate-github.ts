import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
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
  readGitHubHead,
} from "../host/github";
import { HostError } from "../host/types";
import { createGitHubPulls } from "../publish/pulls";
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
 * the review waits, because a person sees that in the status.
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
      gatekeeper: createGitHubGatekeeper(host),
      url: options.pageUrl ?? runUrlOf(env),
      save,
      withFiles: async (change, attempt, use) => {
        const commits = { base: change.base.commit, head: change.head };
        if (attempt === 1) {
          await checkFolder(base, commits.base, "--base-dir");
          await checkFolder(head, commits.head, "--head-dir");
          return use(await readFiles(change, { base, head }));
        }
        // The folders have the commits of the first try.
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
          : "Run the job again. This run set no result.",
    });
  } finally {
    // The page must not show a result that no status stands for.
    if (isUnproven && out !== null) rmSync(out, { force: true });
  }
}

/**
 * The files have to belong to the commit that gets the status. Someone can push
 * between the checkout and this command.
 */
async function checkFolder(
  folder: string,
  commit: string,
  flag: string,
): Promise<void> {
  const found = (
    await readGit(folder, ["rev-parse", "--verify", "HEAD^{commit}"])
  ).trim();
  if (found !== commit)
    throw new Error(
      `The folder of ${flag} has the commit ${found}, and GitHub names ${commit}. Nothing was checked. A newer run has the right files.`,
    );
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
