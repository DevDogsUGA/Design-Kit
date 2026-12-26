/** How the app's Storybook config sets a theme. The pages get the same. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type * as TsMorph from "ts-morph";
import { loadTs, parseSource } from "../core/stories";
import type { ThemeSwitch } from "./site";

type Ts = typeof TsMorph.ts;
type Node = TsMorph.ts.Node;

/** The decorators of @storybook/addon-themes, with the attribute they set. */
const DECORATORS = new Map([
  ["withThemeByClassName", "class"],
  ["withThemeByDataAttribute", "data-theme"],
]);
const TYPES = ["ts", "tsx", "js", "jsx", "mts", "mjs"];

/** Null when the config has no such decorator, or takes its values elsewhere. */
export function readThemeSwitch(appDir: string): ThemeSwitch | null {
  const ts = loadTs();
  for (const type of TYPES) {
    const file = join(appDir, ".storybook", `preview.${type}`);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    return findSwitch(ts, parseSource(ts, text, file));
  }
  return null;
}

function findSwitch(ts: Ts, node: Node): ThemeSwitch | null {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    const attribute = DECORATORS.get(node.expression.text);
    const [options] = node.arguments;
    if (attribute && options) return readOptions(ts, options, attribute);
  }
  let found: ThemeSwitch | null = null;
  ts.forEachChild(node, (child) => {
    found ??= findSwitch(ts, child);
  });
  return found;
}

function readOptions(
  ts: Ts,
  options: Node,
  attribute: string,
): ThemeSwitch | null {
  const given = propertiesOf(ts, options);
  const themes = given.get("themes");
  if (!themes) return null;
  const values: ThemeSwitch["values"] = {};
  for (const [name, value] of propertiesOf(ts, themes)) {
    const scheme = name.toLowerCase();
    if (scheme !== "light" && scheme !== "dark") continue;
    if (ts.isStringLiteralLike(value)) values[scheme] = value.text;
  }
  if (Object.keys(values).length === 0) return null;
  const text = (name: string, usual: string) => {
    const value = given.get(name);
    return value && ts.isStringLiteralLike(value) ? value.text : usual;
  };
  return {
    parent: text("parentSelector", "html"),
    attribute:
      attribute === "class" ? "class" : text("attributeName", attribute),
    values,
  };
}

function propertiesOf(ts: Ts, node: Node): Map<string, Node> {
  const found = new Map<string, Node>();
  if (!ts.isObjectLiteralExpression(node)) return found;
  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    const { name, initializer } = property;
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name))
      found.set(name.text, initializer);
  }
  return found;
}
