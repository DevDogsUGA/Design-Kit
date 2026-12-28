import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  CommandResult,
  Diagnostic,
  SharedCliOptions,
} from "../core/cli-types";
import { packageRoot } from "../core/package-root";
import { HostError } from "../host/types";
import { unpackArchive } from "../publish/archive";
import { createSiteBranch } from "../publish/branch";
import { type CheckedBundle, checkBundle } from "../publish/bundle-check";
import {
  PublishError,
  type PublishProblem,
  shownName,
} from "../publish/errors";
import { PUBLISH_LIMITS } from "../publish/files";
import {
  type NewPreview,
  type PublishJobResult,
  runPublishJob,
  type Sweep,
} from "../publish/job";
import { createGitHubPulls, type PullSource } from "../publish/pulls";
import {
  openSite,
  PULLS_FOLDER,
  pullOf,
  type PullFiles,
  readGate,
  readPage,
  sweepSite,
  writePull,
} from "../publish/site";
import { createResult, errorDiagnostic, refuse } from "./add";

/** Paths are relative to the current directory of the shell. */
export type PublishWork =
  | ({ kind: "folder"; site: string; pull: number } & PreviewSource)
  | { kind: "sweep-folder"; site: string; open: readonly number[] }
  | ({
      kind: "github";
      repository: Repository;
      runHead: string;
    } & PreviewSource)
  | {
      kind: "sweep-github";
      repository: Repository;
      remove: number | null;
    };

export interface Repository {
  owner: string;
  repo: string;
}

export interface PreviewSource {
  gate: string;
  bundle: { kind: "folder" | "archive"; path: string };
  /** Default: the page in this package. */
  page: string | undefined;
}

export interface PublishOptions extends SharedCliOptions {
  work: PublishWork;
}

/** Tests replace the network and the remote repository. */
export interface PublishDeps {
  env?: NodeJS.ProcessEnv;
  pulls?: PullSource;
  remote?: string;
}

const EXIT_CODES = {
  "gate-invalid": 2,
  "page-invalid": 2,
  "site-invalid": 2,
  "bundle-refused": 1,
  "wrong-pull": 1,
  "wrong-head": 1,
  "site-full": 1,
  "push-failed": 3,
} as const satisfies Record<PublishProblem, number>;

/**
 * Puts the review page and the bundle of a pull request into a site. With a
 * folder it only changes that folder. With GitHub it is the trusted job, and
 * pushes the branch that GitHub Pages shows.
 */
export async function runPublish(
  options: PublishOptions,
  deps: PublishDeps = {},
): Promise<CommandResult> {
  const { work } = options;
  const result = createResult("publish");
  const folder = realpathSync.native(
    mkdtempSync(join(tmpdir(), "design-kit-publish-")),
  );
  try {
    switch (work.kind) {
      case "folder": {
        const files = readFiles(work, folder);
        const pull = pullOf(files.gate);
        if (pull !== work.pull)
          throw new PublishError(
            "wrong-pull",
            `gate.json is for pull request ${pull}, and --pull names ${work.pull}. Nothing was published.`,
          );
        const site = resolve(work.site);
        mkdirSync(site, { recursive: true });
        const { isNew } = writePull(site, files, PUBLISH_LIMITS);
        return {
          ...result,
          [isNew ? "created" : "updated"]: [pathOf(pull)],
          ...describeBundle(files.bundle),
        };
      }
      case "sweep-folder": {
        const site = resolve(work.site);
        openSite(site);
        const removed = sweepSite(site, new Set(work.open));
        return { ...result, deleted: removed.map(pathOf) };
      }
      case "github":
      case "sweep-github":
        return await runOnGitHub(work, folder, result, deps);
    }
  } catch (error) {
    if (error instanceof PublishError)
      return refuse(result, EXIT_CODES[error.problem], toDiagnostic(error));
    if (error instanceof HostError)
      return refuse(result, 1, {
        ...errorDiagnostic("publish.host-failed", error.message),
        fix: "Run the job again. The site stays as it is until a run ends well.",
      });
    throw error;
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  }
}

const pathOf = (pull: number): string => `${PULLS_FOLDER}/${pull}`;

const toDiagnostic = ({ problem, message, fix }: PublishError): Diagnostic => ({
  ...errorDiagnostic(`publish.${problem}`, message),
  ...(fix !== undefined && { fix }),
});

