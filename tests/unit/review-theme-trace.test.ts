import { describe, expect, it } from "vitest";
import { namesIn, tagsIn, wordsOf } from "../../src/review/theme-names";
import { neededBy, splitTheme } from "../../src/review/theme-parts";
import {
  createThemeTracer,
  type GlobalNames,
  type PackageNames,
} from "../../src/review/theme-trace";

const NO_GLOBAL: GlobalNames = { tokens: [], calls: [], names: new Set() };

interface Options {
  /** What other items have in their files. */
  others?: string;
  packages?: PackageNames[];
  global?: Partial<GlobalNames>;
}

/** The hash of the theme for an item with `code` in its files. */
function hashFor(
  theme: string,
  code: string,
  { others = "", packages = [], global }: Options = {},
): string | undefined {
  const names = [...namesIn(code), ...namesIn(others)];
  const { trace } = createThemeTracer({
    sheets: [{ file: "theme", parts: splitTheme(theme), filesOf: () => [] }],
    known: (name) =>
      names.some((one) =>
        name.endsWith("-") ? one.startsWith(name) : one === name,
      ),
    global: { ...NO_GLOBAL, ...global },
  });
  const words = new Set([...namesIn(code)].flatMap(wordsOf));
  return trace({ words, packages }).hashes.get("theme");
}

/** True when the edit of the theme changes the hash for `code`. */
const reopens = (
  before: string,
  after: string,
  code: string,
  options?: Options,
): boolean => hashFor(before, code, options) !== hashFor(after, code, options);

describe("a token", () => {
  const theme = (value: string, name = "--color-card") =>
    `@theme { ${name}: ${value}; }`;

  it.each([
    ["--color-card", "bg-card"],
    ["--color-card", "hover:bg-card/50"],
    ["--color-card", "var(--color-card)"],
    ["--color-card-foreground", "`bg-${tone}-foreground` tone = 'card'"],
    ["--color-card-foreground", "colors.cardForeground"],
    ["--color-red-400", "`text-red-${shade}`"],
    ["--chart-1", "`var(--chart-${index})`"],
    ["--text-page", "text-page"],
    ["--text-page--line-height", "text-page"],
    ["--text-2xl", "md:text-2xl"],
    ["--font-weight-nav", "font-nav"],
    ["--radius", "rounded"],
    ["--radius-md", "rounded-t-md"],
    ["--shadow", "shadow"],
    ["--breakpoint-md", "max-md:hidden"],
    ["--breakpoint-md", "container"],
    ["--spacing-panel", "p-panel"],
    ["--ease-in-out", "ease-in-out"],
    ["--myToken", "var(--myToken)"],
  ])("%s counts for %s", (name, code) => {
    expect(reopens(theme("1px", name), theme("2px", name), code)).toBe(true);
  });

  it.each([
    ["--color-card", "bg-primary"],
    ["--color-card-foreground", "bg-card"],
    ["--text-page", "text-sm"],
    ["--text-page--line-height", "text-sm"],
    ["--font-weight-nav", "font-bold"],
  ])("%s does not count for %s", (name, code) => {
    expect(reopens(theme("1px", name), theme("2px", name), code)).toBe(false);
  });

  it.each([
    "--spacing",
    "--default-font-family",
    "--font-sans",
    "--font-mono--font-feature-settings",
    "--color-*",
    "--tw-ring-shadow",
  ])("%s counts for every item", (name) => {
    expect(reopens(theme("1px", name), theme("2px", name), "")).toBe(true);
  });

  it.each([":root", ".dark", "[data-theme=dark]", "@theme inline"])(
    "counts in %s, also inside @media",
    (block) => {
      const css = (value: string) => `${block} { --color-card: ${value}; }`;
      const media = (value: string) =>
        `@media (prefers-color-scheme: dark) { ${css(value)} }`;
      const code = "bg-card dark";
      expect(reopens(css("red"), css("blue"), code)).toBe(true);
      expect(reopens(media("red"), media("blue"), code)).toBe(true);
      expect(reopens(css("red"), css("blue"), "dark")).toBe(false);
    },
  );

  it("counts through every level of var()", () => {
    const css = (value: string) =>
      `:root { --brand: ${value}; --card: var(--none, var(--brand)); }\n@theme inline { --color-card: var(--card); }`;
    expect(reopens(css("red"), css("blue"), "bg-card")).toBe(true);
    expect(reopens(css("red"), css("blue"), "bg-primary")).toBe(false);
  });

  it.each([
    "var(--border)",
    "--alpha(var(--border) / 50%)",
    "--theme(--border)",
    "theme(--border)",
    "theme(borderColor.border)",
  ])("counts when a rule reads it with %s", (value) => {
    const css = (color: string) =>
      `:root { --border: ${color}; }\n* { border-color: ${value}; }`;
    expect(reopens(css("red"), css("blue"), "")).toBe(true);
  });

  it("counts when a rule applies a utility that reads it", () => {
    const css = (color: string) =>
      `@theme inline { --color-border: var(--border); }\n:root { --border: ${color}; }\n* { @apply border-border outline-ring/50; }`;
    expect(reopens(css("red"), css("blue"), "")).toBe(true);
  });

  it("counts in the utility that takes its values from it", () => {
    const css = (size: string) =>
      `@theme { --tab-size-github: ${size}; }\n@utility tab-* { tab-size: --value(--tab-size-*); }`;
    expect(reopens(css("8"), css("4"), "tab-github")).toBe(true);
    const other = { others: "tab-github" };
    expect(reopens(css("8"), css("4"), "p-4", other)).toBe(false);
  });

  it("counts for no item when nothing names it", () => {
    const css = ":root { --card: red; }\n* { color: var(--card); }";
    const more = `${css}\n:root { --new: red; --newer: var(--new); }`;
    expect(reopens(css, more, "bg-card")).toBe(false);
    expect(hashFor(":root { --new: red; }", "bg-card")).toBeUndefined();
  });

  it("counts when a package reads it", () => {
    const css = (color: string) => `:root { --rdp-accent: ${color}; }`;
    const packages = [
      { tokens: new Set(["--rdp-accent"]), classes: new Set<string>() },
    ];
    expect(reopens(css("red"), css("blue"), "", { packages })).toBe(true);
    const global = { tokens: ["--rdp-accent"] };
    expect(reopens(css("red"), css("blue"), "", { global })).toBe(true);
    const gray = (color: string) => theme(color, "--color-gray-500");
    const calls = [new Set(["colors", "gray", "500"])];
    expect(reopens(gray("red"), gray("blue"), "")).toBe(false);
    expect(reopens(gray("red"), gray("blue"), "", { global: { calls } })).toBe(
      true,
    );
  });

  it("counts by its own name in a rule that counts for every item", () => {
    const css = (color: string, more = "") =>
      `body { --warn: ${color}; color: red; ${more} }`;
    expect(reopens(css("red"), css("blue"), "bg-card")).toBe(false);
    expect(reopens(css("red"), css("blue"), "text-warn")).toBe(true);
    expect(reopens(css("red"), css("red", "margin: 0;"), "bg-card")).toBe(true);
  });
});

