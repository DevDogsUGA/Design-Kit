/**
 * Says which declaration a name in a file stands for. Two functions can use one
 * name for different things, so the text of a name is not enough.
 */
import type * as TsMorph from "ts-morph";

type Ts = typeof TsMorph.ts;
type Node = TsMorph.ts.Node;
type Identifier = TsMorph.ts.Identifier;

export interface Bindings {
  /**
   * The name in the declaration. Undefined for a global. A `var` that a file
   * declares twice has one name here.
   */
  find(name: Identifier): Identifier | undefined;
  /** Every use of a value, without declarations and keys of objects. */
  uses: Identifier[];
}

export function readBindings(ts: Ts, file: TsMorph.ts.SourceFile): Bindings {
  const scopes = new Map<Node, Map<string, Identifier>>();
  const uses: Identifier[] = [];

  function add(around: Node, name: TsMorph.ts.BindingName | undefined): void {
    if (name === undefined) return;
    if (!ts.isIdentifier(name)) {
      for (const part of name.elements)
        if (ts.isBindingElement(part)) add(around, part.name);
      return;
    }
    const scope = isInBody(around, name) ? around.body : around;
    const names = scopes.get(scope) ?? new Map<string, Identifier>();
    scopes.set(scope, names);
    if (!names.has(name.text)) names.set(name.text, name);
  }

  /**
   * True for a `var` in the body of a function. The defaults of the parameters
   * cannot see it. One with the name of a parameter starts with its value, so
   * both are one name here.
   */
  function isInBody(
    scope: Node,
    name: Identifier,
  ): scope is TsMorph.ts.FunctionLikeDeclaration & { body: Node } {
    if (!ts.isFunctionLike(scope) || !("body" in scope) || !scope.body)
      return false;
    return (
      name.getStart(file) >= scope.body.getStart(file) &&
      !scopes.get(scope)?.has(name.text)
    );
  }

  const isFunctionScope = (node: Node) =>
    ts.isFunctionLike(node) ||
    ts.isSourceFile(node) ||
    ts.isModuleBlock(node) ||
    ts.isClassStaticBlockDeclaration(node);
  const isBlockScope = (node: Node) =>
    isFunctionScope(node) ||
    ts.isBlock(node) ||
    ts.isCaseBlock(node) ||
    ts.isCatchClause(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node);
  const around = (node: Node, isScope: (node: Node) => boolean): Node => {
    let scope = node.parent;
    while (!isScope(scope)) scope = scope.parent;
    return scope;
  };

  function visit(node: Node): void {
    if (ts.isVariableDeclaration(node)) {
      const isVar =
        ts.isVariableDeclarationList(node.parent) &&
        (node.parent.flags & ts.NodeFlags.BlockScoped) === 0;
      add(around(node, isVar ? isFunctionScope : isBlockScope), node.name);
    } else if (ts.isParameter(node)) add(node.parent, node.name);
    else if (
      ts.isFunctionDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isEnumDeclaration(node) ||
      ts.isImportEqualsDeclaration(node)
    )
      add(around(node, isBlockScope), node.name);
    else if (ts.isFunctionExpression(node) || ts.isClassExpression(node))
      add(node, node.name);
    else if (
      ts.isImportClause(node) ||
      ts.isNamespaceImport(node) ||
      ts.isImportSpecifier(node)
    )
      add(file, node.name);
    else if (ts.isIdentifier(node) && isUse(ts, node)) uses.push(node);
    ts.forEachChild(node, visit);
  }
  visit(file);

  return {
    uses,
    find(name) {
      for (let node: Node | undefined = name; node; node = node.parent) {
        const found = scopes.get(node)?.get(name.text);
        if (found) return found;
      }
      return undefined;
    },
  };
}

/** False for a declaration, and for a key such as in `{ name: 1 }` or `a.name`. */
function isUse(ts: Ts, node: Identifier): boolean {
  const { parent } = node;
  if (ts.isShorthandPropertyAssignment(parent)) return true;
  if (ts.isExportSpecifier(parent))
    return (
      parent.parent.parent.moduleSpecifier === undefined &&
      (parent.propertyName ?? parent.name) === node
    );
  const { name, propertyName } = parent as {
    name?: Node;
    propertyName?: Node;
  };
  return name !== node && propertyName !== node;
}

/**
 * The node and everything in it, in no useful order. A loop and not a recursion,
 * because code can be deeper than the stack.
 */
export function* nodesIn(ts: Ts, start: Node): Generator<Node> {
  const queue: Node[] = [start];
  for (let node = queue.pop(); node; node = queue.pop()) {
    yield node;
    ts.forEachChild(node, (child) => {
      queue.push(child);
    });
  }
}

/** The outermost expression that only adds a type or parentheses to this one. */
export function withoutTypes(ts: Ts, node: Node): Node {
  let outer = node;
  while (isTyped(ts, outer.parent)) outer = outer.parent;
  return outer;
}

/** True for `(x)`, `x as T`, `<T>x`, `x satisfies T` and `x!`. */
export function isTyped(
  ts: Ts,
  node: Node,
): node is
  | TsMorph.ts.ParenthesizedExpression
  | TsMorph.ts.AsExpression
  | TsMorph.ts.TypeAssertion
  | TsMorph.ts.SatisfiesExpression
  | TsMorph.ts.NonNullExpression {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  );
}
