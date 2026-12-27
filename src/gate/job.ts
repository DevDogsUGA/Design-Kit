/**
 * What the trusted job does on a Git host, in this order:
 *
 * 1. It reads the newest commit, and sets its status to pending. When a later
 *    step fails, no old success stays after a withdrawn approval.
 * 2. It reads the merge base, the comments and the roles, and then the files.
 * 3. It decides, and saves the result for the review page.
 * 4. It reads the newest commit and the merge base again. When one of them is
 *    another one now, it starts again from step 1.
 * 5. It sets the status on the commit that it read the files of.
 *
 * Each error ends the job. None of them becomes a result.
 */
import type { Change, Gatekeeper, ReviewClient } from "../host/types";
import {
  decide,
  type DecideItem,
  type Decision,
  type GateSettings,
} from "./decide";
import { readRoles } from "./roles";

export const GATE_NAME = "Design review";

// `design-review.yml` has these texts too. Its daily run looks for them, because
// they stay when a run stops before its end.
export const RUNNING = "The check runs.";
export const RUNNING_AGAIN = "The check runs again.";
export const TOO_MANY_CHANGES =
  "The pull request or its merge base changed during each try. Run the check again.";

const TRIES = 3;

export type ReadChange = Change & { head: string };
type CheckedFiles = { items: readonly DecideItem[]; settings: GateSettings };

export interface GateJobOptions<Files> {
  client: Pick<ReviewClient, "getChange" | "listComments">;
  /** Reads only the newest commit, and no merge base. */
  readHead: () => Promise<string>;
  gatekeeper: Gatekeeper;
  /** The link of the status. */
  url: string | undefined;
  /**
   * Gives `use` the files of both commits for as long as it runs. It rejects when
   * it does not have those commits. `attempt` starts at 1.
   */
  withFiles: <T>(
    change: ReadChange,
    attempt: number,
    use: (files: Files & CheckedFiles) => Promise<T>,
  ) => Promise<T>;
  /** Runs before the last look at the change. When it rejects, the job ends. */
  save: (result: GateJobDecision<Files>) => Promise<void>;
}

export interface GateJobDecision<Files> {
  change: ReadChange;
  decision: Decision;
  files: Files;
}

export type GateJobResult<Files> =
  | ({ kind: "set" } & GateJobDecision<Files>)
  /** The change was another one after each try. The status is pending. */
  | { kind: "changed"; head: string };

export async function runGateJob<Files>({
  client,
  readHead,
  gatekeeper,
  url,
  withFiles,
  save,
}: GateJobOptions<Files>): Promise<GateJobResult<Files>> {
  const link = url !== undefined && { url };
  const setPending = (head: string, text: string) =>
    gatekeeper.setGate(head, {
      ...{ name: GATE_NAME, state: "pending", text },
      ...link,
    });

  for (let attempt = 1; attempt <= TRIES; attempt++) {
    const head = await readHead();
    // A commit takes only 1,000 statuses with one name.
    const old = (await gatekeeper.readGate?.(head, GATE_NAME)) ?? null;
    if (old !== "pending")
      await setPending(head, old === null ? RUNNING : RUNNING_AGAIN);

    const change = await client.getChange();
    if (change.head !== head) continue;
    const comments = await client.listComments();
    const roles = await readRoles(gatekeeper, comments);
    const read: ReadChange = { ...change, head };
    const result = await withFiles(read, attempt, async (files) => {
      const { items, settings } = files;
      const decision = decide({
        ...{ items, comments, roles, settings },
        author: read.author,
      });
      const decided = { change: read, decision, files };
      await save(decided);
      return decided;
    });

    const last = await client.getChange();
    if (last.head !== head || last.base.commit !== read.base.commit) continue;
    const { state, text } = result.decision;
    await gatekeeper.setGate(head, { name: GATE_NAME, state, text, ...link });
    return { kind: "set", ...result };
  }
  const head = await readHead();
  await setPending(head, TOO_MANY_CHANGES);
  return { kind: "changed", head };
}
