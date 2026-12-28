/**
 * What the trusted job does on a Git host, in this order:
 *
 * 1. It reads the newest commit, and sets its status to pending. When a later
 *    step fails, no old success stays after a withdrawn approval.
 * 2. It reads the merge base, the comments and the roles, and then the files. The
 *    comments of the pull requests below this one in a stack belong to that.
 * 3. It decides, and saves the result for the review page.
 * 4. It reads the newest commit and the merge base again. When one of them is
 *    another one now, it starts again from step 1.
 * 5. It asks for the other open pull requests with this commit. They would share
 *    the status, so with one of them it stays pending.
 * 6. Before a success it reads the comments and the roles again. When other
 *    reviews count now, it starts again from step 1.
 * 7. It sets the status on the commit that it read the files of.
 * 8. After a success it reads the comments once more, because a person can take an
 *    approval back while the host gets the status. When they changed, the status
 *    becomes pending again, and the job starts again from step 1.
 *
 * A recheck leaves an old success alone in step 1, and writes nothing in step 7
 * when that success is still right. A commit takes only 1,000 statuses with one
 * name, and the old one can link to the review page.
 *
 * Each error ends the job. None of them becomes a result. When a success could be
 * on the commit that nobody has proved, the job first tries to set it to pending. That
 * includes a success whose answer never came.
 */
import { isDeepStrictEqual } from "node:util";
import type {
  Change,
  ChangeBelow,
  Gatekeeper,
  ReviewClient,
} from "../host/types";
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
  "The pull request, its reviews or its merge base changed during each try. Run the check again.";

/** GitHub takes 140 characters, so the text names four pull requests at most. */
export function describeShared(pulls: readonly number[]): string {
  const all = [...pulls].sort((a, b) => a - b).map(String);
  const named = all.length > 4 ? all.slice(0, 3) : all.slice(0, -1);
  const last = all.length > 4 ? `${all.length - 3} others` : all.at(-1);
  return `Close all but one of the pull requests ${named.join(", ")} and ${last}, which have the same newest commit. Then run the check again.`;
}

const TRIES = 3;

export type ReadChange = Change & { head: string };
type CheckedFiles = { items: readonly DecideItem[]; settings: GateSettings };

export interface GateJobOptions<Files> {
  client: Pick<ReviewClient, "getChange" | "listComments">;
  /** Reads only the newest commit, and no merge base. */
  readHead: () => Promise<string>;
  /** Every other open pull request whose newest commit is `head`. */
  listOthers: (head: string) => Promise<number[]>;
  /** The open pull requests below this one, with their comments. */
  listBelow: () => Promise<ChangeBelow[]>;
  gatekeeper: Gatekeeper;
  /** The link of the status. */
  url: string | undefined;
  /** Leaves an old success alone when it is still right. */
  isRecheck: boolean;
  /**
   * Gives `use` the files of both commits for as long as it runs. It rejects when
   * it cannot get those commits. `attempt` starts at 1.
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
  | { kind: "changed"; head: string }
  /** Other pull requests have the same commit. The status is pending. */
  | { kind: "shared"; text: string };

export async function runGateJob<Files>({
  client,
  readHead,
  listOthers,
  listBelow,
  gatekeeper,
  url,
  isRecheck,
  withFiles,
  save,
}: GateJobOptions<Files>): Promise<GateJobResult<Files>> {
  const link = url !== undefined && { url };
  /** The commit that can have a success which this job has not proved. */
  let unproved: string | null = null;
  const setPending = (head: string, text: string) =>
    gatekeeper.setGate(head, {
      ...{ name: GATE_NAME, state: "pending", text },
      ...link,
    });

  const readReviews = async () => {
    const comments = await client.listComments();
    return { comments, below: await listBelow() };
  };
  type Reviews = Awaited<ReturnType<typeof readReviews>>;
  const readAllRoles = ({ comments, below }: Reviews) =>
    readRoles(gatekeeper, [comments, ...below.map((one) => one.comments)]);

  try {
    return await run();
  } catch (error) {
    // The first error says what went wrong, also when this fails too.
    if (unproved !== null)
      await setPending(unproved, RUNNING_AGAIN).catch(() => undefined);
    throw error;
  }

  async function run(): Promise<GateJobResult<Files>> {
    for (let attempt = 1; attempt <= TRIES; attempt++) {
      const head = await readHead();
      // A commit takes only 1,000 statuses with one name.
      const old = (await gatekeeper.readGate?.(head, GATE_NAME)) ?? null;
      unproved = isRecheck && old === "passed" ? head : null;
      if (old !== "pending" && unproved === null)
        await setPending(head, old === null ? RUNNING : RUNNING_AGAIN);

      const change = await client.getChange();
      if (change.head !== head) continue;
      const reviews = await readReviews();
      const roles = await readAllRoles(reviews);
      const read: ReadChange = { ...change, head };
      const result = await withFiles(read, attempt, async (files) => {
        const { items, settings } = files;
        const decision = decide({
          ...{ ...reviews, items, roles, settings },
          author: read.author,
        });
        const decided = { change: read, decision, files };
        await save(decided);
        return decided;
      });

      const last = await client.getChange();
      if (last.head !== head || last.base.commit !== read.base.commit) continue;
      // Also before a result that waits, because its text would hide the reason.
      const others = await listOthers(head);
      if (others.length > 0) {
        const text = describeShared([Number(read.id), ...others]);
        await setPending(head, text);
        return { kind: "shared", text };
      }
      const { state, text, lines } = result.decision;
      const set = () =>
        gatekeeper.setGate(head, { name: GATE_NAME, state, text, ...link });
      if (state === "passed") {
        const reviews = await readReviews();
        const isSame = async () =>
          isDeepStrictEqual(await readReviews(), reviews);
        const now = decide({
          ...{ ...reviews, roles: await readAllRoles(reviews) },
          ...{ items: result.files.items, settings: result.files.settings },
          author: read.author,
        });
        // Each line names the people whose reviews count for it.
        if (now.state !== state || !isDeepStrictEqual(now.lines, lines))
          continue;
        // A person can take an approval back while the job reads the roles.
        if (!(await isSame())) continue;
        if (unproved === null) {
          unproved = head;
          await set();
          if (!(await isSame())) {
            await setPending(head, RUNNING_AGAIN);
            continue;
          }
        }
      } else await set();
      return { kind: "set", ...result };
    }
    const head = await readHead();
    await setPending(head, TOO_MANY_CHANGES);
    return { kind: "changed", head };
  }
}
