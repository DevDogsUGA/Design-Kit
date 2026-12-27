import { describe, expect, it } from "vitest";
import type { Decision } from "../../src/gate/decide";
import { formatSummary, type SummaryOptions } from "../../src/gate/summary";

const HEAD = "a".repeat(40);
const CARD = "src/ui/card.stories.tsx";

const format = (
  decision: Partial<Decision> = {},
  options: Partial<SummaryOptions> = {},
) =>
  formatSummary({
    decision: {
      ...{ state: "pending", text: "1 of 1 component waits." },
      ...{ lines: [], problems: [], notes: [], ...decision },
    },
    ...{ notes: [], withoutApproval: [], head: HEAD, ...options },
  });

/** What is left when every code span is gone, as CommonMark finds them. */
function outsideOfCode(text: string): string {
  let rest = "";
  for (let at = 0; at < text.length;) {
    const ticks = /^`+/.exec(text.slice(at))?.[0];
    if (ticks === undefined) {
      rest += text[at++];
      continue;
    }
    const start = at + ticks.length;
    const end = [...text.slice(start).matchAll(/`+/g)].find(
      ([run]) => run.length === ticks.length,
    );
    if (!end) {
      rest += ticks;
      at = start;
    } else at = start + end.index + ticks.length;
  }
  return rest;
}

describe("formatSummary", () => {
  it("has a line for each component, with its reasons", () => {
    expect(
      format(
        {
          lines: [
            {
              story: CARD,
              state: "changes-requested",
              reasons: ["Too light."],
            },
            { story: "b.stories.tsx", state: "approved", reasons: [] },
          ],
          problems: ["Nobody can read the review of Ada."],
          notes: ["Ada approved x."],
        },
        { notes: ["The lockfile changed."], withoutApproval: [CARD] },
      ),
    ).toBe(`## Design review: pending

\`1 of 1 component waits.\`

Commit \`${HEAD}\`

### Reviews that nobody can use

- \`Nobody can read the review of Ada.\`

### Components

- \`${CARD}\`: needs a change
  - \`Too light.\`
- \`b.stories.tsx\`: approved

### Notes

These hold nothing back.

- \`The lockfile changed.\`
- \`Ada approved x.\`

### Components without an approval file

They have a story, and nobody approved them in the review studio. This holds nothing back.

- \`${CARD}\`
`);
  });

  it.each([
    "<img src=x onerror=alert(1)>",
    "`` ` ```",
    "`</code><script>evil</script>",
    "a\n\n# evil\n![evil](https://evil.example)",
    "a\r::set-output name=evil::1",
    "a\u2028# evil",
    "\u001b[31mevil\u202e",
    "@evil",
    "`",
    "",
  ])("keeps %j in code and on one line", (text) => {
    const summary = format(
      {
        text,
        lines: [{ story: text, state: "waiting", reasons: [text] }],
        ...{ problems: [text], notes: [text] },
      },
      { notes: [text], withoutApproval: [text] },
    );
    expect(outsideOfCode(summary)).not.toMatch(/evil|[<>`@!]|::/);
    // eslint-disable-next-line no-control-regex
    expect(summary).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u2028\u202e]/);
    const count = format({
      text: "a",
      lines: [{ story: "a", state: "waiting", reasons: ["a"] }],
      ...{ problems: ["a"], notes: ["a"] },
    }).split("\n").length;
    // The two lists of `options` add a note and a section.
    expect(summary.split("\n")).toHaveLength(count + 7);
  });

  it("ends a long list and says how much is missing", () => {
    const names = Array.from(
      { length: 5000 },
      (_, at) => `${at}-${"x".repeat(200)}`,
    );
    const summary = format(
      {
        lines: names.map((story) => ({
          ...{ story, state: "waiting", reasons: ["\u{1F600}".repeat(500)] },
        })),
      },
      { notes: names, withoutApproval: names },
    );
    // GitHub drops a summary above 1 MiB.
    expect(Buffer.byteLength(summary)).toBeLessThan(1024 * 1024);
    expect(summary.match(/\d+ more do not fit here/g)).toHaveLength(2);
    expect(summary).toContain("- And 4980 more.");
  });
});
