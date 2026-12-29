/**
 * Finds what a story or a config of Storybook can give the context of Storybook
 * to. The context has the tags of the story, so such code can show them. Each
 * import counts, except in the few places that cannot get the context. So an
 * unknown form asks for a review too much, and never for one too few.
 */
import type * as TsMorph from "ts-morph";
import { nodesIn, withoutTypes } from "../core/bindings";
import { loadTs, parseSource } from "../core/stories";

type Ts = typeof TsMorph.ts;
type Node = TsMorph.ts.Node;
type FunctionNode = TsMorph.ts.FunctionLikeDeclaration;

/** A longer file always counts, because the time grows faster than its length. */
const LONGEST_FILE = 100_000;

/** Settings that Storybook reads as values, or hands to the component. */
const WITHOUT_CONTEXT = new Set([
  ...["component", "subcomponents", "title", "args", "argTypes", "parameters"],
  ...["globals", "globalTypes", "initialGlobals", "globalArgs"],
]);
/** The settings of `.storybook/main` that name code with decorators. */
const ADDONS = new Set(["addons", "previewAnnotations"]);
/** Here the context is the first parameter, and the result can be shown. */
const CONTEXT_FIRST = new Set([
  ...["loaders", "argsEnhancers", "argTypesEnhancers"],
]);
/** `list.map((item, index) => ...)` gets no context. */
const LIST_METHODS =
  /^(map|flatMap|filter|forEach|reduce|some|every|find|findIndex|sort|from|replace|replaceAll)$/;
const MAIN_FILE = /(^|[\\/])main\.[cm]?[jt]sx?$/;

/** What is known about the place of a node. */
interface Place {
  /** Nothing here gets the context as a value of its own. */
  isSafe: boolean;
  /** The setting around it, when nothing else is between them than lists. */
  setting: string | null;
}

/**
 * The imports that can get the context, such as the one of `withTheme` in
 * `decorators: [withTheme]`. Null when the file itself uses the whole context or
 * the whole meta, as in `render: (args, context) => JSON.stringify(context)`.
 */
export function findTagReceivers(
  text: string,
  fileName: string,
  isStory: boolean,
): string[] | null {
  if (text.length > LONGEST_FILE) return null;
  const ts = loadTs();
  const file = parseSource(ts, text, fileName);
  const isMain = !isStory && MAIN_FILE.test(fileName);
  const imports = readImports(ts, file);
  const metas = isStory ? readMetaNames(ts, file) : new Set<string>();
  const found = new Set<string>();
  const queue: [Node, Place][] = [[file, { isSafe: isMain, setting: null }]];
  for (let next = queue.pop(); next; next = queue.pop()) {
    const [node, place] = next;
    if (
      ts.isImportDeclaration(node) ||
      ts.isTypeNode(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node)
    )
      continue;
    if (ts.isIdentifier(node)) {
      if (isOnlyName(ts, node)) continue;
      if (metas.has(node.text) && usesWholeMeta(ts, node, metas)) return null;
      const specifier = imports.get(node.text);
      if (specifier !== undefined && !place.isSafe) found.add(specifier);
      continue;
    }
    if (ts.isStringLiteralLike(node)) {
      if (isMain && place.setting === "addons") found.add(node.text);
      continue;
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      if (!node.isTypeOnly && ts.isStringLiteralLike(node.moduleSpecifier))
        found.add(node.moduleSpecifier.text);
      continue;
    }
    if (ts.isCallExpression(node) && loadsModule(ts, node)) {
      const [path] = node.arguments;
      if (!isMain && path && ts.isStringLiteralLike(path)) found.add(path.text);
    }
    if (isFunction(ts, node) && !isMain && !place.isSafe) {
      const setting = settingOf(ts, node) ?? place.setting;
      const isFirst = setting !== null && CONTEXT_FIRST.has(setting);
      if (usesWholeContext(ts, node, isFirst ? 0 : 1)) return null;
    }
    const inside = placeIn(ts, node, place, isMain);
    ts.forEachChild(node, (child) => {
      queue.push([child, inside]);
    });
  }
  return [...found].sort();
}

/** The place of what is directly in the node. */
function placeIn(ts: Ts, node: Node, place: Place, isMain: boolean): Place {
  const name = settingOf(ts, node);
  if (isMain) {
    return name !== null && ADDONS.has(name)
      ? { isSafe: false, setting: "addons" }
      : place;
  }
  if (name !== null)
    return { isSafe: place.isSafe || WITHOUT_CONTEXT.has(name), setting: name };
  // Code gives the context to an element only by its name, which counts above.
  if (
    ts.isJsxElement(node) ||
    ts.isJsxSelfClosingElement(node) ||
    ts.isJsxFragment(node) ||
    (ts.isCallExpression(node) && calledName(ts, node) === "createElement")
  )
    return { isSafe: true, setting: null };
  return ts.isArrayLiteralExpression(node) || isTypedValue(ts, node)
    ? place
    : { ...place, setting: null };
}

