/**
 * Finds what gets the context of Storybook from a story or from a config. The
 * context has the tags of the story, so such code can show them.
 */
import type * as TsMorph from "ts-morph";
import { nodesIn } from "../core/bindings";
import {
  exportedNames,
  loadTs,
  parseSource,
  resolveValue,
} from "../core/stories";

type Ts = typeof TsMorph.ts;
type Node = TsMorph.ts.Node;
type Expression = TsMorph.ts.Expression;

/** Settings with code that Storybook calls with the context. */
const CALLBACKS = new Set([
  ...["decorators", "render", "play", "mount", "loaders"],
  ...["beforeEach", "afterEach", "experimental_afterEach"],
  // These two name files that can have such code.
  ...["addons", "previewAnnotations"],
]);

/**
 * The imports of a story or of a file in `.storybook` that can get the context,
 * such as the one of `withTheme` in `decorators: [withTheme]`. Null when a
 * function in the file shows something with its whole context, as in
 * `render: (args, context) => JSON.stringify(context)`.
 */
export function findTagReceivers(
  text: string,
  fileName: string,
  isStory: boolean,
): string[] | null {
  const ts = loadTs();
  const file = parseSource(ts, text, fileName);
  const { imports, declarations } = readNames(ts, file);
  const found = new Set<string>();
  /** Values can hold one another in more ways than a loop could end. */
  const seen = new Set<Node>();
  const followed = new Set<Node>();
  let isUnclear = false;

  /** Every import that the code uses, also through other names of the file. */
  function addImports(start: Node): void {
    const starts = [start];
    for (let node = starts.pop(); node; node = starts.pop()) {
      if (followed.has(node)) continue;
      followed.add(node);
      for (const part of nodesIn(ts, node)) {
        if (ts.isCallExpression(part)) {
          const [path] = part.arguments;
          const isImport = part.expression.kind === ts.SyntaxKind.ImportKeyword;
          if (isImport && path && ts.isStringLiteralLike(path))
            found.add(path.text);
        }
        // `addons: ["./local-addon"]` in a config.
        if (
          !isStory &&
          ts.isStringLiteralLike(part) &&
          /^\.\.?\//.test(part.text)
        )
          found.add(part.text);
        if (!ts.isIdentifier(part)) continue;
        const specifier = imports.get(part.text);
        if (specifier !== undefined) found.add(specifier);
        starts.push(...(declarations.get(part.text) ?? []));
      }
    }
  }

  function readFunction(
    node: TsMorph.ts.FunctionLikeDeclaration,
    name: string,
  ): void {
    // The functions after these two only prepare and test, and show nothing.
    const isShown = name === "decorators" || name === "render";
    if (!usesWhole(ts, node, isShown ? 1 : 0)) return;
    if (isShown) isUnclear = true;
    else addImports(node);
  }

  /** A function, or a list of them, that Storybook calls. */
  function readCallback(node: Expression, name: string): void {
    const value = resolveValue(ts, file, node);
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value))
      readFunction(value, name);
    else if (!ts.isArrayLiteralExpression(value)) addImports(value);
    else if (!seen.has(value)) {
      seen.add(value);
      for (const entry of value.elements)
        readCallback(
          ts.isSpreadElement(entry) ? entry.expression : entry,
          name,
        );
    }
  }

  /** A story, or the settings for all of them. */
  function readSettings(node: Expression): void {
    const value = resolveValue(ts, file, node);
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
      readFunction(value, "render");
      return;
    }
    if (ts.isObjectLiteralExpression(value)) {
      if (seen.has(value)) return;
      seen.add(value);
      // The loop over the whole file finds the callbacks.
      for (const entry of value.properties)
        if (ts.isSpreadAssignment(entry)) readSettings(entry.expression);
        else if (entry.name && ts.isComputedPropertyName(entry.name))
          addImports(entry);
      return;
    }
    if (!ts.isCallExpression(value)) {
      addImports(value);
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    const callee = value.expression;
    const method = ts.isPropertyAccessExpression(callee)
      ? callee.name.text
      : null;
    // `Template.bind({})` is a story of an older Storybook.
    if (method === "bind" && ts.isPropertyAccessExpression(callee))
      readCallback(callee.expression, "render");
    else if (method !== "story") addImports(callee);
    value.arguments.forEach(readSettings);
  }

  for (const node of nodesIn(ts, file)) {
    if (
      ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node)
    ) {
      const name = nameOf(ts, node.name);
      if (name !== null && CALLBACKS.has(name))
        readCallback(
          ts.isPropertyAssignment(node) ? node.initializer : node.name,
          name,
        );
    } else if (ts.isMethodDeclaration(node)) {
      const name = nameOf(ts, node.name);
      if (name !== null && CALLBACKS.has(name)) readFunction(node, name);
    } else if (
      // `Default.decorators = [...]`
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      CALLBACKS.has(node.left.name.text)
    )
      readCallback(node.right, node.left.name.text);
  }

  for (const statement of file.statements) {
    if (ts.isExportAssignment(statement) && !isStory)
      readSettings(statement.expression);
    if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.moduleSpecifier &&
      ts.isStringLiteralLike(statement.moduleSpecifier)
    )
      found.add(statement.moduleSpecifier.text);
  }
  for (const { name, local } of exportedNames(ts, file)) {
    // The meta has no other object in it, and its callbacks are found above.
    if (isStory && name === "default") continue;
    for (const node of declarations.get(local) ?? []) {
      if (ts.isFunctionDeclaration(node)) readFunction(node, "render");
      else if (!ts.isVariableDeclaration(node)) addImports(node);
      else if (node.initializer) {
        // `export const decorators = [...]` in a config.
        if (CALLBACKS.has(name)) readCallback(node.initializer, name);
        else readSettings(node.initializer);
      }
    }
    const specifier = imports.get(local);
    if (specifier !== undefined) found.add(specifier);
  }
  return isUnclear ? null : [...found].sort();
}