describe("a class rule", () => {
  const rule = (selector: string, color = "red") =>
    `${selector} { color: ${color}; }`;
  const counts = (selector: string, code: string, options?: Options) =>
    reopens(rule(selector), rule(selector, "blue"), code, options);

  it.each([
    [".card", "card", true],
    [".card", "button", false],
    [".card-title", "`card-${part}` part = 'title'", true],
    [".card, .button", "button", true],
    [".card .button", "button", false],
    [".card.button", "button", false],
    [".card button", "button", false],
    [".card, button", "", true],
    [":is(.card) button", "", true],
    ["a:not(.card)", "", true],
    ["div:has(> .card)", "", true],
    [':is(.a, .b) .card[title=".x)"]', "button", false],
    ['[class*="card"]', "", true],
    ["#card", "", true],
  ])("%s for an item with %s: %s", (selector, code, isCounted) => {
    const others = "card button a b x";
    expect(counts(selector, code, { others })).toBe(isCounted);
  });

  it("counts for every item when no item names the class", () => {
    expect(counts(".hero", "button")).toBe(true);
    // The words of the name do not say that an item sets the class.
    expect(counts(".hero-title", "button", { others: "hero title" })).toBe(
      true,
    );
  });

  it("counts for an item whose package sets the class", () => {
    const packages = [
      { tokens: new Set<string>(), classes: new Set(["card"]) },
    ];
    expect(counts(".card", "", { others: "card", packages })).toBe(true);
  });

  it("needs the classes of every rule around it", () => {
    const css = (color: string) =>
      `.card { &.wide { .title & { color: ${color}; } } }`;
    const others = "card wide title";
    expect(reopens(css("red"), css("blue"), "card wide title")).toBe(true);
    expect(reopens(css("red"), css("blue"), "card wide", { others })).toBe(
      false,
    );
  });

  it("leaves out the tokens of a rule that does not count", () => {
    const css = (color: string) =>
      `:root { --ink: ${color}; }\n.card { color: var(--ink); }`;
    const others = "card";
    expect(reopens(css("red"), css("blue"), "card")).toBe(true);
    expect(reopens(css("red"), css("blue"), "button", { others })).toBe(false);
  });

  it("counts with its order and the blocks around it", () => {
    const [a, b] = [rule(".card"), rule(".wide", "blue")];
    expect(reopens(a + b, b + a, "card wide")).toBe(true);
    expect(reopens(a, `@layer base { ${a} }`, "card")).toBe(true);
    expect(reopens(a, `@media print { ${a} }`, "card")).toBe(true);
  });
});

