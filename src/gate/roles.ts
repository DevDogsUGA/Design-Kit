import {
  type Gatekeeper,
  type HostComment,
  HostError,
  type Role,
} from "../host/types";
import { listReviewers } from "./decide";

/**
 * Asks the host for the role of each person with a record. An account that is
 * gone or has another name now has none. Every other error rejects, because the
 * gate must not pass without the request for a change of that person.
 */
export async function readRoles(
  gatekeeper: Pick<Gatekeeper, "getRole">,
  comments: readonly HostComment[],
): Promise<Map<string, Role>> {
  const roles = new Map<string, Role>();
  for (const person of listReviewers(comments)) {
    try {
      roles.set(person.id, await gatekeeper.getRole(person));
    } catch (error) {
      if (!(error instanceof HostError) || error.problem.kind !== "not-found")
        throw error;
      roles.set(person.id, "none");
    }
  }
  return roles;
}
