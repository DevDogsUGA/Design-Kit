/** The lint rules for classes of Tailwind CSS. Only ESLint loads this file. */
import { resolve } from "node:path";
import type { ESLint, Linter, Rule } from "eslint";
import betterTailwind from "eslint-plugin-better-tailwindcss";
import type { DesignKitPaths } from "../../core/config";

const TRACK_UTILITIES = [
  "grid-cols",
  "grid-rows",
  "auto-cols",
  "auto-rows",
  "aspect",
];
const SIZE_UTILITIES = [
  "w",
  "min-w",
  "max-w",
  "h",
  "min-h",
  "max-h",
  "size",
  "basis",
];
const OFFSET_UTILITIES = [
  ...["inset", "inset-x", "inset-y", "top", "right", "bottom", "left"],
  ...["start", "end", "translate-x", "translate-y"],
];
const SPACING_UTILITIES = [
  ...["p", "px", "py", "pt", "pr", "pb", "pl", "ps", "pe"],
  ...["m", "mx", "my", "mt", "mr", "mb", "ml", "ms", "me"],
  ...["gap", "gap-x", "gap-y"],
];
const SCROLL_SPACING_UTILITIES = [
  ...["scroll-m", "scroll-mx", "scroll-my", "scroll-mt", "scroll-mr"],
  ...["scroll-mb", "scroll-ml", "scroll-ms", "scroll-me"],
  ...["scroll-p", "scroll-px", "scroll-py", "scroll-pt", "scroll-pr"],
  ...["scroll-pb", "scroll-pl", "scroll-ps", "scroll-pe"],
];

/** Values relative to a container or the viewport. */
const FLUID_LAYOUT_VALUES = [
  ...["*%", "calc(*)", "clamp(*)", "min(*)", "max(*)"],
  // "*vw" also matches the dynamic units in 100dvw, 100svw and 100lvw.
  ...["*vw", "*vh", "*vi", "*vb"],
  ...["*cqw", "*cqh", "*cqi", "*cqb"],
  // "*vmin" also matches 100dvmin, 100svmin and 100lvmin.
  ...["*vmin", "*vmax", "*cqmin", "*cqmax"],
];
/** A width in characters suits a box, not an offset or a gap. */
const SIZE_VALUES = [...FLUID_LAYOUT_VALUES, "*ch"];

function allowValues(utilities: string[], values: string[]): string[] {
  return utilities.flatMap((utility) =>
    values.map((value) => `${utility}-[${value}]`),
  );
}

/**
 * Layout values that Tailwind CSS v4 can only express in brackets.
 *
 * In an entry, `*` matches one or more characters. @shadcn/lint removes
 * variants, `!` and a leading `-` from a class before it compares them, so
 * `translate-y-[*%]` also matches `lg:-translate-y-[200%]`.
 *
 * Sizes, offsets, spacing and scroll spacing accept percentages, `calc()`,
 * `clamp()`, `min()`, `max()`, and viewport and container units, such as
 * `top-[10vh]` and `scroll-mt-[calc(1rem+91px)]`. Only sizes accept `ch`.
 * A fixed length such as `top-[20px]` still needs a value from the scale.
 *
 * An entry cannot inspect what `*` matched, so the list also accepts
 * `w-[calc(400px)]` and `p-[13px_5%]`.
 */
export const DEFAULT_ARBITRARY_VALUES_ALLOW: readonly string[] = [
  ...allowValues(TRACK_UTILITIES, ["*"]),
  ...allowValues(SIZE_UTILITIES, SIZE_VALUES),
  ...allowValues(OFFSET_UTILITIES, FLUID_LAYOUT_VALUES),
  ...allowValues(SPACING_UTILITIES, FLUID_LAYOUT_VALUES),
  ...allowValues(SCROLL_SPACING_UTILITIES, FLUID_LAYOUT_VALUES),
];