describe("other rules", () => {
  it.each([
    ["body { margin: 0; }", "body { margin: 1px; }"],
    ["@font-face { src: local(a); }", "@font-face { src: local(b); }"],
    ['@import "a";', '@import "b";'],
    ["@layer a, b;", "@layer b, a;"],
    ["@custom-variant x (&:hover);", "@custom-variant x (&:focus);"],
    ['@source "./a";', '@source "./b";'],
    ["@plugin 'a' { x: 1; }", "@plugin 'a' { x: 2; }"],
    ["@page { margin: 0; }", "@page { margin: 1px; }"],
    ["@new-rule { a: b; }", "@new-rule { a: c; }"],
    ["a { color: red", "a { color: blue } }"],
  ])("%s counts for every item", (before, after) => {
    expect(reopens(before, after, "")).toBe(true);
  });

  it("traces an animation by its name", () => {
    const css = (angle: string) =>
      `@theme { --animate-wave: wave 5s; }\n@keyframes wave { to { rotate: ${angle}; } }`;
    expect(reopens(css("1deg"), css("2deg"), "animate-wave")).toBe(true);
    expect(reopens(css("1deg"), css("2deg"), "animation: 'wave 1s'")).toBe(
      true,
    );
    expect(reopens(css("1deg"), css("2deg"), "bg-card")).toBe(false);
    const global = { names: new Set(["wave"]) };
    expect(reopens(css("1deg"), css("2deg"), "", { global })).toBe(true);
    const alone = (angle: string) =>
      `@keyframes spin { to { rotate: ${angle}; } }`;
    expect(reopens(alone("1deg"), alone("2deg"), "")).toBe(true);
  });

  it("traces a utility by its name", () => {
    const css = (width: string) =>
      `@utility wrap { width: ${width}; --gutter: 1px; }`;
    const others = "wrap";
    expect(reopens(css("1px"), css("2px"), "wrap")).toBe(true);
    expect(reopens(css("1px"), css("2px"), "card", { others })).toBe(false);
    expect(reopens(css("1px"), css("2px"), "card")).toBe(true);
    const applied = `${css("1px")} body { @apply wrap; }`;
    const changed = `${css("2px")} body { @apply wrap; }`;
    expect(reopens(applied, changed, "card", { others })).toBe(true);
  });

  it("traces a registered property by its name", () => {
    const css = (value: string) =>
      `@property --angle { syntax: "<angle>"; inherits: true; initial-value: ${value}; }`;
    expect(reopens(css("0deg"), css("1deg"), "var(--angle)")).toBe(true);
    expect(reopens(css("0deg"), css("1deg"), "bg-card")).toBe(false);
  });
});

describe("a class that code joins from two pieces", () => {
  it.each([
    [".badgeLarge", '"badge" + size; size = "Large"'],
    [".strawberry", '"straw" + kind; kind = "berry"'],
    [".card-strawberry", '"card-straw" + kind; kind = "berry"'],
  ])("counts for %s", (selector, code) => {
    const css = (color: string) => `${selector} { color: ${color}; }`;
    const others = { others: selector.slice(1) };
    expect(reopens(css("red"), css("blue"), code, others)).toBe(true);
    expect(reopens(css("red"), css("blue"), "straw badge", others)).toBe(false);
  });
  it("counts for the token of a utility", () => {
    const css = (color: string) => `@theme { --color-cranberry: ${color}; }`;
    const code = '"bg-cran" + kind; kind = "berry"';
    expect(reopens(css("red"), css("blue"), code)).toBe(true);
    expect(reopens(css("red"), css("blue"), "bg-cran")).toBe(false);
  });
  it("does not count for a piece of one letter", () => {
    const css = (color: string) => `.border { color: ${color}; }`;
    const others = { others: "border" };
    expect(reopens(css("red"), css("blue"), "b order", others)).toBe(false);
  });
});

