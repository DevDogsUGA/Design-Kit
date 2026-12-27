/**
 * What the trusted job does on a Git host, in this order:
 *
 * 1. It sets the status to pending when it is a success now. When a later step
 *    fails, no old success stays after a withdrawn approval.
 * 2. It reads the comments and the roles, and then the files.
 * 3. It decides, and reads the head commit again.
 * 4. It sets the status on the commit that it read the files of.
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

export interface GateJobOptions<Files> {
  client: Pick<ReviewClient, "getChange" | "listComments">;
  gatekeeper: Gatekeeper;
  /** The link of the status. */
  url: string | undefined;
  /** Rejects when the folders do not have the commits of the change. */
  readFiles: (
    change: Change & { head: string },
  ) => Promise<
    Files & { items: readonly DecideItem[]; settings: GateSettings }
  >;
}

export type GateJobResult<Files> =
  | {
      kind: "set";
      change: Change & { head: string };
      decision: Decision;
      files: Files;
    }
  /** Someone pushed during the run. The run for that commit sets its status. */
  | { kind: "outdated"; head: string; newHead: string | null };

export async function runGateJob<Files>({
  client,
  gatekeeper,
  url,
  readFiles,
}: GateJobOptions<Files>): Promise<GateJobResult<Files>> {
  const { head, ...rest } = await client.getChange();
  if (head === null) throw new Error("The change has no commit.");
  const change = { ...rest, head };
  const link = url !== undefined && { url };
  if (
    gatekeeper.readGate &&
    (await gatekeeper.readGate(head, GATE_NAME)) === "passed"
  )
    await gatekeeper.setGate(head, {
      name: GATE_NAME,
      state: "pending",
      text: "The design review is checked again.",
      ...link,
    });

  const comments = await client.listComments();
  const roles = await readRoles(gatekeeper, comments);
  const files = await readFiles(change);
  const { items, settings } = files;
  const decision = decide({
    ...{ items, comments, roles, settings },
    author: change.author,
  });

  const { head: newHead } = await client.getChange();
  if (newHead !== head) return { kind: "outdated", head, newHead };
  await gatekeeper.setGate(head, {
    name: GATE_NAME,
    state: decision.state,
    text: decision.text,
    ...link,
  });
  return { kind: "set", change, decision, files };
}
