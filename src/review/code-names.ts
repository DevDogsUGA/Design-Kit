/** Finds the names that the code of a script can give to an element. */
import type * as TsMorph from "ts-morph";
import { loadTs, parseSource } from "../core/stories";
import { namesIn } from "./theme-names";

type Node = TsMorph.ts.Node;
type Ts = typeof TsMorph.ts;

export interface CodeNames {
  /** Every whole name in the code, also one that only looks for an element. */
  whole: ReadonlySet<string>;
  /**
   * What the code can join to a name, in lower case: `btn-` and `shadow` for
   * `btn-${tone}` with the tone "shadow".
   */
  pieces: ReadonlySet<string>;
}

/**
 * A comment, the text of an element, the path of an import and a constant such
 * as `KIND` name nothing of the theme.
 */
export function codeNames(content: string, fileName: string): CodeNames {
  const ts = loadTs();
  const file = parseSource(ts, content, fileName);
  const whole = new Set<string>();
  const pieces = new Set<string>();
  const visit = (node: Node): void => {
    if (isModulePath(ts, node) || ts.isJsxText(node)) return;
    if (ts.isIdentifier(node)) {
      whole.add(node.text);
      if (!/^[A-Z][A-Z\d_]+$/.test(node.text)) addPieces(node.text, pieces);
    } else if (isText(ts, node)) {
      for (const name of namesIn(node.text)) whole.add(name);
      for (const [name] of node.text.matchAll(PIECE)) addPieces(name, pieces);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { whole, pieces };
}

/** For a file that is no script, such as JSON or MDX. */
export function plainNames(whole: ReadonlySet<string>): CodeNames {
  const pieces = new Set<string>();
  for (const name of whole) addPieces(name, pieces);
  return { whole, pieces };
}

/** Not the name in `.btn`, which looks for an element. */
const PIECE = /(?<![\w\u0080-\uffff.#-])[\w\u0080-\uffff-]+/g;

/** Code can also turn `userKind` into `user-kind`. */
function addPieces(name: string, found: Set<string>): void {
  found.add(name.toLowerCase());
  if (/[a-z\d][A-Z]/.test(name))
    found.add(name.replace(/(?<=[a-z\d])(?=[A-Z])/g, "-").toLowerCase());
  if (!name.includes("_")) return;
  found.add(name.replaceAll("_", "-").toLowerCase());
  // Tailwind writes a space as "_", as in `animate-[wave_1s]`.
  for (const part of name.split("_"))
    if (part !== "") found.add(part.toLowerCase());
}

/**
 * True when the pieces can make up the whole name. A number may come from a
 * loop, so it needs no piece. A piece of one letter has to be a whole word of
 * the name, because code has many names of one letter.
 */
export function canJoin(name: string, pieces: ReadonlySet<string>): boolean {
  const text = name.toLowerCase();
  const isReached = [true];
  for (let start = 0; start < text.length; start += 1) {
    if (!isReached[start]) continue;
    if (/\d/.test(text.charAt(start))) isReached[start + 1] = true;
    for (let end = start + 1; end <= text.length; end += 1) {
      const isLetter = end === start + 1 && /[^-_]/.test(text.charAt(start));
      if (isLetter && !isWholeWord(text, start)) continue;
      if (pieces.has(text.slice(start, end))) isReached[end] = true;
    }
  }
  return isReached[text.length] ?? false;
}

const isWholeWord = (text: string, at: number): boolean =>
  /^[-_]?$/.test(text.charAt(at - 1)) && /^[-_]?$/.test(text.charAt(at + 1));

/** Every piece that `canJoin` can ask about. */
export function listPieces(names: Iterable<string>): ReadonlySet<string> {
  const found = new Set<string>();
  for (const name of names) {
    const text = name.toLowerCase();
    for (let start = 0; start < text.length; start += 1)
      for (let end = start + 1; end <= text.length; end += 1)
        found.add(text.slice(start, end));
  }
  return found;
}

/** Not the name in `.hero` or `[data-kind]`, which only looks for an element. */
const SET_NAME = /(?<![\w\u0080-\uffff.[#-])[\w\u0080-\uffff-]+/g;
const FIRST_NAME = /^[\w\u0080-\uffff-]+/;
const LAST_NAME = /[\w\u0080-\uffff-]+$/;

/**
 * The names in the strings of a script, and its `data-*` attributes. A word in a
 * comment, in the text of a page or in the path of an import sets nothing.
 */
export function settableNames(
  content: string,
  fileName: string,
): ReadonlySet<string> {
  const ts = loadTs();
  const found = new Set<string>();
  /** A piece of a longer name is not the name. */
  const add = (text: string, isJoined = { before: false, after: false }) => {
    let whole = text;
    if (isJoined.before) whole = whole.replace(FIRST_NAME, "");
    if (isJoined.after) whole = whole.replace(LAST_NAME, "");
    for (const [name] of whole.matchAll(SET_NAME)) found.add(name);
  };
  /** `hero` in `clsx({ hero: isWide })`. */
  const addKeys = (node: Node) => {
    if (!ts.isObjectLiteralExpression(node)) return;
    for (const { name } of node.properties)
      if (name && ts.isIdentifier(name)) found.add(name.text);
  };
  const visit = (node: Node): void => {
    if (ts.isTypeNode(node) || isModulePath(ts, node)) return;
    if (ts.isStringLiteralLike(node)) add(node.text, sidesOf(ts, node));
    else if (ts.isTemplateHead(node))
      add(node.text, { before: false, after: true });
    else if (ts.isTemplateMiddle(node))
      add(node.text, { before: true, after: true });
    else if (ts.isTemplateTail(node))
      add(node.text, { before: true, after: false });
    else if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name)) {
      if (node.name.text.startsWith("data-")) found.add(node.name.text);
    } else if (ts.isCallExpression(node) && isClassHelper(ts, node.expression))
      for (const argument of node.arguments) addKeys(argument);
    else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      ts.isPropertyAccessExpression(node.left.expression) &&
      node.left.expression.name.text === "dataset"
    )
      found.add(
        `data-${node.left.name.text.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`,
      );
    ts.forEachChild(node, visit);
  };
  visit(parseSource(ts, content, fileName));
  return found;
}

/** The usual names of `clsx` and the like. Other calls take other objects. */
const isClassHelper = (ts: Ts, node: Node): boolean =>
  ts.isIdentifier(node) && /^(?:clsx|cn|cx|classnames)$/i.test(node.text);

/** A string, or a part of a template. */
const isText = (
  ts: Ts,
  node: Node,
): node is TsMorph.ts.StringLiteralLike | TsMorph.ts.TemplateLiteralLikeNode =>
  ts.isStringLiteralLike(node) ||
  ts.isTemplateHead(node) ||
  ts.isTemplateMiddleOrTemplateTail(node);

/** The path in `import "x"`, `export from "x"`, `import("x")` and `require("x")`. */
function isModulePath(ts: Ts, node: Node): boolean {
  if (!ts.isStringLiteralLike(node)) return false;
  const { parent } = node;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent))
    return true;
  if (!ts.isCallExpression(parent)) return false;
  const { expression } = parent;
  return (
    expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(expression) && expression.text === "require")
  );
}

/** Where `+` joins something to the string. */
function sidesOf(ts: Ts, node: Node): { before: boolean; after: boolean } {
  const sides = { before: false, after: false };
  let child = node;
  for (;;) {
    const parent = child.parent;
    if (ts.isParenthesizedExpression(parent)) {
      child = parent;
      continue;
    }
    if (
      !ts.isBinaryExpression(parent) ||
      parent.operatorToken.kind !== ts.SyntaxKind.PlusToken
    )
      return sides;
    if (parent.left === child) sides.after = true;
    else sides.before = true;
    child = parent;
  }
}
