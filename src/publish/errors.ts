import { plainText } from "../gate/decide";

export type PublishProblem =
  /** gate.json, the page or the site is missing, or is not what it has to be. */
  | "gate-invalid"
  | "page-invalid"
  | "site-invalid"
  /** The bundle has something that Design-Kit does not publish. */
  | "bundle-refused"
  /** Two files or the host name different pull requests or commits. */
  | "wrong-pull"
  | "wrong-head"
  | "site-full"
  /** Git failed, or other jobs pushed first each time. */
  | "push-failed";

/** Nothing was published. The message is one or more whole sentences. */
export class PublishError extends Error {
  override readonly name = "PublishError";
  readonly problem: PublishProblem;
  readonly fix: string | undefined;

  constructor(problem: PublishProblem, message: string, fix?: string) {
    super(message);
    this.problem = problem;
    this.fix = fix;
  }
}

/**
 * A name from a bundle for a message. GitHub reads a line of a log that starts
 * with "::", or has "##[" in it, as a command. The quotes stop the first one.
 */
export const shownName = (name: string): string =>
  JSON.stringify(plainText(name, 200).replaceAll("##[", "## ["));