/** The helpers that @shadcn/lint reads by default. */
const CLASS_HELPERS = new Set([
  ...["cn", "cx", "clsx", "twMerge", "twJoin", "classNames"],
  ...["cva", "tv"],
]);
/** Helpers whose objects hold classes in their values, not in their keys. */
const VARIANT_HELPERS = new Set(["cva", "tv"]);
/** `className`, and props such as `containerClassName`, as in @shadcn/lint. */
const CLASS_ATTRIBUTE = /^(?!data-|aria-).*class(name)?s?$/i;

/** Stands for an expression inside a template literal. */
const EXPRESSION = "${...}";

/** The parts of an ESTree, JSX, or TypeScript node that the rule reads. */
interface SyntaxNode {
  type: string;
  value?: unknown;
  name?: unknown;
  expression?: SyntaxNode;
  expressions?: SyntaxNode[];
  quasis?: { value: { raw: string; cooked?: string | null } }[];
  elements?: (SyntaxNode | null)[];
  properties?: SyntaxNode[];
  key?: SyntaxNode;
  consequent?: SyntaxNode;
  alternate?: SyntaxNode;
  operator?: string;
  left?: SyntaxNode;
  right?: SyntaxNode;
  callee?: SyntaxNode;
  arguments?: SyntaxNode[];
}

/** Indexes of `char` in a class, except inside `[...]` and `(...)`. */
function indexesOutsideBrackets(text: string, char: string): number[] {
  const indexes: number[] = [];
  let brackets = 0;
  let parens = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "[") brackets++;
    else if (text[i] === "]") brackets--;
    else if (brackets > 0) continue;
    else if (text[i] === "(") parens++;
    else if (text[i] === ")") parens--;
    else if (text[i] === char && parens === 0) indexes.push(i);
  }
  return indexes;
}

/** Removes variants, `!`, and a leading `-`, as @shadcn/lint does. */
function utilityOf(token: string): string {
  const colon = indexesOutsideBrackets(token, ":").at(-1) ?? -1;
  return token
    .slice(colon + 1)
    .replace(/^!/, "")
    .replace(/!$/, "")
    .replace(/^-/, "");
}

/** True for `bg-black/[31%]`, and false for `bg-black/65` and `aspect-[16/10]`. */
function hasArbitraryModifier(token: string): boolean {
  const utility = utilityOf(token);
  return indexesOutsideBrackets(utility, "/").some(
    (slash) => utility[slash + 1] === "[" && utility.includes("]", slash + 2),
  );
}

/** Compares classes with allow entries in the way that @shadcn/lint does. */
function createAllowMatcher(entries: string[]): (token: string) => boolean {
  const toRegExp = (glob: string) =>
    new RegExp(
      `^${glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "\\S+")}$`,
    );
  // An entry with a colon names the variants too.
  const full = entries.filter((entry) => entry.includes(":")).map(toRegExp);
  const utilities = entries
    .filter((entry) => !entry.includes(":"))
    .map((entry) => toRegExp(utilityOf(entry)));
  return (token) =>
    full.some((pattern) => pattern.test(token)) ||
    utilities.some((pattern) => pattern.test(utilityOf(token)));
}

/**
 * Calls `onText` for each string of classes in an expression. `objects` says
 * whether an object holds its classes in its keys or in its values. The search
 * stops at a function call, because the rule visits every helper call itself.
 */
