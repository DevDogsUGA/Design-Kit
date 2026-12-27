/** What a decision's choice means, and the work that it asks agents for. */
import type { Choice, Decision, Design } from "./contract";
import { own } from "./values";

/** What a reviewer answers: the texts of a decision, and its items. */
export interface Question extends Pick<
  Decision,
  "name" | "description" | "options"
> {
  items: string[];
  /** The name of each option's design, because the page shows both. */
  designs: Record<string, string>;
}

export function questionOf(
  { name, description, items, options }: Omit<Question, "designs">,
  designs: readonly Design[],
): Question {
  return {
    name,
    ...(description !== undefined && { description }),
    items,
    options,
    designs: Object.fromEntries(
      designs
        .filter(({ id }) => Object.hasOwn(options, id))
        .map((design) => [design.id, design.name]),
    ),
  };
}

/**
 * A choice counts only for the texts that it answered. More items do not change
 * the choice, but nobody built it in them yet.
 */
export function isSameQuestion(a: Question, b: Question): boolean {
  return (
    a.name === b.name &&
    a.description === b.description &&
    hasSameTexts(a.options, b.options) &&
    hasSameTexts(a.designs, b.designs)
  );
}

function hasSameTexts(
  a: Record<string, string>,
  b: Record<string, string>,
): boolean {
  const ids = Object.keys(a);
  return (
    ids.length === Object.keys(b).length &&
    ids.every((id) => own(a, id) === own(b, id))
  );
}

/** A promoted draft can get another id. */
export function renameInQuestion<T extends Pick<Question, "items">>(
  question: T,
  from: string,
  to: string,
): T {
  return {
    ...question,
    items: [
      ...new Set(question.items.map((item) => (item === from ? to : item))),
    ],
  };
}

/** One design is enough. Several also need a way to ship them. */
export function isSettled(choice: Choice | null): choice is Choice {
  return (
    choice !== null &&
    (choice.keep.length === 1 || (choice.keep.length > 1 && choice.as !== null))
  );
}

export function isSameChoice(a: Choice | null, b: Choice | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.as === b.as &&
    a.keep.length === b.keep.length &&
    a.keep.every((id) => b.keep.includes(id)) &&
    (a.as !== "test" ||
      a.keep.every((id) => own(a.split, id) === own(b.split, id)))
  );
}

/**
 * Puts a reviewer's choice in the order of `designs`, and drops what does not
 * apply to it. Returns the reason when the choice makes no sense.
 */
export function normalizeChoice(
  choice: Choice,
  decision: Decision,
  designs: readonly Design[],
): { choice: Choice } | { error: string } {
  const unknown = choice.keep.find(
    (id) => !Object.hasOwn(decision.options, id),
  );
  if (unknown !== undefined)
    return { error: `${decision.name} has no option "${unknown}".` };
  if (new Set(choice.keep).size !== choice.keep.length)
    return { error: `Name each design of ${decision.name} only once.` };
  const keep = designs
    .map(({ id }) => id)
    .filter((id) => choice.keep.includes(id));
  if (keep.length === 0)
    return { error: `Keep at least one design for ${decision.name}.` };
  const as = keep.length > 1 ? choice.as : null;
  if (as !== "test") return { choice: { keep, as, split: {} } };
  const split = Object.fromEntries(
    keep.map((id) => [id, own(choice.split, id) ?? 0]),
  );
  if (!isFullSplit(split))
    return {
      error: `Give each design of ${decision.name} a whole number above 0. The numbers must add up to 100.`,
    };
  return { choice: { keep, as, split } };
}

/**
 * A saved choice came from `normalizeChoice`. When it says anything else now,
 * someone edited the file, and nobody knows what the reviewer chose. The order
 * of the designs can change.
 */
export function readSavedChoice(
  choice: Choice,
  decision: Decision,
  designs: readonly Design[],
): Choice | null {
  const result = normalizeChoice(choice, decision, designs);
  return !("error" in result) &&
    isSameChoice(choice, result.choice) &&
    Object.keys(choice.split).length === Object.keys(result.choice.split).length
    ? result.choice
    : null;
}

/**
 * True for a settled choice that `normalizeChoice` can return. An approval file
 * needs one, and its reader does not know which designs exist.
 */
export function isComplete(choice: Choice): boolean {
  const { keep, as, split } = choice;
  if (!isSettled(choice) || new Set(keep).size !== keep.length) return false;
  if (keep.length === 1 && as !== null) return false;
  if (as !== "test") return Object.keys(split).length === 0;
  return (
    Object.keys(split).length === keep.length &&
    keep.every((id) => Object.hasOwn(split, id)) &&
    isFullSplit(split)
  );
}

function isFullSplit(split: Choice["split"]): boolean {
  const shares = Object.values(split);
  return (
    shares.every((share) => Number.isInteger(share) && share > 0) &&
    shares.reduce((sum, share) => sum + share, 0) === 100
  );
}

const list = (texts: readonly string[]) =>
  new Intl.ListFormat("en").format(texts);

/** `items` are the names of the items that the decision changes. */
export function listSteps(
  decision: Decision,
  choice: Choice,
  designs: readonly Design[],
  items: readonly string[],
  /** Stories show the designs, and design-review.json names them. */
  hasVersions: boolean,
): string[] {
  // The text can be a whole sentence, so it is a quote.
  const options = designs.flatMap(({ id, name }) => {
    const text = own(decision.options, id);
    return text === undefined ? [] : [{ id, label: `${name} ("${text}")` }];
  });
  const isKept = ({ id }: { id: string }) => choice.keep.includes(id);
  const kept = options.filter(isKept);
  const removed = options.filter((option) => !isKept(option));
  const labels = list(kept.map(({ label }) => label));
  const where = list(items);
  return [
    ...buildSteps(),
    ...(removed.length > 0
      ? [
          `Remove ${list(removed.map(({ label }) => label))} from the code${hasVersions ? " and tests" : ", stories and tests"} of ${where}.`,
        ]
      : []),
    ...(hasVersions
      ? [
          `Until the reviewer has approved ${where}, keep the stories of each design and their entries in design-review.json. After that you can delete both.`,
        ]
      : []),
  ];

  function buildSteps(): string[] {
    switch (choice.as) {
      case null:
        return [
          `Use ${labels} in ${where}.`,
          "Update the stories and tests that show another option.",
        ];
      case "prop":
        return [
          `Add a prop to ${where} that selects ${labels}.`,
          "Add a story for each option.",
          "Test each option and the default.",
        ];
      case "test":
        return [
          `Run an A/B test in ${where} with ${list(kept.map(({ id, label }) => `${label} at ${own(choice.split, id) ?? 0}%`))}.`,
          "Add a story that forces each variant.",
          "Test each variant, the assignment and the exposure event.",
        ];
    }
  }
}
