/** Splits a style sheet of the theme into the parts that an item can depend on. */
import postcss, { type AtRule, type ChildNode, type Container } from "postcss";
import { namesIn, wordsOf } from "./theme-names";

export interface ThemePart {
  /**
   * The part with every block around it, without comments. Two parts with the
   * same text do the same, so this is what the hash covers.
   */
  text: string;
  /** Every gate must be open, or the part does nothing for the item. */
  gates: Gate[];
  /** The custom property that the part declares, such as `--card`. */
  token: string | null;
  /** Custom properties by their names. `--color-*` stands for all with it. */
  reads: string[];
  /** Words of utilities, from `@apply`, `@variant` and `theme(colors.card)`. */
  applies: string[];
  /** Names in the part, one of which can be a `@keyframes` rule. */
  animates: string[];
  /** Paths in `@import`, `@plugin` and `url()`, as the text has them. */
  paths: string[];
  /** True for `@import` and `@reference`, which only bring in another file. */
  isImport: boolean;
}

export type Gate =
  /** What each selector of a rule needs. */
  | { kind: "selectors"; needs: SelectorNeeds[] }
  /** `isAround` is true when the part styles an element inside the utility's. */
  | { kind: "utility"; name: string; isAround: boolean }
  | { kind: "keyframes"; name: string };

interface Needs {
  classes: string[];
  /**
   * Only `data-*`, in lower case. A browser, React and a package can set any
   * other attribute without its name in the code: `showModal()` sets `open`, and
   * `htmlFor` sets `for`.
   */
  attributes: string[];
}

/** Without all of these, a selector matches nothing. */
export interface SelectorNeeds extends Needs {
  /**
   * Those of the element that gets the style. In `.hero .card` that is `card`,
   * and the element with `hero` can be in another file.
   */
  subject: Needs;
  /** The tag of that element, when it is one of `NAMED_TAGS` and says the most. */
  tag: string | null;
}

/**
 * Only code that names one of these tags renders it. An icon or a link of a
 * package that nobody reads renders `svg` or `a`, so those are not here.
 */
const NAMED_TAGS: ReadonlySet<string> = new Set(
  "h1 h2 h3 h4 h5 h6 p ul ol li dl dt dd table caption thead tbody tfoot tr th td main nav aside section article header footer figure figcaption blockquote pre form fieldset legend".split(
    " ",
  ),
);

/** Blocks that only say when or in what order their content applies. */
const WRAPPERS = new Set([
  "container",
  "layer",
  "media",
  "scope",
  "screen",
  "starting-style",
  "supports",
  "theme",
  "variant",
]);
const IMPORTS = new Set(["import", "reference"]);

/** The blocks around a node. */
interface Around {
  text: string;
  gates: Gate[];
  reads: string[];
  applies: string[];
}

/** A file that postcss cannot read is one part, which counts for every item. */
export function splitTheme(css: string): ThemePart[] {
  let root: Container;
  try {
    root = postcss.parse(css);
  } catch {
    return [
      {
        ...describe(css),
        text: css,
        gates: [],
        token: null,
        applies: [...namesIn(css)].flatMap(wordsOf),
        paths: [],
        isImport: false,
      },
    ];
  }
  const parts: ThemePart[] = [];
  numberLayers(root);
  addLayers(root, parts);
  visit(root, { text: "", gates: [], reads: [], applies: [] }, parts);
  return parts;
}

/**
 * Each `@layer` block without a name is a layer of its own. With a number for a
 * name, a rule that moves from one to another gets a new text.
 */
function numberLayers(root: Container): void {
  let count = 0;
  root.walkAtRules(/^layer$/i, (node) => {
    if (node.nodes && tidy(node.params) === "") node.params = `${(count += 1)}`;
  });
}

/**
 * The first block of a layer gives it its place among the layers, also when the
 * item uses nothing in that block. So their order counts for every item.
 */
