/**
 * The summary of a run on GitHub, in Markdown. Every text that can come from a
 * person or from a file name is in a code span. Nothing in code is a link, a
 * mention, an image or HTML.
 */
import type { Decision, DecisionLine } from "./decide";
import { plainText } from "./decide";
import { asCode } from "./record";

export interface SummaryOptions {
  decision: Decision;
  /** Whole sentences about changes that no hash covers. */
  notes: readonly string[];
  /** Story files. */
  withoutApproval: readonly string[];
  /** The commit that the job hashed. */
  head: string;
}

/** GitHub takes 1 MiB, and a character has at most 3 bytes in UTF-8. */
const MOST_CHARACTERS = 300_000;
const MOST_APPROVALS = 20;
const TEXT_LENGTH = 1000;

const WORDS = {
  approved: "approved",
  waiting: "waits for a review",
  "changes-requested": "needs a change",
  unknown: "cannot be checked",
} as const satisfies Record<DecisionLine["state"], string>;

export function formatSummary({
  decision,
  notes,
  withoutApproval,
  head,
}: SummaryOptions): string {
  const { state, text, lines, problems } = decision;
  const blocks = [
    `## Design review: ${state}`,
    `${codeOf(text)}\n\nCommit ${codeOf(head)}`,
    ...section("Reviews that nobody can use", problems.map(itemOf)),
    ...section(
      "Components",
      lines.map(({ story, state: result, reasons }) =>
        [
          `- ${codeOf(story)}: ${WORDS[result]}`,
          ...reasons.map((reason) => `  ${itemOf(reason)}`),
        ].join("\n"),
      ),
    ),
    ...section(
      "Notes",
      [...notes, ...decision.notes].map(itemOf),
      "These hold nothing back.",
    ),
    ...section(
      "Components without an approval file",
      [
        ...withoutApproval.slice(0, MOST_APPROVALS).map(itemOf),
        ...(withoutApproval.length > MOST_APPROVALS
          ? [`- And ${withoutApproval.length - MOST_APPROVALS} more.`]
          : []),
      ],
      "They have a story, and nobody approved them in the review studio. This holds nothing back.",
    ),
  ];
  return `${blocks.join("\n\n")}\n`;
}

/** A long list ends early and says so, because GitHub drops a long summary. */
function section(
  title: string,
  entries: readonly string[],
  start?: string,
): string[] {
  if (entries.length === 0) return [];
  const kept: string[] = [];
  let length = 0;
  for (const entry of entries) {
    length += entry.length + 1;
    if (length > MOST_CHARACTERS / 4) break;
    kept.push(entry);
  }
  const rest = entries.length - kept.length;
  if (rest > 0) kept.push(`- ${rest} more do not fit here.`);
  return [`### ${title}`, ...(start ? [start] : []), kept.join("\n")];
}

const itemOf = (text: string): string => `- ${codeOf(text)}`;

const codeOf = (text: string): string =>
  asCode(plainText(text, TEXT_LENGTH) || "No text.");
