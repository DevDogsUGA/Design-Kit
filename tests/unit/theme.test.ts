import { converter } from "culori";
import { describe, expect, it } from "vitest";
import {
  formatRatio,
  inspectContrast,
  measureContrast,
} from "../../src/theme/contrast";
import {
  findDarkSelectors,
  findDarkSwitch,
  hasToken,
  parseTheme,
  resolveToken,
} from "../../src/theme/parse";
import type { ContrastPair, DarkSwitch } from "../../src/theme/types";

/** The color tokens of UGAHacks web/app/src/styles/app.css on 2026-12-18. */
const UGAHACKS_COLORS = {
  background: "#101010",
  foreground: "#ffffff",
  card: "#1c1c1c",
  "card-foreground": "#ffffff",
  primary: "#ba0c2f",
  "primary-foreground": "#ffffff",
  muted: "#303030",
  "muted-foreground": "#c9c9c9",
  accent: "#303030",
  "accent-foreground": "#ffffff",
  destructive: "#ff8d9b",
  border: "#424242",
  ring: "#ffffff",
  success: "#14372e",
  "success-foreground": "#8deac9",
  warning: "#3e2e1d",
  "warning-foreground": "#ffd185",
  sidebar: "#161616",
  "sidebar-foreground": "#dddddd",
  "sidebar-accent": "#481723",
  "sidebar-accent-foreground": "#ffffff",
};

const TEXT_PAIRS: [background: string, foreground: string][] = [
  ["background", "foreground"],
  ["background", "muted-foreground"],
  ["card", "card-foreground"],
  ["card", "muted-foreground"],
  ["primary", "primary-foreground"],
  ["muted", "muted-foreground"],
  ["accent", "accent-foreground"],
  ["card", "destructive"],
  ["success", "success-foreground"],
  ["warning", "warning-foreground"],
  ["sidebar", "sidebar-foreground"],
  ["sidebar-accent", "sidebar-accent-foreground"],
];
const RING_PAIRS: [background: string, foreground: string][] = [
  ["background", "ring"],
  ["card", "ring"],
  ["primary", "ring"],
  ["sidebar", "ring"],
];

const UGAHACKS_PAIRS: ContrastPair[] = [
  ...TEXT_PAIRS.map(([background, foreground]) => ({
    background,
    foreground,
    use: "Text",
  })),
  ...RING_PAIRS.map(([background, foreground]) => ({
    background,
    foreground,
    use: "Focus ring",
    minimum: 3,
  })),
];

function themeOf(colors: Record<string, string>): string {
  const names = Object.keys(colors);
  return `
    @import "tailwindcss";
    :root { ${names.map((name) => `--${name}: ${colors[name]};`).join(" ")} }
    @theme inline { ${names.map((name) => `--color-${name}: var(--${name});`).join(" ")} }
    @utility surface-brand {
      --muted-foreground: #ffffff;
      --border: #ffffff70;
      background-color: var(--primary);
    }
  `;
}

