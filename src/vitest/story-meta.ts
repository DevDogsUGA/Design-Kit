import { createRequire } from "node:module";
import type * as TsMorph from "ts-morph";

type Ts = typeof TsMorph.ts;
type Expression = TsMorph.ts.Expression;
type SourceFile = TsMorph.ts.SourceFile;

/** The file has no meta whose tags can be read without running it. */
export class StoryMetaError extends Error {}

/**
 * Returns the tags of a story file's meta, after `"!tag"` entries are applied.
 * Tags of single stories are not included. The meta is the default export, or
 * the first `<name>.meta({ ... })` call when the file has no default export.
 * Throws `StoryMetaError` when the meta or its tags are not literal.
 */
export function readMetaTags(source: string, fileName: string): Set<string> {
  // Loaded on first use, because vitest.config.ts imports this entry and
  // ts-morph is slow to load.
  const { ts } = createRequire(import.meta.url)("ts-morph") as typeof TsMorph;
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );

  const meta = findMeta(ts, file);
  if (!meta) throw new StoryMetaError("The file has no story meta.");
  const values: Values = { left: MOST_STEPS, named: new Map() };
  for (const { name, initializer } of topLevelVariables(ts, file))
    if (ts.isIdentifier(name) && !values.named.has(name.text))
      values.named.set(name.text, initializer);
  const object = unwrap(ts, values, meta);
  if (!ts.isObjectLiteralExpression(object)) {
    throw new StoryMetaError("The story meta is not an object literal.");
  }

  const tagsExpr = resolveTagsProperty(ts, values, object);
  const tags = new Set<string>();
  if (tagsExpr === undefined) return tags;
  if (tagsExpr === "unreadable") unreadable();
  for (const tag of readStrings(ts, values, tagsExpr)) {
    if (tag.startsWith("!")) tags.delete(tag.slice(1));
    else tags.add(tag);
  }
  return tags;
}

type TagsResolution = Expression | "unreadable" | undefined;

/**
 * Most values that the tags of a story can come from. When each object spreads
 * the one before twice, 30 lines of code have a billion of them.
 */
const MOST_STEPS = 5000;

/** The values that names at the top of the file have, and the steps left. */
interface Values {
  left: number;
  named: Map<string, Expression | undefined>;
}

/** Counts one value of the story. */
function takeStep(values: Values): void {
  values.left -= 1;
  if (values.left < 0)
    throw new StoryMetaError("The meta tags come from too many other values.");
}

/**
 * Walks object properties in source order, resolving literal object spreads and
 * rejecting spreads whose values cannot be determined statically unless a later
 * literal `tags` property overrides them.
 */
function resolveTagsProperty(
  ts: Ts,
  values: Values,
  object: TsMorph.ts.ObjectLiteralExpression,
  seenObjects = new Set<Expression>(),
): TagsResolution {
  if (seenObjects.has(object)) return "unreadable";
  const nextSeen = new Set(seenObjects);
  nextSeen.add(object);

  let resolved: TagsResolution = undefined;
  for (const entry of object.properties) {
    if (ts.isSpreadAssignment(entry)) {
      const target = unwrap(ts, values, entry.expression);
      if (!ts.isObjectLiteralExpression(target)) {
        resolved = "unreadable";
        continue;
      }
      const nested = resolveTagsProperty(ts, values, target, nextSeen);
      if (nested !== undefined) resolved = nested;
      continue;
    }
    if (
      entry.name !== undefined &&
      (ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name)) &&
      entry.name.text === "tags"
    ) {
      resolved = ts.isPropertyAssignment(entry)
        ? entry.initializer
        : ts.isShorthandPropertyAssignment(entry)
          ? entry.name
          : "unreadable";
    }
  }
  return resolved;
}

function findMeta(ts: Ts, file: SourceFile): Expression | undefined {
  for (const statement of file.statements) {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      return statement.expression;
    }
    if (
      ts.isExportDeclaration(statement) &&
      !statement.moduleSpecifier &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      const entry = statement.exportClause.elements.find(
        (element) => element.name.text === "default",
      );
      const name = entry?.propertyName ?? entry?.name;
      if (name && ts.isIdentifier(name)) return name;
    }
  }
  return topLevelVariables(ts, file)
    .map((variable) => variable.initializer)
    .find((value) => value !== undefined && isMetaCall(ts, value));
}

/** Follows type assertions, top-level variables, and `preview.meta()`. */
function unwrap(
  ts: Ts,
  values: Values,
  expression: Expression,
  seen = new Set<Expression>(),
): Expression {
  takeStep(values);
  if (seen.has(expression)) return expression;
  seen.add(expression);
  let inner: Expression | undefined;
  if (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isSatisfiesExpression(expression) ||
    ts.isNonNullExpression(expression)
  ) {
    inner = expression.expression;
  } else if (ts.isIdentifier(expression)) {
    inner = values.named.get(expression.text);
  } else if (isMetaCall(ts, expression)) {
    inner = expression.arguments[0];
  }
  return inner ? unwrap(ts, values, inner, seen) : expression;
}

function readStrings(
  ts: Ts,
  values: Values,
  expression: Expression,
  seen = new Set<Expression>(),
): string[] {
  const value = unwrap(ts, values, expression);
  if (seen.has(value) || !ts.isArrayLiteralExpression(value)) {
    return unreadable();
  }
  const nextSeen = new Set(seen);
  nextSeen.add(value);
  return value.elements.flatMap((element) => {
    if (ts.isSpreadElement(element)) {
      return readStrings(ts, values, element.expression, nextSeen);
    }
    const item = unwrap(ts, values, element);
    return ts.isStringLiteralLike(item) ? [item.text] : unreadable();
  });
}

function isMetaCall(
  ts: Ts,
  expression: Expression,
): expression is TsMorph.ts.CallExpression {
  return (
    ts.isCallExpression(expression) &&
    ts.isPropertyAccessExpression(expression.expression) &&
    expression.expression.name.text === "meta"
  );
}

function topLevelVariables(
  ts: Ts,
  file: SourceFile,
): TsMorph.ts.VariableDeclaration[] {
  return file.statements.flatMap((statement) =>
    ts.isVariableStatement(statement)
      ? [...statement.declarationList.declarations]
      : [],
  );
}

function unreadable(): never {
  throw new StoryMetaError(
    "The meta tags must be an array of string literals, so that Design-Kit can read them.",
  );
}
