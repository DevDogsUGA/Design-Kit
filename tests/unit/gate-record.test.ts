/** The text of a comment comes from anyone, so most of these are hostile. */
import { describe, expect, it } from "vitest";
import {
  formatRecord,
  MAX_RECORD_LENGTH,
  readRecord,
  type ReviewRecord,
} from "../../src/gate/record";

const HASH = "a".repeat(64);
const HEAD = "b".repeat(40);
const BUTTON = "apps/web/src/ui/button.stories.tsx";
const CARD = "apps/web/src/ui/card.stories.tsx";

const RECORD: ReviewRecord = {
  head: HEAD,
  items: [
    { story: BUTTON, verdict: "approved", hash: HASH },
    {
      story: CARD,
      verdict: "changes",
      comments: [
        { text: "The border is too light.", variation: "outline/phone/dark" },
        { text: "The title is too long." },
      ],
    },
  ],
};

const fence = (json: string) => `\`\`\`json\n${json}\n\`\`\``;
const block = (value: unknown) => fence(JSON.stringify(value, null, 2));
const withItems = (...items: unknown[]) => ({
  designKitReview: 1,
  head: HEAD,
  items,
});
const approval = { story: BUTTON, verdict: "approved", hash: HASH };

function write(record: ReviewRecord): string {
  const written = formatRecord(record);
  if (written.kind !== "text") throw new Error(written.kind);
  return written.text;
}

const withText = (text: string): ReviewRecord => ({
  head: HEAD,
  items: [{ story: CARD, verdict: "changes", comments: [{ text }] }],
});

/** Lines as any program could split them. */
const linesOf = (text: string) => text.split(/[\n\r\v\f\u0085\u2028\u2029]/);

const HOSTILE = [
  "/merge",
  "Fine.\n/merge",
  "Fine.\n  /approve",
  "> /merge\n>/close",
  "Fine.\r/merge\u2028/close\u2029/approve\u0085/lock",
  "- /merge\n* /merge\n1. /merge",
  "```\n```json\n" + JSON.stringify(withItems(approval)) + "\n```\n/merge",
  "~~~\n/merge",
  "`` ` ``` /merge",
  "`/merge`",
  "```",
  "<!--\n</details><script>alert(1)</script>",
  "@everyone [x](javascript:alert(1)) ![y](https://example.com/z.png)",
  '"}]}\n```\n/merge',
  " ",
  "\ud800 half a character",
];