function visitClassText(
  node: SyntaxNode | null | undefined,
  objects: "keys" | "values",
  onText: (text: string, node: SyntaxNode) => void,
): void {
  const visit = (child: SyntaxNode | null | undefined) =>
    visitClassText(child, objects, onText);

  switch (node?.type) {
    case "Literal":
      if (typeof node.value === "string") onText(node.value, node);
      return;
    case "TemplateLiteral":
      // Joined, so that a class keeps its brackets around an expression.
      onText(
        node
          .quasis!.map(({ value }) => value.cooked ?? value.raw)
          .join(EXPRESSION),
        node,
      );
      node.expressions!.forEach(visit);
      return;
    case "ConditionalExpression":
      visit(node.consequent);
      visit(node.alternate);
      return;
    case "LogicalExpression":
      // The left side of `&&` is a condition.
      if (node.operator !== "&&") visit(node.left);
      visit(node.right);
      return;
    case "ArrayExpression":
      node.elements!.forEach(visit);
      return;
    case "ObjectExpression":
      for (const property of node.properties!) {
        if (property.type !== "Property") continue;
        visit(
          objects === "keys" ? property.key : (property.value as SyntaxNode),
        );
      }
      return;
    case "JSXExpressionContainer":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
      visit(node.expression);
  }
}

/**
 * Reports classes such as `bg-black/[31%]` and `text-sm/[17px]`.
 * shadcn/no-arbitrary-values reads brackets only after a `-`, so it misses them.
 */
const noArbitraryModifiers: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: { description: "Disallow arbitrary values in Tailwind modifiers." },
    schema: [
      {
        type: "object",
        properties: { allow: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
    messages: {
      arbitraryModifier:
        '"{{className}}" has an arbitrary modifier. Use a value from the scale, such as "bg-black/65" or "text-sm/6", or a theme token.',
    },
  },
  create(context) {
    const { allow = [] } = (context.options[0] ?? {}) as { allow?: string[] };
    const isAllowed = createAllowMatcher(allow);

    const check = (text: string, node: SyntaxNode) => {
      for (const className of text.split(/\s+/)) {
        if (!hasArbitraryModifier(className) || isAllowed(className)) continue;
        context.report({
          node: node as unknown as Rule.Node,
          messageId: "arbitraryModifier",
          data: { className },
        });
      }
    };

    return {
      JSXAttribute(node: SyntaxNode) {
        const { name } = node.name as SyntaxNode;
        if (typeof name !== "string" || !CLASS_ATTRIBUTE.test(name)) return;
        visitClassText(node.value as SyntaxNode | null, "values", check);
      },
      CallExpression(node) {
        const call = node as unknown as SyntaxNode;
        const name = call.callee!.name;
        if (typeof name !== "string" || !CLASS_HELPERS.has(name)) return;
        for (const argument of call.arguments!) {
          visitClassText(
            argument,
            VARIANT_HELPERS.has(name) ? "values" : "keys",
            check,
          );
        }
      },
    };
  },
};

export const designKitPlugin: ESLint.Plugin = {
  meta: { name: "design-kit" },
  rules: { "no-arbitrary-modifiers": noArbitraryModifiers },
};

export function tailwindConfig(
  rootDir: string,
  paths: DesignKitPaths,
  sourceFiles: string[],
): Linter.Config {
  return {
    name: "design-kit/tailwindcss",
    files: sourceFiles,
    plugins: { "better-tailwindcss": betterTailwind as ESLint.Plugin },
    settings: {
      "better-tailwindcss": {
        cwd: rootDir,
        entryPoint: resolve(rootDir, paths.theme),
      },
    },
    rules: {
      ...(betterTailwind.configs.correctness.rules as Linter.RulesRecord),
      // shadcn/no-unknown-classes reports the same classes.
      "better-tailwindcss/no-unknown-classes": "off",
    },
  };
}

/**
 * Turns off the rules that check classes of Tailwind CSS. The plugins stay in
 * the config, so that an app can still name their rules.
 */
export function withoutTailwind(sourceFiles: string[]): Linter.Config {
  const off = [
    ...Object.keys(betterTailwind.rules).map(
      (name) => `better-tailwindcss/${name}`,
    ),
    "shadcn/no-raw-colors",
    "shadcn/no-arbitrary-values",
    "shadcn/no-unknown-classes",
    "design-kit/no-arbitrary-modifiers",
  ];
  return {
    name: "design-kit/without-tailwindcss",
    files: sourceFiles,
    rules: Object.fromEntries(off.map((rule) => [rule, "off"])),
  };
}
