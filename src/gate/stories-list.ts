/**
 * Finds the list of stories that Storybook shows, when the text of its config
 * alone decides that. It follows the config that the file exports. Each form that
 * it does not know can bring another list, so it answers null for that.
 */
import type * as TsMorph from "ts-morph";
import { isTyped, readBindings, withoutTypes } from "../core/bindings";

type Ts = typeof TsMorph.ts;
type Node = TsMorph.ts.Node;

/** The usual list is the one of `createStorybookMain`. */
export type FinalList = TsMorph.ts.ArrayLiteralExpression | "usual";
/** What a value says about `stories`. Only code knows an unknown one. */
type Stories = FinalList | "none" | "unknown";

/** Functions that return the list of their argument, and where they come from. */
const HELPERS = new Map([
  ["createStorybookMain", /^@devdogsuga\/design-kit\/storybook(?:\/base)?$/],
  ["defineMain", /^@storybook\//],
]);

export function findFinalList(
  ts: Ts,
  file: TsMorph.ts.SourceFile,
): FinalList | null {
  const bindings = readBindings(ts, file);
  const open = new Set<Node>();
  /** Copies of a constant, and the ones that are a part of the config. */
  const copies = new Set<Node>();
  const ownCopies = new Set<Node>();

  const plain = (node: Node): Node =>
    isTyped(ts, node) ? plain(node.expression) : node;

  function read(node: Node): Stories {
    const value = plain(node);
    if (ts.isObjectLiteralExpression(value)) return readObject(value);
    if (ts.isIdentifier(value)) return readConstant(value);
    if (!ts.isCallExpression(value)) return "unknown";
    const helper = helperOf(value);
    if (helper === null) return "unknown";
    const [options] = value.arguments;
    const own = options === undefined ? "none" : read(options);
    return own === "none" && helper === "createStorybookMain" ? "usual" : own;
  }

  /** The function that is called, when it is known to change no list. */
  function helperOf(call: TsMorph.ts.CallExpression): string | null {
    const { expression: callee } = call;
    if (!ts.isIdentifier(callee)) return null;
    const from = HELPERS.get(callee.text);
    if (from === undefined) return null;
    const name = bindings.find(callee);
    // Without an import the config cannot run at all.
    if (name === undefined) return callee.text;
    const { parent } = name;
    if (!ts.isImportSpecifier(parent) || parent.propertyName) return null;
    const { moduleSpecifier } = parent.parent.parent.parent;
    return ts.isStringLiteral(moduleSpecifier) &&
      from.test(moduleSpecifier.text)
      ? callee.text
      : null;
  }

  /** A later property replaces an earlier one. */
  function readObject(object: TsMorph.ts.ObjectLiteralExpression): Stories {
    let stories: Stories = "none";
    for (const property of object.properties) {
      if (ts.isSpreadAssignment(property)) {
        ownCopies.add(property);
        const more = read(property.expression);
        if (more !== "none") stories = more;
        continue;
      }
      const { name } = property;
      const key =
        ts.isIdentifier(name) || ts.isStringLiteralLike(name)
          ? name.text
          : ts.isNumericLiteral(name)
            ? ""
            : null;
      // `["stories"]` and `[key]` can name it too.
      if (key === null || key === "__proto__") stories = "unknown";
      if (key !== "stories") continue;
      const list = ts.isPropertyAssignment(property)
        ? plain(property.initializer)
        : property;
      stories = ts.isArrayLiteralExpression(list) ? list : "unknown";
    }
    return stories;
  }

  /** Follows a `const` at the top of the file that no code can change. */
  function readConstant(use: TsMorph.ts.Identifier): Stories {
    const name = bindings.find(use);
    const declaration = name?.parent;
    if (
      declaration === undefined ||
      !ts.isVariableDeclaration(declaration) ||
      declaration.initializer === undefined ||
      (declaration.parent.flags & ts.NodeFlags.BlockScoped) !==
        ts.NodeFlags.Const ||
      !ts.isVariableStatement(declaration.parent.parent) ||
      declaration.parent.parent.parent !== file ||
      open.has(declaration) ||
      !bindings.uses
        .filter((other) => bindings.find(other) === name)
        .every(isRead)
    )
      return "unknown";
    open.add(declaration);
    const stories = read(declaration.initializer);
    open.delete(declaration);
    return stories;
  }

  /** False when this use could give the object to code that changes it. */
  function isRead(use: Node): boolean {
    const node = withoutTypes(ts, use);
    const { parent } = node;
    if (ts.isPropertyAccessExpression(parent)) {
      const call = withoutTypes(ts, parent).parent;
      // `config.addStories()` gets the object as `this`.
      const isMethod =
        (ts.isCallExpression(call) &&
          call.expression === withoutTypes(ts, parent)) ||
        ts.isTaggedTemplateExpression(call);
      return parent.name.text !== "stories" && !isMethod;
    }
    if (ts.isSpreadAssignment(parent)) {
      copies.add(parent);
      return true;
    }
    return (
      ts.isExportAssignment(parent) ||
      ts.isExportSpecifier(parent) ||
      ts.isTypeQueryNode(parent) ||
      (ts.isBinaryExpression(parent) &&
        parent.right === node &&
        isModuleExports(parent.left)) ||
      (ts.isCallExpression(parent) &&
        parent.expression !== node &&
        helperOf(parent) !== null)
    );
  }

  const isModuleExports = (node: Node): boolean =>
    ts.isPropertyAccessExpression(node) &&
    node.name.text === "exports" &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "module";

  /** Every value that the file exports as the config. */
  const exported: (Node | null)[] = [];
  for (const statement of file.statements) {
    if (ts.isExportAssignment(statement)) exported.push(statement.expression);
    else if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const { name, propertyName } of statement.exportClause.elements)
        if (name.text === "default")
          exported.push(
            statement.moduleSpecifier === undefined && propertyName
              ? propertyName
              : null,
          );
    }
  }
  // Any other use of `module` or `exports` can change the config later.
  for (const use of bindings.uses) {
    if (use.text !== "module" && use.text !== "exports") continue;
    const { parent } = use;
    const assignment = parent.parent;
    exported.push(
      isModuleExports(parent) &&
        ts.isBinaryExpression(assignment) &&
        assignment.left === parent &&
        assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isExpressionStatement(assignment.parent) &&
        assignment.parent.parent === file
        ? assignment.right
        : null,
    );
  }
  const [config = null, ...others] = exported;
  if (config === null || others.length > 0) return null;
  const stories = read(config);
  // A copy has the same list, so code can change the list through another copy.
  if ([...copies].some((copy) => !ownCopies.has(copy))) return null;
  return stories === "none" || stories === "unknown" ? null : stories;
}
