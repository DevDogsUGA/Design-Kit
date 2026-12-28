import { colorsNamed } from "culori/fn";
import postcss, { type Container } from "postcss";
import type {
  DarkSwitch,
  ParsedTheme,
  ScaleName,
  ThemeScaleToken,
} from "./types";

/**
 * Reads the custom properties of a theme from CSS text. Several sources behave
 * like one file in the given order.
 *
 * `scopes` maps a scope name to selectors, lowest precedence first. The default
 * is `base` with `:root`, plus `dark` with `:root` and the selectors that
 * `findDarkSelectors` finds. A `.dark` rule without tokens also makes a `dark`
 * scope. A selector such as `@utility surface-brand` names a utility.
 * Throws when no rule has a listed selector, except for `:root`, because a
 * theme may declare everything in `@theme`.
 */
export function parseTheme(
  css: string | readonly string[],
  scopes?: Record<string, string[]>,
): ParsedTheme {
  const { blocks, darkVariants } = readSources(css);

  const themeTokens = new Map<string, string>();
  for (const block of blocks) {
    if (block.isTheme) applyDeclarations(themeTokens, block);
  }

  const hasSelector = (selector: string) =>
    blocks.some((block) => block.selectors.includes(selector));
  const dark = darkScopeOf(blocks, darkVariants);
  const selectorsByScope = scopes ?? {
    base: [":root"],
    ...(dark.length > 0 ? { dark: [":root", ...dark] } : {}),
  };

  const parsedScopes: [string, Record<string, string>][] = [];
  for (const [scope, selectors] of Object.entries(selectorsByScope)) {
    const tokens = new Map(themeTokens);
    for (const selector of selectors.map(normalizeSpace)) {
      if (selector !== ":root" && !hasSelector(selector)) {
        throw new Error(
          `Scope "${scope}" lists the selector "${selector}", but no rule outside @media, @supports, and @container has it.`,
        );
      }
      for (const block of blocks) {
        if (block.selectors.includes(selector)) {
          applyDeclarations(tokens, block);
        }
      }
    }
    parsedScopes.push([scope, Object.fromEntries(tokens)]);
  }

  return {
    scopes: Object.fromEntries(parsedScopes),
    scales: readScales(themeTokens),
  };
}

/**
 * Lists the selectors of the rules that hold the tokens of the dark theme, as
 * the CSS writes them, lowest precedence first. The first of these that has
 * tokens wins: the selector of `@custom-variant dark`, `.dark`, and
 * `[data-theme="dark"]`. Each one also counts with `:root` or `html`. A rule in
 * `@media` does not count, and neither does one with more parts, such as
 * `.preview.dark`. Returns an empty list when no rule qualifies.
 */
export function findDarkSelectors(css: string | readonly string[]): string[] {
  const { blocks, darkVariants } = readSources(css);
  return darkSelectorsOf(blocks, darkVariants);
}

/**
 * Says what a page sets to show the dark theme that `parseTheme` finds. Returns
 * null when the theme has no `dark` scope. When `.dark` has tokens, the answer is
 * that class, also when `@custom-variant dark` names another selector with
 * tokens.
 */
export function findDarkSwitch(
  css: string | readonly string[],
): DarkSwitch | null {
  const { blocks, darkVariants } = readSources(css);
  const [selector] = darkSelectorsOf(blocks, []).includes(".dark")
    ? [".dark"]
    : darkScopeOf(blocks, darkVariants);
  if (selector === undefined) return null;
  const name = withoutRootElement(selector) ?? selector;
  if (/^(\.[\w-]+)+$/.test(name)) {
    return { kind: "class", name: name.slice(1).replaceAll(".", " ") };
  }
  const [, attribute, value] = /^\[([\w-]+)="([\w-]+)"\]$/.exec(name) ?? [];
  return attribute !== undefined && value !== undefined
    ? { kind: "attribute", name: attribute, value }
    : { kind: "other", selector };
}