/** Checks everything before anything of it goes into a site. */
function readFiles(
  { gate: gatePath, bundle: source, page }: PreviewSource,
  folder: string,
): PullFiles {
  const { gate, text } = readGate(resolve(gatePath));
  let bundleFolder = resolve(source.path);
  if (source.kind === "archive") {
    const archive = bundleFolder;
    bundleFolder = join(folder, "bundle");
    unpackArchive(archive, bundleFolder, PUBLISH_LIMITS);
  }
  const { apps, change } = gate;
  return {
    gate,
    gateText: text,
    page: readPage(
      page === undefined
        ? join(packageRoot(), "dist/review-page")
        : resolve(page),
    ),
    bundle: checkBundle(
      bundleFolder,
      { apps, head: change.head, base: change.base.commit },
      PUBLISH_LIMITS,
    ),
  };
}

const LONGEST_LIST = 20;

function describeBundle({
  leftOut,
  missing,
}: CheckedBundle): Pick<CommandResult, "skipped" | "diagnostics"> {
  const more = leftOut.length - LONGEST_LIST;
  return {
    skipped: [
      ...leftOut
        .slice(0, LONGEST_LIST)
        .map(({ path, reason }) => ({ path: shownName(path), reason })),
      ...(more > 0
        ? [{ path: `${more} more`, reason: "the list is too long" }]
        : []),
    ],
    diagnostics: missing.map((id) => ({
      id: "publish.no-bundle",
      severity: "warning",
      message: `The app ${id} has no bundle, so the page shows no previews of it.`,
    })),
  };
}

async function runOnGitHub(
  work: Extract<PublishWork, { kind: "github" | "sweep-github" }>,
  folder: string,
  result: CommandResult,
  deps: PublishDeps,
): Promise<CommandResult> {
  const token = (deps.env ?? process.env).GITHUB_TOKEN;
  if (!token)
    return refuse(result, 2, {
      ...errorDiagnostic(
        "publish.no-token",
        "The variable GITHUB_TOKEN is not set.",
      ),
      fix: "Give the token of the job to this step, with contents: write, pull-requests: read and pages: write.",
    });
  const { owner, repo } = work.repository;
  const pulls = deps.pulls ?? createGitHubPulls({ owner, repo, token, fetch });
  const job: NewPreview | Sweep =
    work.kind === "github"
      ? {
          kind: "publish",
          runHead: work.runHead,
          files: readFiles(work, folder),
        }
      : { kind: "sweep", remove: work.remove };
  const branchFolder = join(folder, "branch");
  mkdirSync(branchFolder);
  const done = await runPublishJob({
    pulls,
    branch: await createSiteBranch({
      folder: branchFolder,
      ...(deps.remote === undefined
        ? { remote: `https://github.com/${owner}/${repo}.git`, token }
        : { remote: deps.remote }),
    }),
    limits: PUBLISH_LIMITS,
    work: job,
  });
  const described = job.kind === "publish" && describeBundle(job.files.bundle);
  const report = describeJob(done, { ...result, ...described });
  if (!done.needsBuild) return report;
  const problem = await requestBuild(pulls);
  return problem === null
    ? report
    : {
        ...report,
        ok: false,
        exitCode: report.exitCode === 0 ? 1 : report.exitCode,
        diagnostics: [...report.diagnostics, problem],
      };
}

function describeJob(
  { preview, removed, unknown }: PublishJobResult,
  before: CommandResult,
): CommandResult {
  const result: CommandResult = {
    ...before,
    deleted: removed.map(pathOf),
    diagnostics: [
      ...before.diagnostics,
      ...unknown.map((pull): Diagnostic => ({
        id: "publish.unknown-pull",
        severity: "warning",
        message: `GitHub has no pull request ${pull}, so its folder stays.`,
      })),
    ],
  };
  switch (preview?.kind) {
    case undefined:
      return result;
    case "published":
      return {
        ...result,
        [preview.isNew ? "created" : "updated"]: [pathOf(preview.pull)],
      };
    case "closed":
    case "outdated":
      return {
        ...result,
        skipped: [
          {
            path: pathOf(preview.pull),
            reason:
              preview.kind === "closed"
                ? "the pull request is closed"
                : "the pull request has a newer commit",
          },
        ],
      };
    case "refused":
      return {
        ...result,
        ok: false,
        exitCode: EXIT_CODES[preview.error.problem],
        diagnostics: [...result.diagnostics, toDiagnostic(preview.error)],
      };
  }
}

/**
 * GitHub documents that a push with the token of a workflow starts no build of
 * a site from a branch. The files are on the branch by now, but nobody sees them
 * without the build. The next run asks again, also when it changes no file.
 */
async function requestBuild(pulls: PullSource): Promise<Diagnostic | null> {
  try {
    await pulls.requestBuild();
    return null;
  } catch (error) {
    if (!(error instanceof HostError)) throw error;
    return {
      ...errorDiagnostic(
        "publish.build-not-requested",
        `The files are on the branch, but GitHub took no request to build the site. ${error.message}`,
      ),
      fix: "Turn GitHub Pages on for the branch design-review-pages, and give the job pages: write. Then run the job again.",
    };
  }
}
