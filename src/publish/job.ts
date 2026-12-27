/**
 * The trusted job that changes the published site. Each try starts from the
 * branch as it is now, in this order:
 *
 * 1. It lists the open pull requests.
 * 2. It removes the folder of each one that is closed. The list alone removes
 *    nothing: the host has to say "closed" for each number.
 * 3. It writes the folder of the new preview, when the pull request is open and
 *    the commit of the build is still its newest one.
 * 4. It reads the list again, and then pushes, unless the branch moved.
 */
import type { SiteBranch } from "./branch";
import { PublishError } from "./errors";
import type { PublishLimits } from "./files";
import type { OpenPull, PullSource } from "./pulls";
import {
  listPulls,
  openSite,
  type PullFiles,
  pullOf,
  removePull,
  writePull,
} from "./site";

export interface PublishJobOptions {
  pulls: PullSource;
  branch: SiteBranch;
  limits: PublishLimits;
  work: NewPreview | Sweep;
}

export interface NewPreview {
  kind: "publish";
  /** The commit of the build, from the event and never from the artifact. */
  runHead: string;
  files: PullFiles;
}

export interface Sweep {
  kind: "sweep";
  /** An open pull request whose preview a person wants gone. */
  remove: number | null;
}

export interface PublishJobResult {
  isPushed: boolean;
  /**
   * True after a push. Also true when the branch had everything already, because
   * the request of an earlier run for a build can have failed.
   */
  needsBuild: boolean;
  /** Null for a sweep. */
  preview:
    | null
    | { kind: "published"; pull: number; isNew: boolean }
    /** Nobody needs this preview. The run for the newer commit makes its own. */
    | { kind: "closed" | "outdated"; pull: number }
    /** The site is full. The removed folders are pushed all the same. */
    | { kind: "refused"; error: PublishError };
  removed: number[];
  /** Folders whose number the host does not know. They stay. */
  unknown: number[];
}

const TRIES = 3;

export async function runPublishJob({
  pulls,
  branch,
  limits,
  work,
}: PublishJobOptions): Promise<PublishJobResult> {
  if (work.kind === "publish") checkCommits(work);
  for (let attempt = 1; attempt <= TRIES; attempt++) {
    const site = await branch.checkOut();
    openSite(site.folder);
    const open = await pulls.listOpen();
    const swept = await removeClosed(site.folder, pulls, open, work);
    const preview =
      work.kind === "publish"
        ? writePreview(site.folder, open, work, limits)
        : null;
    const result = { ...swept, preview };
    const isPublished = preview?.kind === "published";
    // Without this, a sweep would make the branch for a repository without one.
    if (!isPublished && swept.removed.length === 0)
      return {
        ...result,
        isPushed: false,
        needsBuild: work.kind === "sweep" && site.tip !== null,
      };
    // Someone can push or close the pull request during the steps above.
    if (
      work.kind === "publish" &&
      isPublished &&
      stateOf(await pulls.listOpen(), work) !== "current"
    )
      continue;
    const state = await branch.push(
      site,
      isPublished
        ? `Publish the design review of pull request ${preview.pull}`
        : `Remove the design reviews of pull requests ${swept.removed.join(", ")}`,
    );
    if (state !== "lost")
      return { ...result, isPushed: state === "pushed", needsBuild: true };
  }
  throw new PublishError(
    "push-failed",
    `The branch or the pull request changed during each of ${TRIES} tries, so nothing was published.`,
    "Run the job again.",
  );
}

/** gate.json comes from the trusted job, but an older run could have made it. */
function checkCommits({ runHead, files }: NewPreview): void {
  const { head } = files.gate.change;
  if (head !== runHead)
    throw new PublishError(
      "wrong-head",
      `gate.json is for the commit ${head}, and the build was for ${runHead}. Nothing was published.`,
      "Run the check of that build again.",
    );
}

async function removeClosed(
  folder: string,
  pulls: PullSource,
  open: readonly OpenPull[],
  work: NewPreview | Sweep,
): Promise<Pick<PublishJobResult, "removed" | "unknown">> {
  const numbers = new Set(open.map(({ number }) => number));
  const removed: number[] = [];
  const unknown: number[] = [];
  for (const pull of listPulls(folder)) {
    const isUnwanted = work.kind === "sweep" && work.remove === pull;
    if (!isUnwanted && numbers.has(pull)) continue;
    const state = isUnwanted ? "closed" : await pulls.readState(pull);
    if (state === "unknown") unknown.push(pull);
    if (state !== "closed") continue;
    removePull(folder, pull);
    removed.push(pull);
  }
  return { removed, unknown };
}

function writePreview(
  folder: string,
  open: readonly OpenPull[],
  work: NewPreview,
  limits: PublishLimits,
): NonNullable<PublishJobResult["preview"]> {
  const state = stateOf(open, work);
  if (state !== "current")
    return { kind: state, pull: pullOf(work.files.gate) };
  try {
    return { kind: "published", ...writePull(folder, work.files, limits) };
  } catch (error) {
    if (!(error instanceof PublishError) || error.problem !== "site-full")
      throw error;
    return { kind: "refused", error };
  }
}

/**
 * The number has to be one of those that the host names for the commit of the
 * build. Two pull requests can have the same commit, and gate.json says for
 * which one the job made it.
 */
function stateOf(
  open: readonly OpenPull[],
  { runHead, files }: NewPreview,
): "current" | "closed" | "outdated" {
  const pull = pullOf(files.gate);
  const found = open.find(({ number }) => number === pull);
  if (!found) return "closed";
  return found.head === runHead ? "current" : "outdated";
}