function addLayers(root: Container, parts: ThemePart[]): void {
  const order: string[] = [];
  const visitLayers = (container: Container, around: string) => {
    for (const node of container.nodes ?? []) {
      if (node.type === "rule") visitLayers(node, around);
      if (node.type !== "atrule") continue;
      const name = node.name.toLowerCase();
      const head = headOf(node);
      const isLayer =
        name === "layer" || (IMPORTS.has(name) && /\blayer\b/.test(head));
      const place = `${around}${head};`;
      if (isLayer && !order.includes(place)) order.push(place);
      if (node.nodes) visitLayers(node, `${around}${head}{`);
    }
  };
  visitLayers(root, "");
  if (order.length === 0) return;
  parts.push({
    ...{ text: order.join(""), gates: [], token: null, isImport: false },
    ...{ reads: [], applies: [], animates: [], paths: [] },
  });
}

function visit(container: Container, around: Around, parts: ThemePart[]): void {
  /** What the block declares, apart from custom properties. */
  const own: string[] = [];
  /** `@apply` can set a custom property too, and then their order decides. */
  const hasApply = (container.nodes ?? []).some(
    (node) => node.type === "atrule" && node.name.toLowerCase() === "apply",
  );
  let place = parts.length;
  const add = (
    body: string,
    more: Partial<ThemePart> = {},
    at = parts.length,
  ) => {
    const found = describe(body);
    parts.splice(at, 0, {
      ...found,
      token: null,
      isImport: false,
      ...more,
      text: `${around.text}${body}`,
      gates: [...around.gates, ...(more.gates ?? [])],
      reads: [...around.reads, ...found.reads],
      applies: [...around.applies, ...found.applies, ...(more.applies ?? [])],
    });
  };
  const flush = () => {
    if (own.length > 0) add(own.join(""), {}, place);
    own.length = 0;
    place = parts.length;
  };

  for (const node of container.nodes ?? []) {
    switch (node.type) {
      case "comment":
        break;
      case "decl":
        if (!node.prop.startsWith("--")) own.push(serialize(node));
        else {
          add(serialize(node), tokenOf(node));
          if (hasApply) own.push(`${node.prop}:;`);
        }
        break;
      case "rule": {
        flush();
        const selectors = node.selectors.map(tidySelector);
        const needs = selectors.map(neededBy);
        const outer = selectors.every(stylesParent)
          ? around.gates
          : around.gates.map(gateAround);
        visit(
          node,
          {
            ...around,
            text: `${around.text}${selectors.join(",")}{`,
            // A selector without either can match in every item.
            gates: needs.every(
              ({ classes, attributes }) =>
                classes.length > 0 || attributes.length > 0,
            )
              ? [...outer, { kind: "selectors", needs }]
              : outer,
          },
          parts,
        );
        place = parts.length;
        break;
      }
      case "atrule": {
        const name = node.name.toLowerCase();
        if (!node.nodes && container.type !== "root" && !isPathRule(name)) {
          // `@apply` stands between the declarations of a rule.
          own.push(serialize(node));
          break;
        }
        flush();
        visitAtRule(node, name);
        place = parts.length;
        break;
      }
      default: {
        const _exhaustive: never = node;
        return _exhaustive;
      }
    }
  }
  flush();

  function visitAtRule(node: AtRule, name: string) {
    if (node.nodes && (WRAPPERS.has(name) || name === "utility")) {
      const head = headOf(node);
      const { reads } = describe(head);
      visit(
        node,
        {
          text: `${around.text}${head}{`,
          gates:
            name === "utility"
              ? [
                  ...around.gates,
                  {
                    kind: "utility",
                    name: node.params.trim(),
                    isAround: false,
                  },
                ]
              : around.gates,
          reads: [...around.reads, ...reads],
          applies:
            name === "variant" || name === "screen"
              ? [...around.applies, ...[...namesIn(head)].flatMap(wordsOf)]
              : around.applies,
        },
        parts,
      );
    } else if (name.endsWith("keyframes")) {
      add(serialize(node), {
        gates: [{ kind: "keyframes", name: unquoted(node.params) }],
      });
    } else if (name === "property") {
      add(serialize(node), { token: node.params.trim() });
    } else {
      // This has `@font-face`, `@custom-variant` and every unknown rule.
      add(serialize(node), { isImport: IMPORTS.has(name) });
    }
  }
}