/** The imports of a file, and what declares each other name at its top. */
function readNames(ts: Ts, file: TsMorph.ts.SourceFile) {
  const imports = new Map<string, string>();
  const declarations = new Map<string, Node[]>();
  const declare = (name: Node | undefined, node: Node) => {
    if (!name) return;
    for (const part of nodesIn(ts, name))
      if (ts.isIdentifier(part))
        declarations.set(part.text, [
          ...(declarations.get(part.text) ?? []),
          node,
        ]);
  };
  for (const statement of file.statements) {
    if (ts.isVariableStatement(statement))
      for (const node of statement.declarationList.declarations)
        declare(node.name, node);
    else if (
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement)
    )
      declare(statement.name, statement);
    else if (
      ts.isImportDeclaration(statement) &&
      statement.importClause &&
      ts.isStringLiteralLike(statement.moduleSpecifier)
    )
      for (const part of nodesIn(ts, statement.importClause))
        if (ts.isIdentifier(part))
          imports.set(part.text, statement.moduleSpecifier.text);
  }
  return { imports, declarations };
}

/** True when a function uses its context for more than single parts of it. */
function usesWhole(
  ts: Ts,
  { parameters, body }: TsMorph.ts.FunctionLikeDeclaration,
  place: number,
): boolean {
  if (parameters.some(({ dotDotDotToken }) => dotDotDotToken)) return true;
  const context = parameters[place]?.name;
  if (!context || !body) return false;
  // `readsTags` finds `{ tags }`.
  if (!ts.isIdentifier(context))
    return context.elements.some(
      (part) => ts.isBindingElement(part) && part.dotDotDotToken,
    );
  const story = nameOf(ts, parameters[0]?.name);
  for (const use of nodesIn(ts, body)) {
    if (!ts.isIdentifier(use) || use.text !== context.text) continue;
    let { parent } = use;
    if (ts.isPropertyAccessExpression(parent)) continue;
    // `const { globals } = context`
    if (
      ts.isVariableDeclaration(parent) &&
      ts.isObjectBindingPattern(parent.name) &&
      !parent.name.elements.some(({ dotDotDotToken }) => dotDotDotToken)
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

const nameOf = (ts: Ts, name: Node | undefined): string | null =>
  name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name))
    ? name.text
    : null;