describe("the order of layers", () => {
  const rules =
    "@layer two { .a { color: red; } } @layer one { .a { color: blue; } }";
  const others = { others: "a b" };
  it.each([
    ["a block", (name: string) => `@layer ${name} { .b { top: 0; } }`],
    ["a statement", (name: string) => `@layer ${name};`],
    ["an import", (name: string) => `@import "./b.css" layer(${name});`],
  ])("counts when only %s decides it", (_, first) => {
    const [before, after] = [first("one"), first("two")];
    expect(reopens(before + rules, after + rules, "a", others)).toBe(true);
  });
  it.each([
    [
      "the rules",
      (one: string, two: string) => `@layer { ${one} } @layer { ${two} }`,
    ],
    [
      "a layer inside them",
      (one: string, two: string) =>
        `@layer { @layer in { ${one} } } @layer /* two */ { @layer in { ${two} } }`,
    ],
  ])("tells two layers without a name apart by %s", (_, css) => {
    const first = ".card.card { color: red; }";
    const [blue, other] = [".card { color: blue; }", ".b { top: 0; }"];
    const before = css(first, `${blue} ${other}`);
    expect(reopens(before, css(`${first} ${blue}`, other), "card")).toBe(true);
    // An edit inside a layer reaches only the items that use the rule.
    const options = { others: "b" };
    const after = css(first, `${blue} .b { top: 1px; }`);
    expect(reopens(before, after, "card", options)).toBe(false);
    expect(reopens(before, after, "b", options)).toBe(true);
  });

  it("is not what a layer has in it", () => {
    const css = (top: number) => `@layer one { .b { top: ${top}; } } ${rules}`;
    expect(reopens(css(0), css(1), "a", others)).toBe(false);
    expect(reopens(css(0), css(1), "b", others)).toBe(true);
  });
});

it("knows whether @apply comes after a custom property", () => {
  const css = (body: string) => `.a { ${body} color: var(--tone); }`;
  const [own, apply] = ["--tone: red;", "@apply [--tone:blue];"];
  const options = { others: "a" };
  for (const more of ["", "display: block; "])
    expect(
      reopens(css(more + own + apply), css(more + apply + own), "a", options),
    ).toBe(true);
});

describe("the text of a part", () => {
  it("has no comments and no extra spaces", () => {
    const before = `@media (min-width:1px) and (max-width: 9px) {
  .a > .b, .c:is(.d,.e) { color: rgb(1,2,3); --x: var(--y); }
}`;
    const after = `/* New */
@media (min-width: 1px)   and (max-width: 9px) {

  .a>.b,
  .c:is( .d, .e ) {
    /* Old */ color: rgb(
      1,
      2, /* two */
      3
    );
    --x: var( --y ); /* x */
  }
}
`;
    expect(reopens(before, after, "a b c x")).toBe(false);
  });

  it("keeps what is in quotes, and spaces that matter", () => {
    const code = "a b";
    const text = (value: string) => `.a::before { content: ${value}; }`;
    expect(reopens(text('"a  b"'), text('"a b"'), code)).toBe(true);
    expect(reopens(text('"/* a */"'), text('""'), code)).toBe(true);
    expect(reopens(".a .b { top: 0 }", ".a.b { top: 0 }", code)).toBe(true);
    expect(reopens(".a :hover { top: 0 }", ".a:hover { top: 0 }", code)).toBe(
      true,
    );
  });

  it("has !important", () => {
    expect(reopens("a { top: 0 }", "a { top: 0 !important }", "bg-card")).toBe(
      true,
    );
  });
});

it.each([
  ['<h1 className="a">A</h1>; <li>', "h1 li"],
  ['jsx("h1", {}), tag =\'td\'; type Tag = "p"', "h1 p td"],
  ['`h${level}`; "h" + level', "h"],
  [
    "<motion.p />; jsx(motion.li, {}); const A = motion.nav; b.h2",
    "h2 li nav p",
  ],
  ["const h = p.main; // the first li", ""],
  ["<a /><div /><svg />", ""],
])("%s can render %s", (code, tags) => {
  expect([...tagsIn(code)].sort().join(" ")).toBe(tags);
});

it.each([
  "<p dangerouslySetInnerHTML={text} />",
  '({ as: Tag = "p", ...props }) => <Tag />',
  "function Text({ size, as, ...props }: Props) {}",
  "const Tag = props.as ?? 'p';",
  "interface Props { as?: Tag }",
  "interface Props { tag: React.ElementType }",
  "interface Props { tag?: keyof JSX.IntrinsicElements }",
])("%s can render any tag", (code) => {
  expect(tagsIn(code)).toBe("any");
});

it.each(["import { a as b, c as d } from 'x'", "import * as a from 'x'"])(
  "%s renders nothing",
  (code) => {
    expect(tagsIn(code)).toEqual(new Set());
  },
);

it.each([
  [".a", ["a"], ["a"]],
  [".a:hover > .b::before", ["a", "b"], ["b"]],
  [".a~.b.c", ["a", "b", "c"], ["b", "c"]],
  [".a :is(.b > .c)", ["a"], []],
  [".a:has(> .b) p", ["a"], []],
  ["html.dark", ["dark"], []],
  [":root.a", ["a"], []],
  ["body-card.a", ["a"], ["a"]],
  [":where(.a) .b", ["b"], ["b"]],
  ["[class='.x y'] .b", ["b"], ["b"]],
  [String.raw`.md\:flex .b`, [], []],
  [".a)", [], []],
])("%s needs %j, and its element %j", (selector, classes, own) => {
  const needs = neededBy(selector);
  expect(needs.classes).toEqual(classes);
  expect(needs.subject.classes).toEqual(own);
});