/** The formula in UGAHacks src/design/contrast.ts, kept apart from culori. */
function referenceContrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [red, green, blue] = [1, 3, 5].map((start) => {
      const value = parseInt(hex.slice(start, start + 2), 16) / 255;
      return value <= 0.04045
        ? value / 12.92
        : ((value + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [
    number,
    number,
  ];
  return (light + 0.05) / (dark + 0.05);
}

function measure(
  foreground: string,
  background: string,
  options: { backdrop?: string; css?: string } = {},
) {
  const { css = "", ...rest } = options;
  const { rows } = measureContrast({
    css,
    pairs: [{ foreground, background, use: "Sample", ...rest }],
  });
  return rows[0]!;
}

describe("parseTheme", () => {
  it("reads @theme, @theme inline, :root, and @layer", () => {
    const theme = parseTheme(`
      @theme { --color-brand: #ba0c2f; }
      @theme inline { --color-card: var(--card); }
      @layer base { :root { --card: #1c1c1c; } }
      :root, :host { --ring: /* focus */ #ffffff; color: red; }
    `);
    expect(theme.scopes).toEqual({
      base: {
        "color-brand": "#ba0c2f",
        "color-card": "var(--card)",
        card: "#1c1c1c",
        ring: "#ffffff",
      },
    });
  });

  it("adds a dark scope for a .dark rule, which wins in any source order", () => {
    const theme = parseTheme(`
      .dark { --card: #000000; }
      :root { --card: #ffffff; --ring: #111111; }
    `);
    expect(theme.scopes.base).toEqual({ card: "#ffffff", ring: "#111111" });
    expect(theme.scopes.dark).toEqual({ card: "#000000", ring: "#111111" });
  });

  const LIGHT = ":root { --card: #ffffff; }";

  it.each([
    [":root.dark"],
    ["html.dark"],
    [".dark:root"],
    ['[data-theme="dark"]'],
    ["[data-theme=dark]"],
    [":root[data-theme='dark']"],
    ['html[data-theme="dark"]'],
  ])("adds a dark scope for a rule with %s", (selector) => {
    const css = `${LIGHT} @layer base { ${selector} { --card: #000000; } }`;
    expect(parseTheme(css).scopes.dark).toEqual({ card: "#000000" });
    expect(findDarkSelectors(css)).toEqual([selector]);
    // The selector also works in the option.
    expect(
      parseTheme(css, { dark: [":root", ...findDarkSelectors(css)] }).scopes,
    ).toEqual({ dark: { card: "#000000" } });
  });

  it.each([
    ["(&:is(.night *))", ".night"],
    ["(&:where(.night, .night *))", ":root.night"],
    ["(.night &)", ".night"],
    ["(&:where([data-mode=dark], [data-mode=dark] *))", '[data-mode="dark"]'],
    ["(&:is(html.night *))", "html.night"],
    ["{ &:where(.night *) { @slot; } }", ".night"],
  ])("reads the selector of @custom-variant dark %s", (variant, selector) => {
    const css = `@custom-variant dark ${variant}${variant.endsWith("}") ? "" : ";"} ${LIGHT} ${selector} { --card: #000000; }`;
    expect(findDarkSelectors(css)).toEqual([selector]);
    expect(parseTheme(css).scopes.dark).toEqual({ card: "#000000" });
  });

  it("applies every rule of one dark selector, the most specific one last", () => {
    const css = `:root.dark { --card: #000001; } html.dark { --card: #000002; --a: 1; } ${LIGHT} .dark { --card: #000003; --b: 2; }`;
    expect(findDarkSelectors(css)).toEqual([
      ".dark",
      "html.dark",
      ":root.dark",
    ]);
    expect(parseTheme(css).scopes.dark).toEqual({
      card: "#000001",
      a: "1",
      b: "2",
    });
  });

  it("prefers the selector of @custom-variant dark, and then .dark", () => {
    const rules =
      '.dark { --card: #000001; } [data-theme="dark"] { --card: #000002; }';
    expect(findDarkSelectors(rules)).toEqual([".dark"]);
    expect(
      findDarkSelectors(
        `@custom-variant dark (&:is([data-theme=dark] *)); ${rules}`,
      ),
    ).toEqual(['[data-theme="dark"]']);
  });

  it.each([
    "@media (prefers-color-scheme: dark) { :root.dark { --card: #000000; } }",
    '.preview[data-theme="dark"] { --card: #000000; }',
    ".dark .card { --card: #000000; }",
    '[data-theme="dark"] { color-scheme: dark; }',
    "/* :root.dark { --card: #000000; } */",
    "@custom-variant dark (&:is(.night *));",
    "@custom-variant dark (@media (prefers-color-scheme: dark));",
    "@custom-variant darker (&:is(.night *)); .night { --card: #000000; }",
  ])("finds no dark theme in %s", (css) => {
    expect(findDarkSelectors(css)).toEqual([]);
    expect(Object.keys(parseTheme(`${LIGHT} ${css}`).scopes)).toEqual(["base"]);
  });

  it("keeps the dark scope of a .dark rule without tokens", () => {
    const css = `${LIGHT} .dark { color-scheme: dark; }`;
    expect(findDarkSelectors(css)).toEqual([]);
    expect(parseTheme(css).scopes.dark).toEqual({ card: "#ffffff" });
  });

  it.each<[string, DarkSwitch | null]>([
    [".dark { --card: #000; }", { kind: "class", name: "dark" }],
    [".dark { color-scheme: dark; }", { kind: "class", name: "dark" }],
    [":root.dark { --card: #000; }", { kind: "class", name: "dark" }],
    ["html.dark { --card: #000; }", { kind: "class", name: "dark" }],
    [
      "@custom-variant dark (.night.deep &); .night.deep { --card: #000; }",
      { kind: "class", name: "night deep" },
    ],
    [
      ":root[data-theme='dark'] { --card: #000; }",
      { kind: "attribute", name: "data-theme", value: "dark" },
    ],
    [
      "@custom-variant dark (&:is([data-mode=night] *)); [data-mode=night] { --card: #000; }",
      { kind: "attribute", name: "data-mode", value: "night" },
    ],
    // The tokens decide, and not a rule for something else.
    [
      '.dark { color-scheme: dark; } [data-theme="dark"] { --card: #000; }',
      { kind: "attribute", name: "data-theme", value: "dark" },
    ],
    // The contrast test measures the rule of the variant, so the page shows it.
    ...[".dark { --card: #000; }", ".dark { --other: 1; }"].map(
      (rule): [string, DarkSwitch] => [
        `@custom-variant dark (&:is([data-theme=dark] *)); ${rule} [data-theme=dark] { --card: #000; }`,
        { kind: "attribute", name: "data-theme", value: "dark" },
      ],
    ),
    // The variant has no tokens here, and .dark has them.
    [
      "@custom-variant dark (&:is([data-theme=dark] *)); .dark { --card: #000; }",
      { kind: "class", name: "dark" },
    ],
    [
      "@custom-variant dark (&:is([data-dark] *)); [data-dark] { --card: #000; }",
      { kind: "other", selector: "[data-dark]" },
    ],
    [
      "@custom-variant dark (&:is(.app[data-theme=dark] *)); .app[data-theme=dark] { --card: #000; }",
      { kind: "other", selector: ".app[data-theme=dark]" },
    ],
    ["@media (prefers-color-scheme: dark) { .dark { --card: #000; } }", null],
    ["body.dark { --card: #000; }", null],
  ])("says what a page sets for the dark theme in %s", (css, expected) => {
    expect(findDarkSwitch(`${LIGHT} ${css}`)).toEqual(expected);
    // The contrast test measures a dark theme for the same CSS.
    const scopes = Object.keys(parseTheme(`${LIGHT} ${css}`).scopes);
    expect(scopes.includes("dark")).toBe(expected !== null);
  });

  it("gives @theme the lowest precedence in every scope", () => {
    const theme = parseTheme(`
      :root { --card: #111111; }
      .dark { --ring: #222222; }
      @theme { --card: #333333; --ring: #333333; }
    `);
    expect(theme.scopes.base).toEqual({ card: "#111111", ring: "#333333" });
    expect(theme.scopes.dark).toEqual({ card: "#111111", ring: "#222222" });
  });

  it("uses the last of several declarations, also across sources", () => {
    const theme = parseTheme([
      ":root { --card: #111111; --card: #222222; }",
      ":root { --ring: #111111; } :root { --ring: #222222; --card: #333333; }",
    ]);
    expect(theme.scopes.base).toEqual({ card: "#333333", ring: "#222222" });
  });

  it("reads an @utility scope", () => {
    const theme = parseTheme(themeOf(UGAHACKS_COLORS), {
      base: [":root"],
      brand: [":root", "@utility surface-brand"],
    });
    expect(resolveToken(theme, "base", "muted-foreground")).toBe("#c9c9c9");
    expect(resolveToken(theme, "brand", "muted-foreground")).toBe("#ffffff");
    expect(resolveToken(theme, "brand", "border")).toBe("#ffffff70");
    expect(resolveToken(theme, "brand", "card")).toBe("#1c1c1c");
  });

  it("ignores conditional blocks, nested rules, and other selectors", () => {
    const theme = parseTheme(`
      :root { --card: #111111; .child { --card: #222222; } @media print { --card: #222222; } }
      @media (prefers-color-scheme: dark) { :root { --card: #222222; } .dark { --card: #222222; } }
      @layer base { @media print { :root { --card: #222222; } } }
      @media print { @layer base { :root { --card: #222222; } } }
      @supports (color: oklch(0 0 0)) { :root { --card: #222222; } }
      @container (width > 1px) { :root { --card: #222222; } }
      :root .child { --card: #222222; }
    `);
    expect(theme.scopes).toEqual({ base: { card: "#111111" } });
  });

  it("removes names that are reset to initial", () => {
    const theme = parseTheme(`
      @theme { --color-a: #111111; --color-b: #222222; --spacing-a: 1rem; }
      @theme { --color-*: initial; --color-c: #333333; }
      :root { --spacing-a: initial; }
    `);
    expect(theme.scopes.base).toEqual({ "color-c": "#333333" });
  });

  it("throws when a listed selector matches no rule", () => {
    expect(() =>
      parseTheme(":root { --card: #111111; }", {
        brand: [":root", "@utility surface-brand"],
      }),
    ).toThrow(/Scope "brand".*"@utility surface-brand"/);
    expect(
      parseTheme("@theme { --a: 1; }", { base: [":root"] }).scopes,
    ).toEqual({ base: { a: "1" } });
  });

  it("lists the scales that @theme declares", () => {
    const { scales } = parseTheme(`
      @theme {
        --text-section--line-height: 1.15;
        --text-section: 2rem;
        --text-shadow-sm: 0 1px black;
        --text-sm--line-height: 1.2;
        --spacing: 0.25rem;
        --spacing-page-end: 5rem;
        --radius-md: 12px;
        --font-weight-medium: 620;
        --font-sans: Geist;
        --breakpoint-sm: 33.8125rem;
        --color-card: red;
      }
      :root { --radius: 0.5rem; }
    `);
    expect(scales).toEqual([
      {
        scale: "text",
        name: "section",
        token: "text-section",
        value: "2rem",
        companions: { "line-height": "1.15" },
      },
      ...(
        [
          ["spacing", "", "spacing", "0.25rem"],
          ["spacing", "page-end", "spacing-page-end", "5rem"],
          ["radius", "md", "radius-md", "12px"],
          ["font-weight", "medium", "font-weight-medium", "620"],
          ["breakpoint", "sm", "breakpoint-sm", "33.8125rem"],
        ] as const
      ).map(([scale, name, token, value]) => ({
        scale,
        name,
        token,
        value,
        companions: {},
      })),
    ]);
  });
});

describe("resolveToken", () => {
  const resolve = (declarations: string, name: string) =>
    resolveToken(parseTheme(`:root { ${declarations} }`), "base", name);

  it("prefers --card to --color-card", () => {
    expect(resolve("--card: #111111; --color-card: #222222;", "card")).toBe(
      "#111111",
    );
    expect(resolve("--color-card: #222222;", "card")).toBe("#222222");
    expect(resolve("--card: #111111;", "--card")).toBe("#111111");
  });

  it("follows references, also inside a function", () => {
    expect(resolve("--a: var(--b); --b: var( --c ); --c: red;", "a")).toBe(
      "red",
    );
    expect(
      resolve("--a: hsl(var(--h) 50% / var(--o, 50%)); --h: 10 20%;", "a"),
    ).toBe("hsl(10 20% 50% / 50%)");
    expect(resolve("--card: #111111;", "var(--card)")).toBe("#111111");
  });

  it.each([
    ["var(--nope, #111111)", "#111111"],
    ["var(--nope, var(--nada, rgb(1, 2, 3)))", "rgb(1, 2, 3)"],
    ["var(--broken, #111111)", "#111111"],
    ["var(--ok, var(--a))", "#222222"],
  ])("resolves the fallback in %s", (value, expected) => {
    const declarations = `--a: ${value}; --broken: var(--nope); --ok: #222222;`;
    expect(resolve(declarations, "a")).toBe(expected);
  });

  it("names the token and scope when a name is missing", () => {
    expect(() => resolve("--card: #111111;", "crad")).toThrow(
      /Token "crad" does not exist in scope "base"/,
    );
    expect(() => resolve("--card: var(--nope);", "card")).toThrow(
      /Token "card".*--card refers to --nope/,
    );
    expect(() => resolve("", "constructor")).toThrow(/"constructor"/);
  });

  it.each([
    ["--a: var(--a);", "--a, --a"],
    ["--a: var(--b); --b: var(--c); --c: var(--b);", "--b, --c, --b"],
    ["--a: var(--b, red); --b: var(--a, red);", "--a, --b, --a"],
    ["--a: var(--nope, var(--a));", "--a, --a"],
  ])("throws for the cycle in %s", (declarations, cycle) => {
    expect(() => resolve(declarations, "a")).toThrow(
      `Token "a" cannot be resolved in scope "base". Its var() references form a cycle: ${cycle}.`,
    );
  });

  it("rejects a malformed reference and an unknown scope", () => {
    expect(() => resolve("--a: var(b);", "a")).toThrow(/invalid var/);
    expect(() => resolveToken(parseTheme(""), "dark", "card")).toThrow(
      /no scope "dark"/,
    );
  });

  it("accepts CSS colors and reports which names exist", () => {
    const theme = parseTheme(":root { --card: #111111; }");
    expect(resolveToken(theme, "base", "#ABCDEF")).toBe("#ABCDEF");
    expect(resolveToken(theme, "base", "White")).toBe("White");
    expect(hasToken(theme, "base", "card")).toBe(true);
    expect(hasToken(theme, "base", "white")).toBe(true);
    expect(hasToken(theme, "base", "ring")).toBe(false);
  });
});

describe("measureContrast", () => {
  it("matches the UGAHacks formula for its 12 text and 4 focus ring pairs", () => {
    const { rows } = measureContrast({
      css: themeOf(UGAHACKS_COLORS),
      pairs: UGAHACKS_PAIRS,
    });
    expect(rows).toHaveLength(16);
    for (const { pair, foreground, background, ratio, pass } of rows) {
      const colors = UGAHACKS_COLORS as Record<string, string>;
      expect(foreground).toBe(colors[pair.foreground]);
      expect(background).toBe(colors[pair.background]);
      expect(ratio).toBeCloseTo(referenceContrast(foreground, background), 10);
      expect(pass).toBe(true);
    }
  });

  it("gives oklch() ratios within 0.05 of hex", () => {
    const toOklch = converter("oklch");
    const oklch = Object.fromEntries(
      Object.entries(UGAHACKS_COLORS).map(([name, hex]) => {
        const { l, c, h = 0 } = toOklch(hex)!;
        return [name, `oklch(${l.toFixed(3)} ${c.toFixed(3)} ${h.toFixed(3)})`];
      }),
    );
    const [hexRows, oklchRows] = [UGAHACKS_COLORS, oklch].map(
      (colors) =>
        measureContrast({ css: themeOf(colors), pairs: UGAHACKS_PAIRS }).rows,
    );
    for (const [index, row] of oklchRows!.entries()) {
      expect(Math.abs(row.ratio - hexRows![index]!.ratio)).toBeLessThan(0.05);
    }
  });

  it.each([
    "#f00",
    "#FF0000",
    "#ff0000ff",
    "rgb(255, 0, 0)",
    "rgb(255 0 0 / 100%)",
    "rgba(255, 0, 0, 1)",
    "hsl(0, 100%, 50%)",
    "hsl(0deg 100% 50%)",
    "oklch(62.7955% 0.257683 29.2339)",
    "oklch(\n  0.627955 0.257683 29.2339\n)",
    "red",
  ])("parses %s", (color) => {
    const row = measure(color, "#ffffff");
    expect(row.foreground).toBe("#ff0000");
    expect(row.ratio).toBeCloseTo(referenceContrast("#ff0000", "#ffffff"), 2);
  });

  it("measures #ff6467 on #333241 as a failure that prints 4.34", () => {
    const row = measure("#ff6467", "#333241");
    expect(row.ratio).toBeCloseTo(4.3451, 4);
    expect(row).toMatchObject({ minimum: 4.5, pass: false });
    expect(formatRatio(row.ratio)).toBe("4.34");
  });

  it("composites a translucent foreground", () => {
    const row = measure("#ffffff70", "#101010");
    // Without compositing, this measures 19.03.
    expect(row.ratio).toBeCloseTo(4.37, 2);
    expect(row.foreground).toBe("#797979");
  });

  it("composites a translucent background over its backdrop", () => {
    const row = measure("ring", "border", {
      css: ":root { --ring: #fff; --border: rgb(0 0 0 / 50%); --page: #fff; }",
      backdrop: "page",
    });
    expect(row.background).toBe("#808080");
    expect(row.ratio).toBeCloseTo(referenceContrast("#ffffff", "#808080"), 1);
  });

  it("requires an opaque backdrop behind a translucent background", () => {
    expect(() => measure("#ffffff", "#00000080")).toThrow(
      /Background "#00000080" has alpha.*"backdrop"/,
    );
    expect(() =>
      measure("#ffffff", "#00000080", { backdrop: "#ffffff80" }),
    ).toThrow(/Backdrop "#ffffff80" has alpha/);
  });

  it("clamps a color outside sRGB", () => {
    const row = measure("oklch(0.7 0.4 150)", "#000000");
    expect(row.foreground).toMatch(/^#00[\da-f]{2}00$/);
    expect(row.ratio).toBeCloseTo(
      referenceContrast(row.foreground, "#000000"),
      1,
    );
    expect(measure("oklch(1.5 0 0)", "#000000").ratio).toBeCloseTo(21, 5);
  });

  it.each([
    "color-mix(in oklab, red, blue)",
    "oklch(from red l c h)",
    "0 0% 100%",
    "ffffff",
    "1rem",
  ])("names the token when it cannot parse %s", (value) => {
    const css = `:root { --card: ${value}; }`;
    expect(() => measure("#ffffff", "card", { css })).toThrow(
      `"card" is "${value}" in scope "base"`,
    );
  });

  it("compares the unrounded ratio", () => {
    const { ratio } = measure("#ff6467", "#333241");
    const passes = (minimum: number) =>
      measureContrast({
        css: "",
        pairs: [
          { foreground: "#ff6467", background: "#333241", use: "", minimum },
        ],
      }).rows[0]!.pass;
    expect(passes(ratio)).toBe(true);
    expect(passes(ratio + 1e-9)).toBe(false);
  });

  it("checks every scope unless the pair lists some", () => {
    const css = ":root { --card: #fff; } .dark { --card: #000; }";
    const pair = { foreground: "#777777", background: "card", use: "Text" };
    const scopesOf = (scopes?: string[]) =>
      measureContrast({ css, pairs: [{ ...pair, scopes }] }).rows.map(
        (row) => row.scope,
      );
    expect(scopesOf()).toEqual(["base", "dark"]);
    expect(scopesOf(["dark"])).toEqual(["dark"]);
    expect(() => scopesOf(["drak"])).toThrow(/no scope "drak"/);
  });

  it("lists every pair that it cannot measure in one error", () => {
    const pairs = ["one", "two"].map((foreground) => ({
      foreground,
      background: "#000000",
      use: foreground,
    }));
    expect(() => measureContrast({ css: "", pairs })).toThrow(
      /Token "one"[^]*Token "two"/,
    );
  });

  it("measures disallowed pairs where their tokens exist", () => {
    const disallowed = [
      { foreground: "glow", background: "#000000", reason: "Too dim" },
    ];
    const css = ":root { --card: #fff; } .dark { --glow: #333333; }";
    const report = measureContrast({ css, pairs: [], disallowed });
    expect(report.disallowed).toEqual([
      { scope: "dark", pair: disallowed[0], ratio: expect.any(Number) },
    ]);
    expect(() => measureContrast({ css: "", pairs: [], disallowed })).toThrow(
      /Disallowed pair "glow" on "#000000": Token "glow"/,
    );
  });

  describe("disallowed pair scopes", () => {
    const css = ":root { --card: #fff; } .dark { --glow: #333333; }";
    const inspect = (scopes?: string[], foreground = "glow") =>
      inspectContrast({
        css,
        pairs: [],
        disallowed: [
          { foreground, background: "#000000", reason: "Too dim", scopes },
        ],
      });

    it("measures only the listed scopes", () => {
      const scopesOf = (scopes?: string[]) => {
        const { report, problems } = inspect(scopes, "card");
        expect(problems).toEqual([]);
        return report.disallowed.map(({ scope }) => scope);
      };
      expect(scopesOf()).toEqual(["base", "dark"]);
      expect(scopesOf(["dark"])).toEqual(["dark"]);
      expect(scopesOf(["base", "dark"])).toEqual(["base", "dark"]);
    });

    it("reports a scope that the theme does not have", () => {
      expect(inspect(["drak"])).toEqual({
        report: { rows: [], disallowed: [] },
        problems: [
          'Disallowed pair "glow" on "#000000": The theme has no scope "drak". Its scopes are: base, dark.',
        ],
      });
    });

    it("reports a missing token only in a listed scope", () => {
      expect(inspect().problems).toEqual([]);
      expect(inspect(["dark"]).problems).toEqual([]);
      const { report, problems } = inspect(["base", "dark"]);
      expect(report.disallowed.map(({ scope }) => scope)).toEqual(["dark"]);
      expect(problems).toEqual([
        expect.stringMatching(
          /^Disallowed pair "glow" on "#000000": Token "glow" does not exist in scope "base"/,
        ),
      ]);
    });
  });
});

describe("formatRatio", () => {
  it.each([
    [4.3451, "4.34"],
    [4.499, "4.49"],
    [4.499999999999999, "4.49"],
    [4.35, "4.35"],
    [4.5, "4.50"],
    [1, "1.00"],
    [21, "21.00"],
  ])("prints %d as %s", (ratio, expected) => {
    expect(formatRatio(ratio)).toBe(expected);
  });

  it("prints black on white as 21.00", () => {
    expect(formatRatio(measure("#000000", "#ffffff").ratio)).toBe("21.00");
  });

  it("lets a property outside a var() cycle use its fallback while rejecting the cycle itself", () => {
    const theme = parseTheme(":root { --a: var(--a); --b: var(--a, white); }");
    expect(resolveToken(theme, "base", "b")).toBe("white");
    expect(() => resolveToken(theme, "base", "a")).toThrow(/cycle/);
  });
});