/** The selectors of the `dark` scope. A `.dark` rule needs no tokens for it. */
function darkScopeOf(
  blocks: readonly Block[],
  darkVariants: readonly string[],
): string[] {
  const found = darkSelectorsOf(blocks, darkVariants);
  const hasRule = blocks.some(({ selectors }) => selectors.includes(".dark"));
  return found.length === 0 && hasRule ? [".dark"] : found;
}

function darkSelectorsOf(
  blocks: readonly Block[],
  darkVariants: readonly string[],
): string[] {
  const selectors = [
    ...new Set(
      blocks
        .filter(({ declarations }) => declarations.length > 0)
        .flatMap((block) => block.selectors),
    ),
  ];
  for (const name of [...darkVariants, ".dark", '[data-theme="dark"]']) {
    const found = selectors.filter(
      (selector) => withoutRootElement(selector) === name,
    );
    if (found.length > 0) {
      return found.sort((a, b) => rootWeight(a) - rootWeight(b));
    }
  }
  return [];
}

/** `:root.dark` is more specific than `html.dark`, and `.dark` is the least. */
function rootWeight(selector: string): number {
  return selector.includes(":root") ? 2 : selector.startsWith("html") ? 1 : 0;
}

/**
 * Returns `.dark` for `:root.dark`, `html.dark` and `.dark`, with double quotes
 * in attributes. Returns null for a selector that has other parts.
 */