const isPathRule = (name: string): boolean =>
  IMPORTS.has(name) || ["plugin", "config", "source"].includes(name);

const tokenOf = ({ prop }: { prop: string }) => ({ token: prop });

function unquoted(text: string): string {
  return text.trim().replace(/^(["'])(.*)\1$/, "$2");
}

/** Reads the names in a piece of CSS. */
function describe(
  text: string,
): Pick<ThemePart, "reads" | "applies" | "animates" | "paths"> {
  const reads = new Set<string>();
  const applies = new Set<string>();
  // The name before the colon is what the part declares.
  const value = text.replace(/^--[^:]*:/, "");
  for (const [, name = "", call] of value.matchAll(CUSTOM_PROPERTY)) {
    if (!call) reads.add(name);
    // `--spacing(4)` reads `--spacing`. `--alpha()` and `--value()` are no tokens.
    else if (name === "--spacing") reads.add(name);
  }
  for (const [, params = ""] of text.matchAll(/@apply ([^;}]*)/g))
    for (const name of namesIn(params))
      for (const word of wordsOf(name)) applies.add(word);
  for (const [, path = ""] of value.matchAll(THEME_CALL))
    if (!path.startsWith("--"))
      for (const name of namesIn(path))
        for (const word of wordsOf(name)) applies.add(word);
  return {
    reads: [...reads],
    applies: [...applies],
    animates: [...namesIn(value)],
    paths: [...text.matchAll(PATH)].map(
      ([, , quoted, plain]) => quoted ?? plain ?? "",
    ),
  };
}

/** Not the end of a class such as `card--small`. */
const CUSTOM_PROPERTY = /(?<![\w-])(--[\w\u0080-\uffff-]+\*?)(\(?)/g;
const THEME_CALL = /\b(?:theme|screen)\(\s*["']?([^"'),]+)/g;
const PATH =
  /(?:@(?:import|reference|config|plugin|source) (?:url\()?|\burl\()(?:(["'])([^"']+)\1|([^\s"'()\\;]+)(?=\)))/g;

/** Writes a node again, so that comments and spaces make no difference. */
function serialize(node: ChildNode): string {
  switch (node.type) {
    case "comment":
      return "";
    case "decl":
      return `${node.prop}:${tidy(node.value)}${node.important ? "!important" : ""};`;
    case "rule":
      return `${node.selectors.map(tidySelector).join(",")}{${node.nodes.map(serialize).join("")}}`;
    case "atrule":
      return node.nodes
        ? `${headOf(node)}{${node.nodes.map(serialize).join("")}}`
        : `${headOf(node)};`;
    default: {
      const _exhaustive: never = node;
      return _exhaustive;
    }
  }
}

function headOf({ name, params }: AtRule): string {
  const text = tidy(params);
  const isCondition = /^(media|supports|container)$/i.test(name);
  return `@${name.toLowerCase()} ${isCondition ? text.replace(/\s*:\s*/g, ":") : text}`.trim();
}

const STRING = String.raw`("(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*')`;
const SPACE = new RegExp(String.raw`${STRING}|\/\*[^]*?\*\/|\s+`, "g");
const EDGE = new RegExp(String.raw`${STRING}|(\()\s+|\s+(\))|\s*(,)\s*`, "g");
const COMBINATOR = new RegExp(String.raw`${STRING}|\s*([>+~])\s*`, "g");

/** Removes comments and extra spaces, and leaves the text in quotes alone. */
function tidy(text: string): string {
  return text
    .replace(SPACE, (_, quoted?: string) => quoted ?? " ")
    .replace(
      EDGE,
      (_, quoted?: string, open?: string, close?: string, comma?: string) =>
        quoted ?? open ?? close ?? comma ?? "",
    )
    .trim();
}

const tidySelector = (selector: string): string =>
  tidy(selector).replace(
    COMBINATOR,
    (_, quoted?: string, combinator?: string) => quoted ?? combinator ?? "",
  );

/**
 * What is inside `:is()`, `:not()` and other parentheses says nothing for sure,
 * so it is left out.
 */
export function neededBy(selector: string): SelectorNeeds {
  const compounds = splitSelector(selector);
  const last = compounds.at(-1);
  // The whole page takes its colors and font sizes from these elements.
  const isPage = !last || /^(?:html|body)(?![\w-])|:root/i.test(last.open);
  const subject = isPage ? NO_NEEDS : needsOf([last]);
  const hasOnlyTag =
    subject.classes.length === 0 && subject.attributes.length === 0;
  const tag = /^[a-z\d]+(?![\w-])/i.exec(last?.open ?? "")?.[0].toLowerCase();
  return {
    ...needsOf(compounds),
    subject,
    tag: tag && hasOnlyTag && NAMED_TAGS.has(tag) ? tag : null,
  };
}

const NO_NEEDS: Needs = { classes: [], attributes: [] };

const needsOf = (compounds: readonly Compound[]): Needs => ({
  classes: compounds.flatMap(({ open }) =>
    [...open.matchAll(CLASS)].map(([, name = ""]) => name),
  ),
  attributes: compounds.flatMap(({ brackets }) =>
    brackets.flatMap((text) => {
      const name = DATA_ATTRIBUTE.exec(text)?.[1];
      return name === undefined ? [] : [name.toLowerCase()];
    }),
  ),
});

/** True for `&:hover` and `.dark &`, and false for `.title` and `& > a`. */
const stylesParent = (selector: string): boolean =>
  splitSelector(selector).at(-1)?.open.includes("&") ?? false;

/** The gate of a block for a rule in it that styles another element. */
function gateAround(gate: Gate): Gate {
  switch (gate.kind) {
    case "selectors":
      return {
        kind: "selectors",
        needs: gate.needs.map((needs) => ({
          ...needs,
          subject: NO_NEEDS,
          tag: null,
        })),
      };
    case "utility":
      return { ...gate, isAround: true };
    case "keyframes":
      return gate;
    default: {
      const _exhaustive: never = gate;
      return _exhaustive;
    }
  }
}

const CLASS = /\.([\w\u0080-\uffff-]+)/g;
const DATA_ATTRIBUTE = /^\s*(data-[\w\u0080-\uffff-]+)\s*(?:[~|^$*]?=|$)/i;

/** What a selector says about one element, without what is in parentheses. */
interface Compound {
  open: string;
  /** What each `[]` has in it. */
  brackets: string[];
}

/** The last one is for the element that gets the style. */
function splitSelector(selector: string): Compound[] {
  // An escape can stand for any character, so such a name is not looked up.
  if (selector.includes("\\")) return [];
  const outside = selector.replace(/"[^"]*"|'[^']*'/g, "").trim();
  let depth = 0;
  let last: Compound = { open: "", brackets: [] };
  let bracket: string | null = null;
  const compounds = [last];
  for (const character of outside) {
    if (character === "(" || character === "[") {
      if (depth === 0 && character === "[") bracket = "";
      depth += 1;
    } else if (character === ")" || character === "]") {
      depth -= 1;
      if (depth === 0 && bracket !== null) {
        last.brackets.push(bracket);
        bracket = null;
      }
    } else if (depth > 0) {
      if (bracket !== null) bracket += character;
    } else if (/[\s>+~]/.test(character)) {
      last = { open: "", brackets: [] };
      compounds.push(last);
    } else last.open += character;
    if (depth < 0) return [];
  }
  return depth === 0 ? compounds : [];
}
