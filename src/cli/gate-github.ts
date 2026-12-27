import { appendFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CommandResult } from "../core/cli-types";
import {
  type AppsReading,
  checkNamedApps,
  listApps,
  readApps,
  readAppsSettings,
} from "../gate/apps";
import type { GateSettings } from "../gate/decide";
import { readGit } from "../gate/git";
import { runGateJob } from "../gate/job";
import { formatSummary } from "../gate/summary";
import {
  type Changes,
  readChanges,
  writeGateFile,
} from "../gate/write-gate-file";
import { createGitHubClient, createGitHubGatekeeper } from "../host/github";
import { type Change, HostError } from "../host/types";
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
    change: Change & { head: string },
  ): Promise<Files> => {
    await checkFolder(base, change.base.commit, "--base-dir");
    await checkFolder(head, change.head, "--head-dir");
    // The merge base can be older than the kit of an app.
    const roots = [base, installed];
    const folders =
      options.apps.length > 0
        ? await checkNamedApps(options.apps, roots)
        : await listApps(roots);
    const reading = await readApps({ base, head, installed, folders });
    const changes = await readChanges(
      head,
      { base: change.base.commit, head: change.head },
      reading,
    );
    return {
      ...reading,
      changes,
      settings: readAppsSettings(installed, folders),
    };
  };

  try {
    const job = await runGateJob<Files>({
      client: createGitHubClient({ ...host, number: options.pull }),
      gatekeeper: createGitHubGatekeeper(host),
      url: options.pageUrl ?? runUrlOf(env),
      readFiles,
    });
    if (job.kind === "outdated") {
      const text = `The pull request has a newer commit than ${job.head}, so this run set no status. The run for the new commit does.`;
      writeSummary(env, `${text}\n`);
      return { ...result, nextSteps: [text] };
    }
    const { change, decision, files } = job;
    const { changes, settings } = files;
    writeSummary(
      env,
      formatSummary({
        decision,
        notes: [...changes.notes, ...files.notes],
        withoutApproval: files.withoutApproval,
        head: change.head,
      }),
    );
    if (options.out !== undefined)
      writeFileSync(
        resolve(options.out),
        await writeGateFile(head, {
          ...{ host: "github", repository: options.repository, change },
          ...{ reading: files, changes, decision },
          authorCanApprove: settings.authorCanApprove,
          createdAt: (deps.now ?? (() => new Date()))(),
        }),
      );
    return {
      ...result,
      created: options.out === undefined ? [] : [options.out],
      gate: reportOf(change.base.commit, change.head, decision, files, [
        ...changes.notes,
        ...files.notes,
      ]),
    };
  } catch (error) {
    if (!(error instanceof HostError)) throw error;
    const { problem, message } = error;
    return refuse(result, 1, {
      ...errorDiagnostic("gate.host-failed", message),
      fix:
        problem.kind === "rate-limited"
          ? `GitHub takes requests again at ${problem.retryAt}. Run the job again then.`
          : "Run the job again. The status stays as it is until a run ends well.",
    });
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

function writeSummary(env: NodeJS.ProcessEnv, text: string): void {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text);
}