/** The name in `args: ...`, `Default.args = ...` and `const args = ...`. */
function settingOf(ts: Ts, node: Node): string | null {
  if (
    ts.isPropertyAssignment(node) ||
    ts.isShorthandPropertyAssignment(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isVariableDeclaration(node) ||
    ts.isFunctionDeclaration(node)
  )
    return nameOf(ts, node.name);
  return ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isPropertyAccessExpression(node.left)
    ? node.left.name.text
    : null;
}

const isTypedValue = (ts: Ts, node: Node): boolean =>
  ts.isParenthesizedExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isSatisfiesExpression(node);

const isFunction = (ts: Ts, node: Node): node is FunctionNode =>
  ts.isArrowFunction(node) ||
  ts.isFunctionExpression(node) ||
  ts.isFunctionDeclaration(node) ||
  ts.isMethodDeclaration(node);

function calledName(
  ts: Ts,
  { expression }: TsMorph.ts.CallExpression,
): string | null {
  return ts.isPropertyAccessExpression(expression)
    ? expression.name.text
    : nameOf(ts, expression);
}

const loadsModule = (ts: Ts, node: TsMorph.ts.CallExpression): boolean =>
  node.expression.kind === ts.SyntaxKind.ImportKeyword ||
  nameOf(ts, node.expression) === "require";

/** True for a name that is no value, such as the one of a property. */
function isOnlyName(ts: Ts, node: TsMorph.ts.Identifier): boolean {
  const { parent } = node;
  if (ts.isShorthandPropertyAssignment(parent)) return false;
  // `export { a as b }`
  if (ts.isExportSpecifier(parent))
    return parent.propertyName !== undefined && parent.name === node;
  const named = parent as Partial<TsMorph.ts.NamedDeclaration> & {
    propertyName?: Node;
  };
  return named.name === node || named.propertyName === node;
}

/** The specifier of each name that the file imports as a value. */
function readImports(ts: Ts, file: TsMorph.ts.SourceFile): Map<string, string> {
  const imports = new Map<string, string>();
  for (const statement of file.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !statement.importClause ||
      statement.importClause.isTypeOnly ||
      !ts.isStringLiteralLike(statement.moduleSpecifier)
    )
      continue;
    for (const part of nodesIn(ts, statement.importClause))
      if (ts.isIdentifier(part))
        imports.set(part.text, statement.moduleSpecifier.text);
  }
  return imports;
}

/** The names of the meta in its own file. */
function readMetaNames(ts: Ts, file: TsMorph.ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const values = new Map<string, Node>();
  let last: Node | undefined;
  for (const statement of file.statements) {
    if (ts.isExportAssignment(statement)) last = statement.expression;
    if (ts.isExportDeclaration(statement) && statement.exportClause)
      ts.forEachChild(statement.exportClause, (part) => {
        if (ts.isExportSpecifier(part) && part.name.text === "default")
          last = part.propertyName ?? part.name;
      });
    if (!ts.isVariableStatement(statement)) continue;
    for (const { name, initializer } of statement.declarationList
      .declarations) {
      if (!initializer || !ts.isIdentifier(name)) continue;
      const value = withoutTypesInside(ts, initializer);
      values.set(name.text, value);
      if (ts.isCallExpression(value) && calledName(ts, value) === "meta")
        names.add(name.text);
    }
  }
  // `const a = { ... }; const meta = a; export default meta;`
  let value = last && withoutTypesInside(ts, last);
  while (value && ts.isIdentifier(value) && !names.has(value.text)) {
    names.add(value.text);
    value = values.get(value.text);
  }
  return names;
}

function withoutTypesInside(ts: Ts, node: Node): Node {
  let inner = node;
  while (
    ts.isParenthesizedExpression(inner) ||
    ts.isAsExpression(inner) ||
    ts.isSatisfiesExpression(inner)
  )
    inner = inner.expression;
  return inner;
}

/** True for `show(meta)`, and false for `meta.args` and `export default meta`. */
function usesWholeMeta(
  ts: Ts,
  node: Node,
  metas: ReadonlySet<string>,
): boolean {
  const { parent } = withoutTypes(ts, node);
  return !(
    ts.isPropertyAccessExpression(parent) ||
    ts.isExportAssignment(parent) ||
    ts.isExportSpecifier(parent) ||
    (ts.isVariableDeclaration(parent) &&
      metas.has(nameOf(ts, parent.name) ?? ""))
  );
}

/** True when a function uses its context for more than single parts of it. */
function usesWholeContext(ts: Ts, node: FunctionNode, place: number): boolean {
  const { parameters, body, parent } = node;
  if (
    ts.isCallExpression(parent) &&
    ts.isPropertyAccessExpression(parent.expression) &&
    LIST_METHODS.test(parent.expression.name.text)
  )
    return false;
  if (parameters.some(({ dotDotDotToken }) => dotDotDotToken)) return true;
  const context = parameters[place]?.name;
  if (!context || !body) return false;
  // `readsTags` finds `{ tags }`.
  if (!ts.isIdentifier(context)) return hasRest(ts, context);
  const story = nameOf(ts, parameters[0]?.name);
  for (const use of nodesIn(ts, body)) {
    if (
      !ts.isIdentifier(use) ||
      use.text !== context.text ||
      isOnlyName(ts, use)
    )
      continue;
    let { parent } = withoutTypes(ts, use);
    if (ts.isPropertyAccessExpression(parent)) continue;
    // `const { globals } = context`
    if (
      ts.isVariableDeclaration(parent) &&
      !ts.isIdentifier(parent.name) &&
      !hasRest(ts, parent.name)
    )
      continue;
    // `Story(context)` and `Story({ ...context, args })` show only the story.
    if (ts.isSpreadAssignment(parent)) parent = parent.parent.parent;
    const isStoryCall =
      place === 1 &&
      story !== null &&
      ts.isCallExpression(parent) &&
      nameOf(ts, parent.expression) === story;
    if (!isStoryCall) return true;
  }
  return false;
}

const hasRest = (ts: Ts, pattern: TsMorph.ts.BindingPattern): boolean =>
  pattern.elements.some(
    (part) => ts.isBindingElement(part) && part.dotDotDotToken,
  );

const nameOf = (ts: Ts, name: Node | undefined): string | null =>
  name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name))
    ? name.text
    : null;