function withoutRootElement(selector: string): string | null {
  const name = selector
    .replace(/^(:root|html)(?=[.[])|:root$/, "")
    .replace(
      /\[\s*([\w-]+)\s*=\s*["']?([\w-]+)["']?\s*\]/g,
      (_, attribute: string, value: string) => `[${attribute}="${value}"]`,
    );
  return /^(\.[\w-]+|\[[^\]]+\])+$/.test(name) ? name : null;
}

/** Selectors in `&:is(.dark *)`, `&:where(.dark, .dark *)` or `.dark &`. */
function readDarkVariant(text: string): string[] {
  const lists = [...text.matchAll(/:(?:is|where)\(([^()]*)\)/g)].map(
    ([, list = ""]) => list,
  );
  const [, ancestor] = /^\(?\s*([^&\s]+)\s+&\s*\)?$/.exec(text) ?? [];
  return [...lists.flatMap((list) => list.split(",")), ancestor ?? ""]
    .map((item) => withoutRootElement(item.trim().replace(/\s+\*$/, "")))
    .filter((name) => name !== null);
}

function readSources(css: string | readonly string[]): {
  blocks: Block[];
  /** Names from `@custom-variant dark`. A later rule replaces an earlier one. */
  darkVariants: string[];
} {
  const blocks: Block[] = [];
  let darkVariants: string[] = [];
  for (const source of typeof css === "string" ? [css] : css) {
    const root = postcss.parse(source);
    collectBlocks(root, blocks);
    root.walkAtRules("custom-variant", (rule) => {
      const [, inline] = /^dark(?![\w-])\s*([^]*)$/.exec(rule.params) ?? [];
      if (inline === undefined) return;
      const nested: string[] = [];
      rule.walkRules(({ selector }) => {
        nested.push(selector);
      });
      darkVariants = [inline, ...nested].flatMap(readDarkVariant);
    });
  }
  return { blocks, darkVariants };
}

/**
 * Returns the value of a token or CSS color in one scope, with every `var()`
 * reference followed. A name such as `card` resolves to `--card`, then
 * `--color-card`. Throws an error that names the token when it is missing or
 * when its references form a cycle.
 */
export function resolveToken(
  theme: ParsedTheme,
  scope: string,
  tokenOrColor: string,
): string {
  const tokens = tokensOf(theme, scope);
  const property = findProperty(tokens, tokenOrColor);
  if (property === undefined && !isColorText(tokenOrColor)) {
    const name = tokenOrColor.trim().replace(/^--/, "");
    throw new Error(
      `Token "${tokenOrColor}" does not exist in scope "${scope}". The theme declares neither --${name} nor --color-${name}.`,
    );
  }
  try {
    return property === undefined
      ? substitute(tokens, tokenOrColor.trim(), [])
      : follow(tokens, property, []);
  } catch (error) {
    if (!(error instanceof ReferenceProblem)) throw error;
    throw new Error(
      `Token "${tokenOrColor}" cannot be resolved in scope "${scope}". ${error.message}`,
      { cause: error },
    );
  }
}

/** Reports whether `resolveToken` would find the name, or it is a CSS color. */
export function hasToken(
  theme: ParsedTheme,
  scope: string,
  tokenOrColor: string,
): boolean {
  return (
    isColorText(tokenOrColor) ||
    findProperty(tokensOf(theme, scope), tokenOrColor) !== undefined
  );
}

export function isNamedColor(text: string): boolean {
  const name = text.trim().toLowerCase();
  return name === "transparent" || Object.hasOwn(colorsNamed, name);
}

/** The custom properties that one rule or `@theme` block declares directly. */
interface Block {
  isTheme: boolean;
  selectors: string[];
  declarations: { name: string; value: string }[];
}

/**
 * Visits the top level and `@layer`. Every other nested block, such as
 * `@media` or a nested rule, applies only under a condition, so it is skipped.
 */
function collectBlocks(container: Container, blocks: Block[]): void {
  for (const node of container.nodes ?? []) {
    if (node.type === "rule") {
      blocks.push(
        readBlock(node, { selectors: node.selectors.map(normalizeSpace) }),
      );
    } else if (node.type === "atrule" && node.nodes) {
      if (node.name === "layer") {
        collectBlocks(node, blocks);
      } else if (node.name === "theme") {
        blocks.push(readBlock(node, { isTheme: true }));
      } else if (node.name === "utility") {
        const selector = normalizeSpace(`@utility ${node.params}`);
        blocks.push(readBlock(node, { selectors: [selector] }));
      }
    }
  }
}

function readBlock(
  container: Container,
  { isTheme = false, selectors = [] as string[] },
): Block {
  const declarations: Block["declarations"] = [];
  for (const node of container.nodes ?? []) {
    if (node.type !== "decl" || !node.prop.startsWith("--")) continue;
    declarations.push({
      name: node.prop.slice(2),
      value: node.value.replace(/\/\*[^]*?\*\//g, " ").trim(),
    });
  }
  return { isTheme, selectors, declarations };
}

/**
 * `initial` removes a custom property. In `@theme`, `--color-*: initial`
 * removes the whole namespace and `--*: initial` removes everything.
 */
function applyDeclarations(tokens: Map<string, string>, block: Block): void {
  for (const { name, value } of block.declarations) {
    if (value.toLowerCase() !== "initial") {
      tokens.set(name, value);
    } else if (block.isTheme && name.endsWith("*")) {
      const prefix = name.slice(0, -1);
      for (const key of [...tokens.keys()]) {
        if (key.startsWith(prefix)) tokens.delete(key);
      }
    } else {
      tokens.delete(name);
    }
  }
}

const SCALES: readonly ScaleName[] = [
  "text",
  "spacing",
  "radius",
  "font-weight",
  "breakpoint",
];

/** Tailwind namespaces that start with `--text-` but hold no font sizes. */
const OTHER_TEXT_NAMESPACES =
  /^text-(color|decoration-color|decoration-thickness|indent|shadow|underline-offset)(-|$)/;

function readScales(themeTokens: Map<string, string>): ThemeScaleToken[] {
  const scales = new Map<string, ThemeScaleToken>();
  const companions: { token: string; suffix: string; value: string }[] = [];
  for (const [token, value] of themeTokens) {
    const scale = SCALES.find(
      (name) => token === name || token.startsWith(`${name}-`),
    );
    if (!scale || OTHER_TEXT_NAMESPACES.test(token)) continue;
    const split = token.indexOf("--");
    if (split === -1) {
      const name = token.slice(scale.length + 1);
      scales.set(token, { scale, name, token, value, companions: {} });
    } else {
      companions.push({
        token: token.slice(0, split),
        suffix: token.slice(split + 2),
        value,
      });
    }
  }
  for (const { token, suffix, value } of companions) {
    const owner = scales.get(token);
    if (owner) owner.companions[suffix] = value;
  }
  return [...scales.values()];
}

type Tokens = Record<string, string>;

/** A `var()` reference that has no value. Callers add the token and scope. */
class ReferenceProblem extends Error {}

/** CSS uses the fallback of a `var()` when the property has no valid value. */
class MissingReference extends ReferenceProblem {}

/** Properties participating in a `var()` cycle are guaranteed-invalid; outside consumers may use fallbacks. */
class CycleReference extends ReferenceProblem {
  constructor(
    readonly members: ReadonlySet<string>,
    message: string,
  ) {
    super(message);
  }
}

function tokensOf(theme: ParsedTheme, scope: string): Tokens {
  if (!Object.hasOwn(theme.scopes, scope)) {
    throw new Error(
      `The theme has no scope "${scope}". Its scopes are: ${Object.keys(theme.scopes).join(", ")}.`,
    );
  }
  return theme.scopes[scope]!;
}

/** Returns the custom property name (without `--`) that `text` resolves to in `scope`, or null for raw colors / missing names. */
export function resolvePropertyName(
  theme: ParsedTheme,
  scope: string,
  text: string,
): string | null {
  const tokens = tokensOf(theme, scope);
  const property = findProperty(tokens, text);
  if (!property) return null;
  if (property.startsWith("color-")) {
    const base = property.slice("color-".length);
    const raw = tokens[property]?.trim();
    if (
      Object.hasOwn(tokens, base) &&
      raw !== undefined &&
      new RegExp(`^[vV][aA][rR]\\(\\s*--${escapeRegex(base)}\\s*\\)$`).test(raw)
    ) {
      return base;
    }
  }
  return property;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findProperty(tokens: Tokens, text: string): string | undefined {
  const name = text.trim().replace(/^--/, "");
  return [name, `color-${name}`].find((key) => Object.hasOwn(tokens, key));
}

function isColorText(text: string): boolean {
  return /^\s*#|\(/.test(text) || isNamedColor(text);
}

/** `trail` lists the properties that are being resolved, outermost first. */
function follow(tokens: Tokens, property: string, trail: string[]): string {
  const path = [...trail, property];
  if (trail.includes(property)) {
    const cycle = path.slice(trail.indexOf(property));
    throw new CycleReference(
      new Set(cycle),
      `Its var() references form a cycle: ${cycle.map((name) => `--${name}`).join(", ")}.`,
    );
  }
  if (!Object.hasOwn(tokens, property)) {
    throw new MissingReference(
      trail.length > 0
        ? `--${trail.at(-1)} refers to --${property}, which does not exist.`
        : `It refers to --${property}, which does not exist.`,
    );
  }
  return substitute(tokens, tokens[property]!, path);
}

/** Replaces every `var()` in `value`, including ones inside other functions. */
function substitute(tokens: Tokens, value: string, trail: string[]): string {
  const start = /(?<![\w-])var\(/i.exec(value);
  if (!start) return value;

  const open = start.index + start[0].length;
  let depth = 1;
  let comma = -1;
  let close = open;
  for (; close < value.length; close++) {
    const character = value[close];
    if (character === "(") depth++;
    else if (character === ")" && --depth === 0) break;
    else if (character === "," && depth === 1 && comma === -1) comma = close;
  }
  const name = value.slice(open, comma === -1 ? close : comma).trim();
  if (depth > 0 || !name.startsWith("--")) {
    throw new ReferenceProblem(`"${value}" has an invalid var() reference.`);
  }

  let replacement: string;
  try {
    replacement = follow(tokens, name.slice(2), trail);
  } catch (error) {
    const currentProperty = trail.at(-1);
    const canFallback =
      comma !== -1 &&
      (error instanceof MissingReference ||
        (error instanceof CycleReference &&
          (currentProperty === undefined ||
            !error.members.has(currentProperty))));
    if (!canFallback) throw error;
    const fallback = value.slice(comma + 1, close).trim();
    replacement = substitute(tokens, fallback, trail);
  }
  return (
    value.slice(0, start.index) +
    replacement +
    substitute(tokens, value.slice(close + 1), trail)
  );
}

function normalizeSpace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