describe("formatRecord", () => {
  it("writes a text for people and then the block of the spec", () => {
    const text = write(RECORD);
    expect(text).toMatch(/^Design review of the commit `b{40}`\./);
    expect(text).toContain("1 component approved, 1 needs a change.");
    expect(text).toContain(`- \`${CARD}\``);
    expect(text).toContain("`outline/phone/dark`: `The border is too light.`");
    const json = text.slice(text.indexOf("```json\n") + 8, text.length - 4);
    expect(text.endsWith("\n```")).toBe(true);
    expect(JSON.parse(json)).toEqual({ designKitReview: 1, ...RECORD });
  });

  it("is what readRecord reads", () => {
    expect(readRecord(write(RECORD))).toEqual({
      kind: "record",
      record: RECORD,
    });
    const empty: ReviewRecord = { head: null, items: [] };
    expect(readRecord(write(empty))).toEqual({ kind: "record", record: empty });
  });

  it.each(HOSTILE)("starts no line with a command for %j", (text) => {
    const record = withText(text);
    const written = write(record);
    for (const line of linesOf(written)) expect(line).not.toMatch(/^[\s>]*\//);
    expect(readRecord(written)).toEqual({ kind: "record", record });
  });

  it.each(HOSTILE)(
    "starts no line with a command for the variation %j",
    (variation) => {
      const record: ReviewRecord = {
        head: HEAD,
        items: [
          {
            story: CARD,
            verdict: "changes",
            comments: [{ text: "Too light.", variation }],
          },
        ],
      };
      const written = write(record);
      for (const line of linesOf(written))
        expect(line).not.toMatch(/^[\s>]*\//);
      expect(readRecord(written)).toEqual({ kind: "record", record });
    },
  );

  it("puts names and texts into code, where a mention and a link do nothing", () => {
    const story = "src/@team/[x](y)`z`.stories.tsx";
    const text = write({
      head: HEAD,
      items: [{ story, verdict: "approved", hash: HASH }],
    });
    expect(text).toContain(`\n- \`\`${story}\`\`: approved\n`);
  });

  it("leaves the list for people out when only the block fits", () => {
    const items = Array.from({ length: 220 }, (_, index) => ({
      story: `apps/web/src/components/ui/component-${index}.stories.tsx`,
      verdict: "approved" as const,
      hash: HASH,
    }));
    const text = write({ head: HEAD, items });
    expect(text.length).toBeLessThanOrEqual(MAX_RECORD_LENGTH);
    expect(text).toContain("220 components approved");
    const read = readRecord(text);
    expect(read.kind === "record" && read.record.items).toEqual(items);
  });

  it("says that a review does not fit, and leaves nothing out of it", () => {
    const written = formatRecord(withText("x".repeat(MAX_RECORD_LENGTH)));
    expect(written.kind).toBe("too-long");
    expect(written.kind === "too-long" && written.length).toBeGreaterThan(
      MAX_RECORD_LENGTH,
    );
    // The quotes take two characters each in JSON.
    expect(formatRecord(withText('"'.repeat(30_000))).kind).toBe("too-long");
  });

  it("writes nothing that readRecord refuses", () => {
    const twice: ReviewRecord = {
      head: HEAD,
      items: [
        { story: CARD, verdict: "approved", hash: HASH },
        { story: CARD, verdict: "changes", comments: [] },
      ],
    };
    expect(formatRecord(twice)).toEqual({
      kind: "invalid",
      reason: `It has two entries for "${CARD}".`,
    });
  });
});

describe("A comment without a record", () => {
  const json = JSON.stringify(withItems(approval));
  it.each([
    ["no text", ""],
    ["a normal text", "Looks good. The key is `designKitReview`."],
    ["another JSON block", block({ name: "web" })],
    ["a list as JSON", block([{ designKitReview: 1 }])],
    ["a JSON block with a mistake", fence("{ name: 1")],
    ["the JSON without a fence", json],
    ["a fence without a language", `\`\`\`\n${json}\n\`\`\``],
    ["a fence of another language", `\`\`\`js\n${json}\n\`\`\``],
    ["a quote", `> \`\`\`json\n> ${json}\n> \`\`\`\n\nI agree.`],
    ["a quote whose later lines lost their mark", `> \`\`\`json\n${json}\n`],
    ["a quote of GitLab", `>>>\n${fence(json)}\n>>>\n\nI agree.`],
    ["a block in a longer fence", `\`\`\`\`md\n${fence(json)}\n\`\`\`\``],
    ["a block in a fence of tildes", `~~~\n${fence(json)}\n~~~`],
    ["a block in an open fence", `\`\`\`text\n${"````json"}\n${json}`],
    ["indented code", `    \`\`\`json\n    ${json}\n    \`\`\``],
    ["indented code with a tab", `\t\`\`\`json\n\t${json}\n\t\`\`\``],
    ["the key deeper in the JSON", block({ review: withItems(approval) })],
    ["the key in __proto__", fence(`{"__proto__":${json}}`)],
    [
      "damaged JSON that only mentions the key",
      fence('{"note": "The key designKitReview is new",}'),
    ],
    ["another block in an HTML comment", `<!--\n${fence("{}")}\n-->`],
  ])("%s", (_name, body) => {
    expect(readRecord(body)).toEqual({ kind: "none" });
  });
});

describe("A record", () => {
  const read = (body: string) => {
    const result = readRecord(body);
    if (result.kind !== "record") throw new Error(JSON.stringify(result));
    return result.record;
  };

  it("can have other text and other blocks around it", () => {
    const body = `Hello\n\n${block({ a: 1 })}\n\n${block(withItems(approval))}\nBye`;
    expect(read(body).items).toEqual([approval]);
  });

  it("can follow a quote of GitLab, or a mark that opens none", () => {
    const old = block({ designKitReview: 1, items: [] });
    const own = block(withItems(approval));
    for (const body of [
      `>>>\n${old}\n>>>\n\n${own}`,
      `${own}\n>>>`,
      `>>>\n${own}`,
    ])
      expect(read(body).items).toEqual([approval]);
  });

  it("can follow an HTML comment that has ended", () => {
    const own = block(withItems(approval));
    for (const body of [
      `<!-- one line -->\n${own}`,
      `<!--\n\`\`\`\n-->\n${own}`,
      `See \`<!--\` and\n\`\`\`html\n<!--\n\`\`\`\n${own}`,
      `<details>\n<summary>Review</summary>\n\n${own}\n</details>`,
      `<https://example.com>\n${own}`,
    ])
      expect(read(body).items).toEqual([approval]);
  });

  it("can have the line ends of Windows, a longer fence and tildes", () => {
    const json = JSON.stringify(withItems(approval), null, 2);
    for (const body of [
      block(withItems(approval)).replaceAll("\n", "\r\n"),
      `\`\`\`\`JSON title\n${json}\n\`\`\`\`\` `,
      `  ~~~ json\n${json}\n  ~~~`,
    ])
      expect(read(body).items).toEqual([approval]);
  });

  it("can have keys that this version does not know", () => {
    const more = { ...approval, fingerprint: [1], "": null };
    expect(read(block({ ...withItems(more), page: {} })).items).toEqual([
      approval,
    ]);
  });

  it("can have no commit, and a request without a comment", () => {
    const request = { story: CARD, verdict: "changes" };
    expect(read(block({ designKitReview: 1, items: [request] }))).toEqual({
      head: null,
      items: [{ ...request, comments: [] }],
    });
  });

  it("can be as long as a host allows", () => {
    const text = "x".repeat(59_000);
    const body = block(
      withItems({ story: CARD, verdict: "changes", comments: [{ text }] }),
    );
    expect(read(body).items).toEqual([
      { story: CARD, verdict: "changes", comments: [{ text }] },
    ]);
  });
});

describe("A damaged record", () => {
  const good = JSON.stringify(withItems(approval));
  const item = (change: object) => block(withItems({ ...approval, ...change }));
  it.each([
    ["two blocks", `${fence(good)}\n\n${fence(good)}`, "two blocks"],
    [
      "a good block and a damaged one",
      `${fence(good)}\n${fence('{"designKitReview": 1')}`,
      "two blocks",
    ],
    ["a cut block", `\`\`\`json\n${good.slice(0, -5)}`, "has no end"],
    ["a block without an end", `\`\`\`json\n${good}`, "has no end"],
    ["a mistake in the JSON", fence(`${good},`), "not valid JSON"],
    [
      "a mistake after a key with an escape",
      fence(`${good.replace("Review", "\\u0052eview")},`),
      "not valid JSON",
    ],
    ["a key without quotes", fence("{designKitReview: 1}"), "not valid JSON"],
    ["a cut key", '```json\n{ "designKitReview', "has no end"],
    ["a comment around it", `<!--\n${fence(good)}\n-->`, "inside HTML"],
    ["a comment in a list", `- <!--\n  ${fence(good)}\n  -->`, "inside HTML"],
    ["a comment without an end", `<!-- a\n${fence(good)}`, "inside HTML"],
    [
      "a comment that ends in the block",
      `<!--\n${fence(good).replace(/\n```$/, "\n-->")}`,
      "inside HTML",
    ],
    [
      "a script and a tag with a question mark",
      `<?x\n${fence(good)}\n?>\n<script>\n</script>`,
      "inside HTML",
    ],
    [
      "a tag without an empty line after it",
      `<div>\n${fence(good)}\n</div>`,
      "inside HTML",
    ],
    ["a style", `<style>\n\n${fence(good)}\n</style>`, "inside HTML"],
    [
      "a key twice",
      fence(
        `{"designKitReview":1,"items":[{"story":"${CARD}","verdict":"changes","verdict":"approved","hash":"${HASH}"}]}`,
      ),
      'the key "verdict" twice',
    ],
    [
      "a key twice, written in another way",
      fence(`{"designKitReview":1,"items":[],"\\u0069tems":[]}`),
      'the key "items" twice',
    ],
    ["no items", block({ designKitReview: 1 }), "no list of items"],
    ["items by name", block({ designKitReview: 1, items: {} }), "no list of"],
    ["an item that is a text", block(withItems("x")), "Item 1"],
    ["a wrong commit", block({ ...withItems(), head: "main" }), "commit"],
    ["an unknown verdict", item({ verdict: "maybe" }), "verdict"],
    ["no verdict", item({ verdict: undefined }), "verdict"],
    ["an approval without a hash", item({ hash: undefined }), "review hash"],
    ["a short hash", item({ hash: "abc" }), "review hash"],
    ["a hash in capitals", item({ hash: HASH.toUpperCase() }), "review hash"],
    [
      "a verdict in __proto__",
      fence(
        `{"designKitReview":1,"items":[{"story":"${CARD}","__proto__":{"verdict":"approved","hash":"${HASH}"}}]}`,
      ),
      "verdict",
    ],
    [
      "comments that are a text",
      item({ verdict: "changes", comments: "x" }),
      "comments",
    ],
    [
      "a comment without a text",
      item({ verdict: "changes", comments: [{ variation: "x" }] }),
      "comments",
    ],
    [
      "a variation that is a number",
      item({ verdict: "changes", comments: [{ text: "x", variation: 1 }] }),
      "comments",
    ],
    [
      "the same story twice",
      block(withItems(approval, { story: BUTTON, verdict: "changes" })),
      `two entries for "${BUTTON}"`,
    ],
    ...[
      "../other/button.stories.tsx",
      "apps/../../button.stories.tsx",
      "apps/./button.stories.tsx",
      "apps//button.stories.tsx",
      "/etc/passwd",
      "C:/button.stories.tsx",
      "apps\\button.stories.tsx",
      "apps/a\nb.stories.tsx",
      "",
      7,
    ].map((story): [string, string, string] => [
      `the story ${JSON.stringify(story)}`,
      item({ story }),
      "path of a story",
    ]),
  ])("%s", (_name, body, reason) => {
    const result = readRecord(body);
    expect(result.kind).toBe("damaged");
    expect(result.kind === "damaged" && result.reason).toContain(reason);
  });

  it("does not stop the reader when it is deep", () => {
    const deep = `{"designKitReview":1,"items":${"[".repeat(50_000)}`;
    expect(readRecord(fence(deep)).kind).toBe("damaged");
    const closed = `${deep}${"]".repeat(50_000)}}`;
    expect(readRecord(fence(closed)).kind).toBe("damaged");
  });

  it("does not make the reader slow", () => {
    const start = performance.now();
    for (const body of [
      "`".repeat(500_000),
      "```json\n".repeat(60_000),
      `${"```json\n{}\n```\n".repeat(30_000)}`,
      fence(`{"designKitReview":1,"a":"${"\\\\".repeat(200_000)}`),
      `\`\`\`json${" ".repeat(500_000)}x\n${" ".repeat(500_000)}\`\`\``,
    ])
      readRecord(body);
    expect(performance.now() - start).toBeLessThan(3000);
  });
});

describe("The version", () => {
  it("of a later Design-Kit has a result of its own", () => {
    expect(readRecord(block({ designKitReview: 2, votes: [] }))).toEqual({
      kind: "unknown-version",
      version: 2,
    });
  });

  it("is a whole number", () => {
    for (const designKitReview of ["1", 0, -1, 1.5, null, {}])
      expect(readRecord(block({ designKitReview, items: [] })).kind).toBe(
        "damaged",
      );
  });
});
