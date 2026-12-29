/**
 * Gives a story of a commit a text that is the same with every status tag, so
 * that the gate needs no review for another tag. It reads code that nobody
 * trusts. A file gets no such text when anything about it is unclear.
 */
import type * as TsMorph from "ts-morph";
import { nodesIn } from "../core/bindings";
import { MDX_FILE, SCRIPT_FILE } from "../core/imports";
import {
  findMetaObject,
  loadTs,
  parseSource,
  resolveValue,
  setStoryStatus,
} from "../core/stories";

type Ts = typeof TsMorph.ts;
type Node = TsMorph.ts.Node;

/** The time for a longer story can grow with the square of its length. */
const LONGEST_STORY = 100_000;
/** Settings of a story whose functions get the tags from Storybook. */
const CALLBACKS = new Set([
  ...["decorators", "render", "play", "mount", "loaders"],
  ...["beforeEach", "afterEach", "experimental_afterEach"],
]);

/**
 * The story with one fixed status tag in its meta. Every other edit still changes
 * the text. Null when the tag is not plain text in the file, or when the story
 * may read it.
 */
export function withSameStatus(content: Buffer, file: string): Buffer | null {
  const text = content.toString("utf8");
  if (text.length > LONGEST_STORY) return null;
  // Different bytes that are no text would otherwise become the same text.
  if (!Buffer.from(text).equals(content)) return null;
  try {
    return hasPlainTags(text, file) && !readsTags(text, file)
      ? Buffer.from(setStoryStatus(text, "proposed", file))
      : null;
  } catch {
    // A story can be deeper than the stack. Its own content is always right.
    return null;
  }
}

/** True when one array of the meta holds all its tags as text. */
function hasPlainTags(text: string, fileName: string): boolean {
  const ts = loadTs();
  const file = parseSource(ts, text, fileName);
  const meta = findMetaObject(ts, file);
  // The time to follow objects and arrays in one another has no limit.
  if (!meta || meta.properties.some(ts.isSpreadAssignment)) return false;
  // Other packages have a method `meta` too, such as Zod.
  if (!hasDefaultExport(ts, file) && countMetaCalls(ts, file) !== 1)
    return false;
  return meta.properties.filter(isNamed(ts, "tags")).every((property) => {
    const value = ts.isPropertyAssignment(property)
      ? property.initializer
      : ts.isShorthandPropertyAssignment(property)
        ? property.name
        : null;
    const array = value && resolveValue(ts, file, value);
    return (
      array !== null &&
      ts.isArrayLiteralExpression(array) &&
      array.elements.every(ts.isStringLiteralLike)
    );
  });
}

const isNamed = (ts: Ts, name: string) => (node: Node) =>
  nameOf(ts, (node as Partial<TsMorph.ts.NamedDeclaration>).name) === name;

const nameOf = (ts: Ts, name: Node | undefined): string | null =>
  name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name))
    ? name.text
    : null;

const hasDefaultExport = (ts: Ts, file: TsMorph.ts.SourceFile): boolean =>
  file.statements.some(
    (statement) =>
      ts.isExportAssignment(statement) ||
      (ts.isExportDeclaration(statement) &&
        statement.exportClause !== undefined &&
        ts.isNamedExports(statement.exportClause) &&
        statement.exportClause.elements.some(
          ({ name }) => name.text === "default",
        )),
  );

function countMetaCalls(ts: Ts, file: TsMorph.ts.SourceFile): number {
  let count = 0;
  for (const node of nodesIn(ts, file))
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "meta"
    )
      count += 1;
  return count;
}

/**
 * True when code in the file takes `tags` from an object, as in `context.tags`,
 * `(Story, { tags }) => ...` or `pick(meta, "tags")`. A property that code gives
 * to an object or to a component does not count.
 */
export function readsTags(text: string, fileName: string): boolean {
  if (!text.includes("tags") && !text.includes("composed")) return false;
  if (MDX_FILE.test(fileName))
    return /[.["'`]tags\b|\{[^}]*\btags\b[^}]*\}\s*=/.test(text);
  if (!SCRIPT_FILE.test(fileName)) return false;
  const ts = loadTs();
  for (const node of nodesIn(ts, parseSource(ts, text, fileName))) {
    // `meta.composed` has the tags too.
    if (ts.isPropertyAccessExpression(node) && isTags(node.name.text))
      return true;
    if (ts.isBindingElement(node)) {
      const isInObject = ts.isObjectBindingPattern(node.parent);
      const name = nameOf(ts, node.propertyName ?? node.name);
      if (isInObject && name !== null && isTags(name)) return true;
    }
    if (ts.isStringLiteralLike(node) && isTags(node.text)) {
      const { name } = node.parent as Partial<TsMorph.ts.NamedDeclaration>;
      if (name !== node) return true;
    }
  }
  return false;
}

const isTags = (name: string): boolean =>
  name === "tags" || name === "composed";

/**
 * True when Storybook can give the tags to a function that the story imports, as
 * in `decorators: [withStatus]`.
 */
export function hasCallbacks(text: string, fileName: string): boolean {
  const ts = loadTs();
  for (const node of nodesIn(ts, parseSource(ts, text, fileName))) {
    if (
      !ts.isPropertyAssignment(node) &&
      !ts.isShorthandPropertyAssignment(node) &&
      !ts.isMethodDeclaration(node)
    )
      continue;
    const name = nameOf(ts, node.name);
    if (name !== null && CALLBACKS.has(name)) return true;
  }
  return false;
}
