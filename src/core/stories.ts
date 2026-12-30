import { existsSync, readFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { fileURLToPath } from "node:url";
import type * as TsMorph from "ts-morph";
import { readMetaTags, StoryMetaError } from "../vitest/story-meta";
import { readBindings, withoutTypes } from "./bindings";
import {
  type ComponentsConfig,
  type ResolvedProjectPaths,
  chooseAliasTarget,
  createAliasFinder,
  type FileHost,
  findImportedFile,
  SCRIPT_EXTENSION,
  withoutScriptExtension,
} from "./paths";
import { STATUS_TAGS, type StatusTag } from "./status-tags";
import {
  LUCIDE_REACT_VERSION,
  STORY_REGISTRY,
  storyRegistryUrl,
} from "./upstream";

type Ts = typeof TsMorph.ts;
type Node = TsMorph.ts.Node;
type Expression = TsMorph.ts.Expression;
type SourceFile = TsMorph.ts.SourceFile;
type TypeNode = TsMorph.ts.TypeNode;

export { STATUS_TAGS, type StatusTag };

const PREVIEW_IMPORT = "#.storybook/preview";
const DOWNLOAD_TIMEOUT_MS = 15_000;

/** Loads on first use, because ts-morph is slow to load. */
export function loadTs(): Ts {
  return (createRequire(import.meta.url)("ts-morph") as typeof TsMorph).ts;
}

// Registry download

export interface RegistryStory {
  content: string;
  dependencies: string[];
  devDependencies: string[];
  registryDependencies: string[];
  sourceUrl: string;
}

export type RegistryStoryResult =
  | { status: "found"; story: RegistryStory }
  /** The registry has no story for this component. */
  | { status: "missing" }
  | { status: "failed"; reason: string };

/**
 * Downloads the story of a shadcn component from the pinned registry commit,
 * and reports why there is none. It never throws.
 */
export async function loadRegistryStory(
  component: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RegistryStoryResult> {
  const sourceUrl = storyRegistryUrl(component);
  let item: unknown;
  try {
    const response = await fetchImpl(sourceUrl, {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (response.status === 404) return { status: "missing" };
    if (!response.ok) {
      return {
        status: "failed",
        reason: `${sourceUrl} returned HTTP ${response.status}.`,
      };
    }
    item = await response.json();
  } catch (error) {
    return {
      status: "failed",
      reason: `${sourceUrl} did not load. ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const data = (item ?? {}) as Record<string, unknown>;
  const files = Array.isArray(data.files)
    ? (data.files as ({ target?: unknown; content?: unknown } | null)[])
    : [];
  const file = files.find(
    (entry) =>
      entry?.target === `@ui/${component}.stories.tsx` ||
      entry?.target === `${component}.stories.tsx`,
  );
  if (typeof file?.content !== "string") {
    return {
      status: "failed",
      reason: `${sourceUrl} has no file with the target @ui/${component}.stories.tsx.`,
    };
  }
  return {
    status: "found",
    story: {
      content: file.content,
      dependencies: strings(data.dependencies),
      devDependencies: strings(data.devDependencies),
      registryDependencies: strings(data.registryDependencies),
      sourceUrl,
    },
  };
}

/** Like `loadRegistryStory`, but returns null when there is no story to use. */
export async function fetchRegistryStory(
  component: string,
  fetchImpl?: typeof fetch,
): Promise<RegistryStory | null> {
  const result = await loadRegistryStory(component, fetchImpl);
  return result.status === "found" ? result.story : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

// Story dependencies

/** Names of the base components that a registry story imports, sorted. */
export function storyComponentImports(content: string): string[] {
  const names = moduleSpecifiers(content, "story.tsx").flatMap(
    ({ text }) => registryComponentName(text) ?? [],
  );
  return [...new Set(names)].sort();
}

/** Components that the story imports and that `available` lacks. */
export function missingStoryDeps(
  content: string,
  available: Iterable<string>,
): string[] {
  const present = new Set(available);
  return storyComponentImports(content).filter((name) => !present.has(name));
}

/** Matches `@/components/ui/<x>`, `~/components/ui/<x>`, and `./<x>`. */
function registryComponentName(specifier: string): string | null {
  return (
    /^(?:[@~]\/components\/ui\/|\.\/)([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(
      specifier,
    )?.[1] ?? null
  );
}

/** `init` installs these, so a story never adds them. */
const KIT_PACKAGES = /^(react|react-dom|storybook|@storybook\/.+|cn)$/;
const PACKAGE_SPEC =
  /^((?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*)(?:@[\w.^~*+-]+)?$/i;

/**
 * Lists the npm packages that a story needs and package.json lacks, in the
 * form that a package manager accepts. `lucide-react` gets the pinned version.
 */
export function missingStoryPackages(
  story: Pick<RegistryStory, "content" | "dependencies" | "devDependencies">,
  packageJson: unknown,
): string[] {
  const manifest = (packageJson ?? {}) as Record<string, unknown>;
  const installed = new Set(
    [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ].flatMap((key) => Object.keys((manifest[key] as object | null) ?? {})),
  );

  const needed = new Map<string, string>();
  const add = (spec: string) => {
    // The registry is a download, so nothing else reaches the command line.
    const name = PACKAGE_SPEC.exec(spec)?.[1];
    if (!name || name.startsWith("-") || needed.has(name)) return;
    if (installed.has(name) || KIT_PACKAGES.test(name)) return;
    needed.set(
      name,
      name === "lucide-react" ? `${name}@${LUCIDE_REACT_VERSION}` : spec,
    );
  };
  for (const spec of [...story.dependencies, ...story.devDependencies]) {
    add(spec);
  }
  for (const { text } of moduleSpecifiers(story.content, "story.tsx")) {
    if (/^([.#~/]|@\/)/.test(text) || isBuiltin(text)) continue;
    add(
      text
        .split("/")
        .slice(0, text.startsWith("@") ? 2 : 1)
        .join("/"),
    );
  }
  return [...needed.values()].sort();
}

// Story edits

export interface TransformStoryOptions {
  /** Written to the first line. No comment is added when this is missing. */
  sourceUrl?: string;
  /** Returns the import path for a base component. */
  resolveComponent: (name: string) => string;
}

/**
 * Turns a registry story into a draft story. Throws `StoryMetaError` when the
 * meta has no literal tags to edit.
 */
export function transformRegistryStory(
  content: string,
  options: TransformStoryOptions,
): string {
  const edits: TextEdit[] = [];
  for (const { text, start, end } of moduleSpecifiers(content, "story.tsx")) {
    const name = registryComponentName(text);
    const next = /^[@~]\/\.storybook\/preview$/.test(text)
      ? PREVIEW_IMPORT
      : name
        ? options.resolveComponent(name)
        : text;
    if (next !== text) edits.push({ start, end, text: next });
  }
  const story = setStoryStatus(applyTextEdits(content, edits), "proposed");
  return options.sourceUrl
    ? `// Source: ${options.sourceUrl} (${STORY_REGISTRY.license})\n${story}`
    : story;
}

/**
 * Sets the only status tag of the story meta. Other tags, comments, and
 * formatting stay. Throws `StoryMetaError` when the tags are not literal, or when
 * the change would reach more than the tags of the meta.
 */
export function setStoryStatus(
  content: string,
  status: StatusTag,
  fileName = "story.tsx",
): string {
  const ts = loadTs();
  const file = parseSource(ts, content, fileName);
  const meta = findMetaObject(ts, file);
  if (!meta) throw new StoryMetaError("The file has no story meta.");

  const property = meta.properties.findLast(
    (entry) =>
      entry.name !== undefined &&
      (ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name)) &&
      entry.name.text === "tags",
  );
  const value =
    property && ts.isPropertyAssignment(property)
      ? property.initializer
      : property && ts.isShorthandPropertyAssignment(property)
        ? property.name
        : undefined;

  const edits: TextEdit[] = [];
  if (!property) {
    const start = meta.getStart(file) + 1;
    edits.push({ start, end: start, text: `\n  tags: ["${status}"],` });
  } else {
    const array = value && resolveValue(ts, file, value);
    if (!array || !ts.isArrayLiteralExpression(array)) {
      throw new StoryMetaError("The story meta tags are not an array literal.");
    }
    const found = statusLiterals(ts, file, array);
    const [first, ...rest] = found;
    if (first) {
      edits.push({
        start: first.getStart(file) + 1,
        end: first.getEnd() - 1,
        text: status,
      });
      edits.push(...rest.map((literal) => removeElement(file, literal)));
    } else {
      const last = array.elements.at(-1);
      const start = last ? last.getEnd() : array.getStart(file) + 1;
      edits.push({
        start,
        end: start,
        text: `${last ? ", " : ""}"${status}"`,
      });
    }
    assertOnlyTags(ts, file, property, edits);
  }

  const result = applyTextEdits(content, edits);
  if (result !== content && readsTagsOf(ts, file, meta)) {
    throw new StoryMetaError(
      "The story reads the tags of its meta, and uses them for more than the tags.",
    );
  }
  const tags = readMetaTags(result, fileName);
  if (STATUS_TAGS.some((tag) => tags.has(tag) !== (tag === status))) {
    throw new StoryMetaError(
      `The story meta tags cannot be set to "${status}" automatically.`,
    );
  }
  return result;
}

/**
 * A tag can come from a constant. An edit of that constant would also change a
 * label, an export or another story that uses it. Throws for such a constant, and
 * for one that a constant like that is made of.
 */
function assertOnlyTags(
  ts: Ts,
  file: SourceFile,
  tags: Node,
  edits: readonly TextEdit[],
): void {
  const holds = (node: Node, position: number) =>
    position >= node.getStart(file) && position <= node.getEnd();
  const constants = file.statements.flatMap((statement) =>
    ts.isVariableStatement(statement)
      ? statement.declarationList.declarations.map((node) => ({
          node,
          isExported: statement.modifiers?.some(
            ({ kind }) => kind === ts.SyntaxKind.ExportKeyword,
          ),
        }))
      : [],
  );
  const constantAt = (position: number) =>
    constants.find(({ node }) => holds(node, position));
  const uses = identifiersOf(ts, file);
  // It grows while the loop runs.
  const changed = new Set(
    edits
      .filter(({ start }) => !holds(tags, start))
      .map(({ start }) => constantAt(start)),
  );
  for (const constant of changed) {
    const name = constant?.node.name;
    if (!constant || !name || !ts.isIdentifier(name)) {
      throw new StoryMetaError("The story meta tags are not in one place.");
    }
    const places = uses
      .filter((use) => use !== name && use.text === name.text)
      .map((use) => use.getStart(file))
      .filter((position) => !holds(tags, position))
      .map(constantAt);
    if (constant.isExported || places.includes(undefined)) {
      throw new StoryMetaError(
        `The tag comes from the constant "${name.text}", and the story uses that for more than the tags.`,
      );
    }
    for (const place of places) changed.add(place);
  }
}

/**
 * True for `meta.tags`, `const { tags } = meta` or `label(meta)` anywhere but in
 * other tags. The new tag could then change what the story shows. It follows the
 * meta to other names, and each use that it does not know may read the tags.
 */
function readsTagsOf(ts: Ts, file: SourceFile, meta: Node): boolean {
  const name = file.statements
    .flatMap((statement) =>
      ts.isVariableStatement(statement)
        ? [...statement.declarationList.declarations]
        : [],
    )
    .find(
      (node) =>
        node.getStart(file) <= meta.getStart(file) &&
        meta.getEnd() <= node.getEnd(),
    )?.name;
  if (!name || !ts.isIdentifier(name)) return false;

  const bindings = readBindings(ts, file);
  const keyOf = (node: Node | undefined): string | null =>
    node !== undefined &&
    (ts.isIdentifier(node) || ts.isStringLiteralLike(node))
      ? node.text
      : null;
  /** In the tags of a story, and not in a value such as `args: { tags }`. */
  const isInTags = (node: Node): boolean =>
    !ts.isSourceFile(node) &&
    ((ts.isPropertyAssignment(node) &&
      keyOf(node.name) === "tags" &&
      !ts.isPropertyAssignment(withoutTypes(ts, node.parent).parent)) ||
      isInTags(node.parent));
  /** Every name of the meta. It grows while the loop runs. */
  const names = new Set<Node>([bindings.find(name) ?? name]);

  /** Follows one use of the meta. True when the tags can be read there. */
  function isReadAt(use: Node): boolean {
    const node = withoutTypes(ts, use);
    const { parent } = node;
    if (
      (ts.isPropertyAccessExpression(parent) ||
        ts.isElementAccessExpression(parent)) &&
      parent.expression === node
    ) {
      const key = ts.isPropertyAccessExpression(parent)
        ? parent.name.text
        : ts.isStringLiteralLike(parent.argumentExpression)
          ? parent.argumentExpression.text
          : null;
      // `meta.input` is the same object.
      return key === "input"
        ? isReadAt(parent)
        : key === null || key === "tags";
    }
    if (
      (ts.isVariableDeclaration(parent) ||
        ts.isParameter(parent) ||
        ts.isBindingElement(parent)) &&
      parent.initializer === node
    )
      return isReadBy(parent.name);
    if (
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      // `alias = other` says nothing about the meta.
      if (parent.left === node) return false;
      const target = ts.isIdentifier(parent.left)
        ? bindings.find(parent.left)
        : undefined;
      return target === undefined || isReadBy(target);
    }
    return !(
      ts.isExportAssignment(parent) ||
      ts.isExportSpecifier(parent) ||
      ts.isTypeQueryNode(parent) ||
      ts.isExpressionStatement(parent)
    );
  }

  /** The same for the names that get the meta. */
  function isReadBy(target: TsMorph.ts.BindingName): boolean {
    if (ts.isIdentifier(target)) {
      // A `var` can declare a name again. Its uses lead to the first one.
      names.add(bindings.find(target) ?? target);
      return false;
    }
    if (ts.isArrayBindingPattern(target)) return true;
    return target.elements.some((part) => {
      const key = keyOf(part.propertyName ?? part.name);
      if (part.dotDotDotToken || key === null || key === "tags") return true;
      return key === "input" && isReadBy(part.name);
    });
  }

  const uses = bindings.uses.filter((use) => !isInTags(use));
  for (const one of names)
    if (uses.some((use) => bindings.find(use) === one && isReadAt(use)))
      return true;
  return false;
}

/** Every name that stands for a value, and no key of an object. */
function identifiersOf(ts: Ts, file: SourceFile): TsMorph.ts.Identifier[] {
  const found: TsMorph.ts.Identifier[] = [];
  const visit = (node: Node): void => {
    if (ts.isIdentifier(node)) {
      const { parent } = node;
      const isKey =
        (ts.isPropertyAssignment(parent) ||
          ts.isPropertyAccessExpression(parent)) &&
        parent.name === node;
      if (!isKey) found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** Finds the status tags of an array, and of the literal arrays it spreads. */
function statusLiterals(
  ts: Ts,
  file: SourceFile,
  array: TsMorph.ts.ArrayLiteralExpression,
  seen = new Set<Node>(),
): TsMorph.ts.StringLiteralLike[] {
  if (seen.has(array)) return [];
  seen.add(array);
  return array.elements.flatMap((element) => {
    const value = resolveValue(
      ts,
      file,
      ts.isSpreadElement(element) ? element.expression : element,
    );
    if (ts.isArrayLiteralExpression(value)) {
      return statusLiterals(ts, file, value, seen);
    }
    return ts.isStringLiteralLike(value) && isStatusTag(value.text)
      ? [value]
      : [];
  });
}

function isStatusTag(tag: string): tag is StatusTag {
  return (STATUS_TAGS as readonly string[]).includes(tag);
}

/** Deletes an array element together with the comma before or after it. */
function removeElement(file: SourceFile, element: Node): TextEdit {
  const text = file.text;
  const start = element.getFullStart();
  if (text[start - 1] === ",") {
    return { start: start - 1, end: element.getEnd(), text: "" };
  }
  const comma = /^\s*,\s*/.exec(text.slice(element.getEnd()))?.[0] ?? "";
  return {
    start: element.getStart(file),
    end: element.getEnd() + comma.length,
    text: "",
  };
}

export interface OpenStory {
  name: string;
  /** False when the tags are not literal, so the story may be open. */
  readable: boolean;
}

/**
 * Lists exported stories that have the `open` tag, or whose tags cannot be
 * read. Tags that come from another story through `.extend()` count.
 */
export function openStories(
  content: string,
  fileName = "story.tsx",
): OpenStory[] {
  const ts = loadTs();
  const file = parseSource(ts, content, fileName);
  const variables = topLevelVariables(ts, file);

  /** Null when the tags are not literal. */
  const readTags = (
    expression: Expression,
    seen: Set<Node>,
  ): string[] | null => {
    const value = resolveValue(ts, file, expression);
    if (seen.has(value)) return [];
    seen.add(value);
    if (ts.isCallExpression(value)) {
      const callee = value.expression;
      const inherited =
        ts.isPropertyAccessExpression(callee) && callee.name.text === "extend"
          ? readTags(callee.expression, seen)
          : [];
      const own = value.arguments.map((argument) => readTags(argument, seen));
      return [inherited, ...own].reduce<string[] | null>(
        (all, tags) => (all && tags ? [...all, ...tags] : null),
        [],
      );
    }
    if (!ts.isObjectLiteralExpression(value)) return [];
    let tags: string[] | null = [];
    for (const entry of value.properties) {
      if (ts.isSpreadAssignment(entry)) {
        const spread = readTags(entry.expression, seen);
        if (spread === null || spread.length > 0) tags = spread;
      } else if (
        entry.name &&
        (ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name)) &&
        entry.name.text === "tags"
      ) {
        tags = ts.isPropertyAssignment(entry)
          ? readStringArray(entry.initializer)
          : ts.isShorthandPropertyAssignment(entry)
            ? readStringArray(entry.name)
            : null;
      }
    }
    return tags;
  };
  const readStringArray = (expression: Expression): string[] | null => {
    const value = resolveValue(ts, file, expression);
    if (!ts.isArrayLiteralExpression(value)) return null;
    const result: string[] = [];
    for (const element of value.elements) {
      if (ts.isSpreadElement(element)) {
        const nested = readStringArray(element.expression);
        if (!nested) return null;
        result.push(...nested);
        continue;
      }
      const item = resolveValue(ts, file, element);
      if (!ts.isStringLiteralLike(item)) return null;
      result.push(item.text);
    }
    return result;
  };

  return exportedNames(ts, file).flatMap<OpenStory>(({ local, name }) => {
    const initializer = variables.get(local);
    if (name === "default" || !initializer) return [];
    const tags = readTags(initializer, new Set());
    if (tags === null) return [{ name, readable: false }];
    return tags.lastIndexOf("open") > tags.lastIndexOf("!open")
      ? [{ name, readable: true }]
      : [];
  });
}

export function findMetaObject(
  ts: Ts,
  file: SourceFile,
): TsMorph.ts.ObjectLiteralExpression | undefined {
  const variables = topLevelVariables(ts, file);
  const exported = file.statements.find(
    (statement) =>
      ts.isExportAssignment(statement) && !statement.isExportEquals,
  ) as TsMorph.ts.ExportAssignment | undefined;
  const local = exportedNames(ts, file).find(
    ({ name }) => name === "default",
  )?.local;
  let meta =
    exported?.expression ??
    (local === undefined ? undefined : variables.get(local)) ??
    [...variables.values()].find((value) => isMetaCall(ts, value));
  // `const meta = preview.meta(meta)` leads back to itself.
  const seen = new Set<Expression>();
  while (meta) {
    meta = resolveValue(ts, file, meta);
    if (seen.has(meta)) return undefined;
    seen.add(meta);
    if (ts.isObjectLiteralExpression(meta)) return meta;
    meta = isMetaCall(ts, meta) ? meta.arguments[0] : undefined;
  }
  return undefined;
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

/** Follows type assertions and top-level variables to the value they hold. */
export function resolveValue(
  ts: Ts,
  file: SourceFile,
  expression: Expression,
): Expression {
  const variables = topLevelVariables(ts, file);
  const seen = new Set<Expression>();
  let value = expression;
  while (!seen.has(value)) {
    seen.add(value);
    if (
      ts.isParenthesizedExpression(value) ||
      ts.isAsExpression(value) ||
      ts.isTypeAssertionExpression(value) ||
      ts.isSatisfiesExpression(value) ||
      ts.isNonNullExpression(value)
    ) {
      value = value.expression;
    } else if (ts.isIdentifier(value)) {
      value = variables.get(value.text) ?? value;
    }
  }
  return value;
}

function topLevelVariables(ts: Ts, file: SourceFile): Map<string, Expression> {
  const variables = new Map<string, Expression>();
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const { name, initializer } of statement.declarationList
      .declarations) {
      if (ts.isIdentifier(name) && initializer) {
        variables.set(name.text, initializer);
      }
    }
  }
  return variables;
}

// Fallback story

/**
 * The nearest folder above this module that has a package.json. The walk works
 * from src/core/ and from dist/, whose depths differ.
 */
function packageRoot(): string {
  let folder = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(folder, "package.json"))) {
    const parent = dirname(folder);
    if (parent === folder) {
      throw new Error("Cannot find the @devdogsuga/design-kit package root.");
    }
    folder = parent;
  }
  return folder;
}

/**
 * Fills in the fallback template for a component file. Returns null when the
 * file exports no component, because the import in the story would fail.
 */
export function renderFallbackStory(
  componentFilePath: string,
  fileContent: string,
): string | null {
  const component = findComponentExport(componentFilePath, fileContent);
  if (!component) return null;
  const name = withoutScriptExtension(basename(componentFilePath));
  const template = readFallbackTemplate();
  return (
    component.isDefault
      ? template.replace("{ __Component__ }", "__Component__")
      : template
  )
    .replaceAll("__Component__", () => component.name)
    .replaceAll("__file__", () => name);
}

function readFallbackTemplate(): string {
  return readFileSync(
    join(packageRoot(), "templates", "fallback.stories.tsx"),
    "utf8",
  );
}

/** The first line of the fallback template, as a line or block comment. */
const FALLBACK_COMMENT =
  /^[ \t]*(?:\/\/|\/?\*).*(?:@design-kit-fallback-story\b|Replace this fallback story\b)/m;

/**
 * Reports whether a story file is still the fallback that `add` wrote. The
 * comment of the template decides. Design-Kit 0.1.0 wrote no comment, so a file
 * that equals the rest of the template also counts. Formatting and the tags may
 * differ, but any other edit, such as a title, an argument, or a comment, makes
 * it a real story.
 */
export function isFallbackStory(content: string): boolean {
  if (FALLBACK_COMMENT.test(content)) return true;
  const pattern = withoutFormatting(
    readFallbackTemplate().replace(/^\/\/.*$/gm, ""),
  )
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/tags:\\\[.*?\\\]/, () => "tags:\\[[^\\]]*\\]")
    // A default import has no braces.
    .replace(
      "\\{__Component__\\}",
      () => "(?:\\{(?=[\\w$]+\\}))?(?<component>[\\w$]+)\\}?",
    )
    .replaceAll("__Component__", () => "\\k<component>")
    .replaceAll("__file__", () => '[^"]+');
  return new RegExp(`^${pattern}$`).test(withoutFormatting(content));
}

/**
 * Removes what a formatter may change: spaces, quotes, and end punctuation. The
 * text inside a string stays as it is.
 */
function withoutFormatting(content: string): string {
  return content.replace(
    /(["'])((?:\\.|(?!\1)[^\\\r\n])*)\1|[\s;]+|,(?=\s*[}\])])/g,
    (_, quote?: string, text?: string) => (quote ? `"${text}"` : ""),
  );
}

export interface ComponentExport {
  /** Export name, or the local name for a default import. */
  name: string;
  isDefault: boolean;
}

/**
 * Names that a story can import as a component. `MAX_ITEMS` is a constant, and
 * `Default` is the name of the story in the fallback template.
 */
const COMPONENT_NAME = /^(?!Default$|[A-Z\d]+_)[A-Z][\w$]*$/;

/**
 * Finds the component that a file exports. A named export wins over the default
 * export, and the name that matches the file name in PascalCase wins over other
 * names. Types and plain values, such as arrays, do not count. Returns null when
 * the file exports no component.
 */
export function findComponentExport(
  componentFilePath: string,
  fileContent: string,
): ComponentExport | null {
  const ts = loadTs();
  const file = parseSource(ts, fileContent, componentFilePath);
  const pascalName = withoutScriptExtension(basename(componentFilePath))
    .split(/[^A-Za-z0-9]+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  const names = namedComponents(ts, file, componentFilePath);
  const name = names.includes(pascalName) ? pascalName : names[0];
  if (name !== undefined) return { name, isDefault: false };

  const local = defaultComponent(ts, file);
  if (local === null) return null;
  return {
    name:
      [local, pascalName].find((entry) => COMPONENT_NAME.test(entry)) ??
      `Component${pascalName}`,
    isDefault: true,
  };
}

/**
 * Lists the named exports that can be components, in source order. It follows
 * `export * from` only to a relative path whose file exists.
 */
function namedComponents(
  ts: Ts,
  file: SourceFile,
  path: string,
  seen = new Set<string>(),
): string[] {
  seen.add(resolve(path));
  const own = exportedNames(ts, file)
    .filter(
      ({ name, local }) =>
        COMPONENT_NAME.test(name) && canNameComponent(ts, file, local),
    )
    .map(({ name }) => name);
  const nested = starExports(ts, file).flatMap((specifier) => {
    const target = specifier.startsWith(".")
      ? findImportedFile(resolve(dirname(path), specifier))
      : null;
    if (!target || seen.has(target)) return [];
    const source = parseSource(ts, readFileSync(target, "utf8"), target);
    return namedComponents(ts, source, target, seen);
  });
  return [...own, ...nested];
}

/**
 * Local name of the default export, or an empty string when it has no name.
 * Null when there is no default export that can be a component.
 */
function defaultComponent(ts: Ts, file: SourceFile): string | null {
  for (const statement of file.statements) {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      const { expression } = statement;
      if (!canBeComponent(ts, file, expression)) return null;
      return ts.isIdentifier(expression) ? expression.text : "";
    }
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement)) &&
      ts
        .getModifiers(statement)
        ?.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword)
    ) {
      return statement.name?.text ?? "";
    }
  }
  const local = exportedNames(ts, file).find(
    ({ name }) => name === "default",
  )?.local;
  return local !== undefined && canNameComponent(ts, file, local)
    ? local
    : null;
}

/** False when a top-level name holds a type, an enum, or a plain value. */
function canNameComponent(ts: Ts, file: SourceFile, name: string): boolean {
  const initializer = topLevelVariables(ts, file).get(name);
  return initializer
    ? canBeComponent(ts, file, initializer)
    : !isTypeOrEnum(ts, file, name);
}

/** False for a value that React cannot render, such as an array or a context. */
function canBeComponent(
  ts: Ts,
  file: SourceFile,
  expression: Expression,
): boolean {
  const value = resolveValue(ts, file, expression);
  if (ts.isIdentifier(value)) return !isTypeOrEnum(ts, file, value.text);
  if (ts.isCallExpression(value)) {
    return !/\bcreateContext$/.test(value.expression.getText(file));
  }
  return !(
    ts.isLiteralExpression(value) ||
    ts.isTemplateExpression(value) ||
    ts.isArrayLiteralExpression(value) ||
    ts.isObjectLiteralExpression(value) ||
    ts.isPrefixUnaryExpression(value) ||
    ts.isNewExpression(value) ||
    ts.isJsxElement(value) ||
    ts.isJsxSelfClosingElement(value) ||
    ts.isJsxFragment(value) ||
    value.kind === ts.SyntaxKind.TrueKeyword ||
    value.kind === ts.SyntaxKind.FalseKeyword ||
    value.kind === ts.SyntaxKind.NullKeyword
  );
}

function isTypeOrEnum(ts: Ts, file: SourceFile, name: string): boolean {
  return (
    typeNames(ts, file).has(name) ||
    file.statements.some(
      (statement) =>
        ts.isEnumDeclaration(statement) && statement.name.text === name,
    )
  );
}

export interface RequiredProps {
  names: string[];
  /** True for `(props?: Props)`, which no story accepts, even with `args`. */
  isOptionalParameter: boolean;
}

/**
 * Lists the required props of the component that the fallback story shows. It
 * follows relative imports of types to the files inside `rootDir`. It finds no
 * props of a type from a package.
 */
export function requiredProps(
  componentFilePath: string,
  fileContent: string,
  rootDir: string,
): RequiredProps {
  const none: RequiredProps = { names: [], isOptionalParameter: false };
  const component = findComponentExport(componentFilePath, fileContent);
  if (!component) return none;
  const ts = loadTs();
  const file = parseSource(ts, fileContent, resolve(componentFilePath));
  const exportName = component.isDefault ? "default" : component.name;
  const local = exportedNames(ts, file).find(
    ({ name }) => name === exportName,
  )?.local;
  const value =
    local === undefined
      ? component.isDefault && defaultExpression(ts, file)
      : componentDeclaration(ts, file, local);
  const props = value && propsType(ts, file, value);
  if (!props) return none;
  const files = new TypeFiles(ts, rootDir, file);
  return {
    names: [...requiredMembers(ts, files, props.type)],
    isOptionalParameter: props.isOptional,
  };
}

/** The function, class, or expression after `export default`. */
function defaultExpression(ts: Ts, file: SourceFile): Node | undefined {
  for (const statement of file.statements) {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      return statement.expression;
    }
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement)) &&
      ts
        .getModifiers(statement)
        ?.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword)
    ) {
      return statement;
    }
  }
  return undefined;
}

/** The top-level function, class, or variable with a name. */
function componentDeclaration(
  ts: Ts,
  file: SourceFile,
  name: string,
): Node | undefined {
  for (const statement of file.statements) {
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement)) &&
      statement.name?.text === name
    ) {
      return statement;
    }
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
        return declaration;
      }
    }
  }
  return undefined;
}

interface PropsType {
  type: TypeNode;
  isOptional: boolean;
}

/** The type of a component's props. Undefined when the file does not state it. */
function propsType(
  ts: Ts,
  file: SourceFile,
  node: Node,
  seen = new Set<Node>(),
): PropsType | undefined {
  if (seen.has(node)) return undefined;
  seen.add(node);
  const next = (child: Node | undefined) =>
    child && propsType(ts, file, child, seen);
  const required = (type: TypeNode | undefined) =>
    type && { type, isOptional: false };

  if (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node)
  ) {
    const [parameter] = node.parameters;
    if (!parameter?.type) return undefined;
    // Storybook takes the type of `args` from the parameter. It still has the
    // required props when the parameter has a `?` or a default value.
    const { type, questionToken, initializer } = parameter;
    const isOptional =
      questionToken !== undefined ||
      initializer !== undefined ||
      (ts.isUnionTypeNode(type) &&
        type.types.some(({ kind }) => kind === ts.SyntaxKind.UndefinedKeyword));
    return { type, isOptional };
  }
  if (ts.isVariableDeclaration(node)) {
    // const Card: React.FC<CardProps> = ...
    if (
      node.type &&
      ts.isTypeReferenceNode(node.type) &&
      /^(React\.)?(FC|FunctionComponent|ComponentType)$/.test(
        node.type.typeName.getText(file),
      )
    ) {
      return required(node.type.typeArguments?.[0]);
    }
    return next(node.initializer);
  }
  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
    // class Card extends React.Component<CardProps>
    return required(
      node.heritageClauses?.find(
        ({ token }) => token === ts.SyntaxKind.ExtendsKeyword,
      )?.types[0]?.typeArguments?.[0],
    );
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression.getText(file);
    if (/^(React\.)?forwardRef$/.test(callee)) {
      return required(node.typeArguments?.[1]) ?? next(node.arguments[0]);
    }
    return /^(React\.)?memo$/.test(callee)
      ? (required(node.typeArguments?.[0]) ?? next(node.arguments[0]))
      : undefined;
  }
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    return next(node.expression);
  }
  return ts.isIdentifier(node)
    ? next(componentDeclaration(ts, file, node.text))
    : undefined;
}

/**
 * Finds the interfaces and type aliases that a name stands for, in a file or in
 * the local files that it imports. It reads each file once.
 */
class TypeFiles {
  readonly #ts: Ts;
  readonly #rootDir: string;
  readonly #files: Map<string, SourceFile>;

  constructor(ts: Ts, rootDir: string, file: SourceFile) {
    this.#ts = ts;
    this.#rootDir = resolve(rootDir);
    this.#files = new Map([[resolve(file.fileName), file]]);
  }

  /** Types with a name in `file`. The name may be `Namespace.Type`. */
  find(file: SourceFile, name: string, seen = new Set<string>()): Node[] {
    const ts = this.#ts;
    const key = `${file.fileName}\0${name}`;
    if (seen.has(key)) return [];
    seen.add(key);

    const declared = this.#declared(file, name);
    if (declared.length > 0) return declared;
    const [first, ...members] = name.split(".");
    for (const statement of file.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier)
      ) {
        continue;
      }
      const { name: defaultName, namedBindings } = statement.importClause ?? {};
      let exported: string | undefined;
      if (members.length > 0) {
        if (
          namedBindings &&
          ts.isNamespaceImport(namedBindings) &&
          namedBindings.name.text === first
        ) {
          exported = members.join(".");
        }
      } else if (defaultName?.text === name) {
        exported = "default";
      } else if (namedBindings && ts.isNamedImports(namedBindings)) {
        const entry = namedBindings.elements.find(
          (element) => element.name.text === name,
        );
        exported = entry && (entry.propertyName ?? entry.name).text;
      }
      if (exported !== undefined) {
        const { text } = statement.moduleSpecifier;
        return this.findImported(file, text, exported, seen);
      }
    }
    return [];
  }

  /** Types that another file exports with a name. */
  findImported(
    from: SourceFile,
    specifier: string,
    name: string,
    seen = new Set<string>(),
  ): Node[] {
    const ts = this.#ts;
    const file = this.#read(from, specifier);
    if (!file) return [];
    const key = `${file.fileName}\0export ${name}`;
    if (seen.has(key)) return [];
    seen.add(key);

    const stars: string[] = [];
    for (const statement of file.statements) {
      if (ts.isExportAssignment(statement)) {
        if (name === "default" && ts.isIdentifier(statement.expression)) {
          return this.find(file, statement.expression.text, seen);
        }
      } else if (ts.isInterfaceDeclaration(statement)) {
        const isDefault = statement.modifiers?.some(
          ({ kind }) => kind === ts.SyntaxKind.DefaultKeyword,
        );
        if (isDefault && name === "default") return [statement];
      } else if (ts.isExportDeclaration(statement)) {
        const { exportClause, moduleSpecifier } = statement;
        const source =
          moduleSpecifier && ts.isStringLiteral(moduleSpecifier)
            ? moduleSpecifier.text
            : undefined;
        if (!exportClause) {
          if (source !== undefined) stars.push(source);
          continue;
        }
        if (!ts.isNamedExports(exportClause)) continue;
        const entry = exportClause.elements.find(
          (element) => element.name.text === name,
        );
        if (!entry) continue;
        const local = (entry.propertyName ?? entry.name).text;
        return source === undefined
          ? this.find(file, local, seen)
          : this.findImported(file, source, local, seen);
      }
    }
    if (name === "default") return [];
    const declared = this.#declared(file, name);
    return declared.length > 0
      ? declared
      : stars.flatMap((source) => this.findImported(file, source, name, seen));
  }

  #declared(file: SourceFile, name: string): Node[] {
    const ts = this.#ts;
    return file.statements.flatMap((statement): Node[] => {
      if (
        ts.isInterfaceDeclaration(statement) &&
        statement.name.text === name
      ) {
        return [statement];
      }
      return ts.isTypeAliasDeclaration(statement) &&
        statement.name.text === name
        ? [statement.type]
        : [];
    });
  }

  /** Reads an imported file. Null for a package or a file outside the project. */
  #read(from: SourceFile, specifier: string): SourceFile | null {
    if (!/^\.{1,2}(\/|$)/.test(specifier)) return null;
    const target = resolve(dirname(from.fileName), specifier);
    const path =
      findImportedFile(target) ??
      findImportedFile(`${withoutScriptExtension(target)}.d.ts`);
    if (path === null || !SCRIPT_EXTENSION.test(path)) return null;
    const fromRoot = toPosixPath(relative(this.#rootDir, path));
    if (
      isAbsolute(fromRoot) ||
      /^\.\.(\/|$)|(^|\/)node_modules\//.test(fromRoot)
    ) {
      return null;
    }
    let file = this.#files.get(path);
    if (!file) {
      file = parseSource(this.#ts, readFileSync(path, "utf8"), path);
      this.#files.set(path, file);
    }
    return file;
  }
}

/**
 * Names of the members without `?`. It follows intersections, unions,
 * interfaces, and aliases, through the imports that `files` can read. Any other
 * type adds no names.
 */
function requiredMembers(
  ts: Ts,
  files: TypeFiles,
  type: Node,
  seen: ReadonlySet<Node> = new Set(),
): Set<string> {
  if (seen.has(type)) return new Set();
  const path = new Set([...seen, type]);
  const file = type.getSourceFile();
  const read = (node: Node) => requiredMembers(ts, files, node, path);
  const readAll = (nodes: readonly Node[]) =>
    new Set(nodes.flatMap((node) => [...read(node)]));

  if (ts.isTypeLiteralNode(type) || ts.isInterfaceDeclaration(type)) {
    const names = new Set<string>();
    const optional = new Set<string>();
    for (const member of type.members) {
      const { name } = member;
      if (!name || !(ts.isIdentifier(name) || ts.isStringLiteral(name))) {
        continue;
      }
      (member.questionToken ? optional : names).add(name.text);
    }
    const clauses = ts.isInterfaceDeclaration(type)
      ? (type.heritageClauses ?? [])
      : [];
    for (const parent of clauses.flatMap(({ types }) => [...types])) {
      for (const name of read(parent)) {
        if (!optional.has(name)) names.add(name);
      }
    }
    return names;
  }
  if (ts.isParenthesizedTypeNode(type)) return read(type.type);
  if (ts.isIntersectionTypeNode(type)) {
    return readAll(type.types);
  }
  if (ts.isUnionTypeNode(type)) {
    // A caller must pass only what every alternative requires.
    const [first, ...rest] = type.types
      .filter(({ kind }) => kind !== ts.SyntaxKind.UndefinedKeyword)
      .map(read);
    return new Set(
      [...(first ?? [])].filter((name) =>
        rest.every((names) => names.has(name)),
      ),
    );
  }

  if (ts.isImportTypeNode(type)) {
    // Such as import("./types").Props.
    const { argument, qualifier } = type;
    return ts.isLiteralTypeNode(argument) &&
      ts.isStringLiteral(argument.literal) &&
      qualifier
      ? readAll(
          files.findImported(
            file,
            argument.literal.text,
            qualifier.getText(file),
          ),
        )
      : new Set();
  }
  const [name, args] = ts.isTypeReferenceNode(type)
    ? [type.typeName.getText(file), type.typeArguments]
    : ts.isExpressionWithTypeArguments(type)
      ? [type.expression.getText(file), type.typeArguments]
      : [];
  if (name === undefined) return new Set();
  const declarations = files.find(file, name);
  if (declarations.length > 0) return readAll(declarations);
  if (!args?.[0]) return new Set();
  if (/^(Readonly|(React\.)?PropsWithChildren)$/.test(name)) {
    return read(args[0]);
  }
  if ((name !== "Omit" && name !== "Pick") || !args[1]) return new Set();
  const keys = literalKeys(ts, args[1]);
  if (!keys) return new Set();
  return new Set(
    [...read(args[0])].filter((key) => keys.has(key) === (name === "Pick")),
  );
}

/** Keys such as `"a" | "b"`. Null for any other type. */
function literalKeys(ts: Ts, type: TypeNode): Set<string> | null {
  const keys = new Set<string>();
  for (const part of ts.isUnionTypeNode(type) ? type.types : [type]) {
    if (!ts.isLiteralTypeNode(part) || !ts.isStringLiteral(part.literal)) {
      return null;
    }
    keys.add(part.literal.text);
  }
  return keys;
}

/**
 * Lists the names of the values that a module exports, and the specifiers of
 * the modules that it exports with `export * from`.
 */
export function moduleExports(
  content: string,
  fileName: string,
): { names: string[]; stars: string[] } {
  const ts = loadTs();
  const file = parseSource(ts, content, fileName);
  const names = exportedNames(ts, file).map(({ name }) => name);
  for (const statement of file.statements) {
    if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) continue;
    const { exportClause } = statement;
    if (exportClause && ts.isNamespaceExport(exportClause)) {
      names.push(exportClause.name.text);
    }
  }
  return { names, stars: starExports(ts, file) };
}

/** Specifiers of the modules that a file exports with `export * from`. */
function starExports(ts: Ts, file: SourceFile): string[] {
  return file.statements.flatMap((statement) =>
    ts.isExportDeclaration(statement) &&
    !statement.isTypeOnly &&
    !statement.exportClause &&
    statement.moduleSpecifier &&
    ts.isStringLiteralLike(statement.moduleSpecifier)
      ? [statement.moduleSpecifier.text]
      : [],
  );
}

/** Top-level names that hold only a type. */
function typeNames(ts: Ts, file: SourceFile): Set<string> {
  const types = new Set<string>();
  for (const statement of file.statements) {
    if (
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement)
    ) {
      types.add(statement.name.text);
    } else if (ts.isImportDeclaration(statement)) {
      for (const name of typeImports(ts, statement)) types.add(name);
    }
  }
  for (const statement of file.statements) {
    // A value and a type may share a name, and then the export has a value.
    if (
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement)
    ) {
      if (statement.name) types.delete(statement.name.text);
    }
  }
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const { name } of statement.declarationList.declarations) {
      for (const bound of boundNames(ts, name)) types.delete(bound);
    }
  }
  return types;
}

/** Lists exported values in source order. `local` is the name in the file. */
export function exportedNames(
  ts: Ts,
  file: SourceFile,
): { name: string; local: string }[] {
  const types = typeNames(ts, file);
  return file.statements.flatMap((statement) => {
    if (ts.isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      if (statement.isTypeOnly || !clause || !ts.isNamedExports(clause)) {
        return [];
      }
      return clause.elements.flatMap((element) => {
        const local = (element.propertyName ?? element.name).text;
        return element.isTypeOnly ||
          (!statement.moduleSpecifier && types.has(local))
          ? []
          : [{ name: element.name.text, local }];
      });
    }
    if (
      !ts.canHaveModifiers(statement) ||
      !ts
        .getModifiers(statement)
        ?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)
    ) {
      return [];
    }
    const isDefault = ts
      .getModifiers(statement)
      ?.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword);
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.flatMap(({ name }) =>
        boundNames(ts, name).map((bound) => ({ name: bound, local: bound })),
      );
    }
    if (
      (ts.isFunctionDeclaration(statement) ||
        ts.isClassDeclaration(statement)) &&
      statement.name &&
      !isDefault
    ) {
      return [{ name: statement.name.text, local: statement.name.text }];
    }
    return [];
  });
}

/** Names that a declaration binds, such as `a` and `c` in `{ a, b: [c] }`. */
function boundNames(ts: Ts, name: TsMorph.ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) =>
    ts.isOmittedExpression(element) ? [] : boundNames(ts, element.name),
  );
}

/** Local names that an import declaration brings in as types only. */
function typeImports(
  ts: Ts,
  { importClause }: TsMorph.ts.ImportDeclaration,
): string[] {
  if (!importClause) return [];
  const { isTypeOnly, name, namedBindings } = importClause;
  const names = isTypeOnly && name ? [name.text] : [];
  if (!namedBindings) return names;
  if (ts.isNamespaceImport(namedBindings)) {
    return isTypeOnly ? [...names, namedBindings.name.text] : names;
  }
  return [
    ...names,
    ...namedBindings.elements
      .filter((element) => isTypeOnly || element.isTypeOnly)
      .map((element) => element.name.text),
  ];
}

// Source files

export interface TextEdit {
  start: number;
  end: number;
  text: string;
}

/** Applies edits that do not overlap. Positions refer to the original text. */
export function applyTextEdits(
  content: string,
  edits: readonly TextEdit[],
): string {
  let result = content;
  for (const { start, end, text } of [...edits].sort(
    (a, b) => b.start - a.start,
  )) {
    result = result.slice(0, start) + text + result.slice(end);
  }
  return result;
}

/**
 * Text of a module specifier. The positions leave out its quotes. In Sass and
 * Less, the file can have the path with escapes, and `text` is without them.
 */
export interface ModuleSpecifier {
  text: string;
  start: number;
  end: number;
  /**
   * Names that a static import or export takes from the module, such as
   * "default". Missing when it may use every name.
   */
  names?: string[];
  /** Set for `@source`, whose files Tailwind only searches for class names. */
  isSearched?: true;
  /** Set for `new URL("./x", import.meta.url)`, which can name a folder. */
  isUrl?: true;
  /**
   * Set together with `isUrl` inside `new Worker()` and `new SharedWorker()`. A
   * build makes a file of its own from such a worker, with all its imports.
   */
  isWorker?: true;
  /** Set for `import type` and `export type`, which a build leaves out. */
  isType?: true;
  /**
   * Set when each name has a `type` of its own: "import" for
   * `import { type A } from`, and "export" for `export { type A } from`. The
   * settings of the app decide whether a build leaves it out. "none" is for
   * `import {} from`, which Vite always keeps.
   */
  inlineTypes?: "import" | "export" | "none";
  /**
   * Only in Sass and Less. An `@import` in Sass looks for other files than `@use`
   * does. "asset" is an image or a font. "guess" is a text that is a path only
   * when a file is there, because nothing shows who has the mixin that takes it.
   */
  rule?: "use" | "import" | "asset" | "guess";
  /**
   * Only in Sass and Less, for a path that no file has as it stands there. It
   * has a variable, or it is code that makes a path.
   */
  isUnclear?: true;
  /** Only in Sass and Less, for a file that may be missing. */
  isOptional?: true;
  /**
   * Loader for this import when a file holds blocks of different kinds, such as
   * `<style lang="scss">` in a `.vue` file. Left out when the file name decides.
   */
  loader?: "script" | "css" | "sass" | "less";
}

const MOCK_METHODS =
  /^(mock|unmock|doMock|doUnmock|importActual|importMock|requireActual|requireMock)$/;

/**
 * Finds every literal module specifier: `import`, `export from`, `import()`,
 * `import("x").Type`, `require()`, `new URL("./x", import.meta.url)`, and mock
 * calls such as `vi.mock()`. An `import()` with a computed path and
 * `import.meta.glob()` are left out.
 */
export function moduleSpecifiers(
  content: string,
  fileName: string,
): ModuleSpecifier[] {
  const ts = loadTs();
  const file = parseSource(ts, content, fileName);
  const found: ModuleSpecifier[] = [];
  const add = (
    node: Node | undefined,
    names?: string[],
    type: TypeMark & Pick<ModuleSpecifier, "isUrl" | "isWorker"> = {},
  ) => {
    if (node && ts.isStringLiteralLike(node)) {
      found.push({
        text: node.text,
        start: node.getStart(file) + 1,
        end: node.getEnd() - 1,
        ...(names && { names }),
        ...type,
      });
    }
  };
  const workers = new Set<Node>();
  const stack: Node[] = [file];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      /^(Shared)?Worker$/.test(node.expression.text)
    )
      for (const script of node.arguments?.slice(0, 1) ?? [])
        workers.add(script);
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier, namesTaken(ts, node), typeMark(ts, node));
    } else if (ts.isExternalModuleReference(node)) {
      add(node.expression);
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument))
        add(node.argument.literal, undefined, { isType: true });
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (
        callee.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(callee) && callee.text === "require") ||
        (ts.isPropertyAccessExpression(callee) &&
          MOCK_METHODS.test(callee.name.text))
      ) {
        add(node.arguments[0]);
      }
    } else if (isFileUrl(ts, node)) {
      add(node.arguments?.[0], undefined, {
        isUrl: true,
        ...(workers.has(node) && { isWorker: true }),
      });
    }
    const children: Node[] = [];
    ts.forEachChild(node, (child) => {
      children.push(child);
    });
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]!);
    }
  }
  return found;
}

/** True for `new URL("./logo.png", import.meta.url)`, which Vite resolves. */
function isFileUrl(ts: Ts, node: Node): node is TsMorph.ts.NewExpression {
  if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression)) {
    return false;
  }
  const [path, base] = node.arguments ?? [];
  return (
    node.expression.text === "URL" &&
    path !== undefined &&
    ts.isStringLiteralLike(path) &&
    /^\.{1,2}\//.test(path.text) &&
    base !== undefined &&
    ts.isPropertyAccessExpression(base) &&
    base.name.text === "url" &&
    ts.isMetaProperty(base.expression)
  );
}

type TypeMark = Pick<ModuleSpecifier, "isType" | "inlineTypes">;

/** Empty when the statement also takes a value, or names nothing in braces. */
function typeMark(
  ts: Ts,
  node: TsMorph.ts.ImportDeclaration | TsMorph.ts.ExportDeclaration,
): TypeMark {
  const isImport = ts.isImportDeclaration(node);
  if (isImport ? node.importClause?.isTypeOnly : node.isTypeOnly)
    return { isType: true };
  const names = isImport
    ? node.importClause?.name === undefined
      ? node.importClause?.namedBindings
      : undefined
    : node.exportClause;
  if (!names || !(ts.isNamedImports(names) || ts.isNamedExports(names)))
    return {};
  if (names.elements.length === 0)
    return isImport ? { inlineTypes: "none" } : {};
  return [...names.elements].every(({ isTypeOnly }) => isTypeOnly)
    ? { inlineTypes: isImport ? "import" : "export" }
    : {};
}

/** True when a class in the file has a decorator, such as `@prop size: T`. */
export function hasDecorators(content: string, fileName: string): boolean {
  if (!content.includes("@")) return false;
  const ts = loadTs();
  const visit = (node: Node): boolean =>
    ts.isDecorator(node) || ts.forEachChild(node, visit) === true;
  return visit(parseSource(ts, content, fileName));
}

/** Undefined for `import "x"`, `import * as x`, and `export *`. */
function namesTaken(
  ts: Ts,
  node: TsMorph.ts.ImportDeclaration | TsMorph.ts.ExportDeclaration,
): string[] | undefined {
  const isImport = ts.isImportDeclaration(node);
  const clause = isImport ? node.importClause : node.exportClause;
  if (!clause) return undefined;
  const bindings = ts.isImportClause(clause) ? clause.namedBindings : clause;
  const names =
    ts.isImportClause(clause) && clause.name !== undefined ? ["default"] : [];
  if (!bindings) return names;
  if (!ts.isNamedImports(bindings) && !ts.isNamedExports(bindings)) {
    return undefined;
  }
  return [
    ...names,
    ...bindings.elements.map(
      ({ propertyName, name }) => (propertyName ?? name).text,
    ),
  ];
}

/** One `export ... from` entry. */
export interface ReExport extends TypeMark {
  specifier: string;
  /** The exported name. Null for `export *`. */
  name: string | null;
  /** Its name in the other module. Null for every name. */
  source: string | null;
}

export interface FileExports {
  /** Values and types that the file exports by name. */
  names: Set<string>;
  reExports: ReExport[];
  /** True when the file only exports from other files. */
  isIndex: boolean;
  /**
   * Such as "use client", as the file writes them. A string after other code is
   * no directive. Not set for a file without one.
   */
  directives?: string[];
}

/** Reads what a script file exports, and which files that comes from. */
export function fileExports(content: string, fileName: string): FileExports {
  const ts = loadTs();
  const file = parseSource(ts, content, fileName);
  const names = new Set<string>();
  const reExports: ReExport[] = [];
  const directives: string[] = [];
  let isIndex = true;
  for (const statement of file.statements) {
    if (ts.isExportDeclaration(statement)) {
      const { exportClause: clause, moduleSpecifier: from } = statement;
      const specifier =
        from && ts.isStringLiteralLike(from) ? from.text : undefined;
      const add = (name: string | null, source: string | null) => {
        if (name !== null) names.add(name);
        if (specifier !== undefined)
          reExports.push({
            ...{ specifier, name, source },
            ...typeMark(ts, statement),
          });
      };
      if (!clause) add(null, null);
      else if (ts.isNamespaceExport(clause)) add(clause.name.text, null);
      else {
        for (const { propertyName, name } of clause.elements) {
          add(name.text, (propertyName ?? name).text);
        }
      }
      if (specifier === undefined) isIndex = false;
      continue;
    }
    // A directive such as "use client" is not code.
    if (
      ts.isExpressionStatement(statement) &&
      ts.isStringLiteral(statement.expression)
    ) {
      if (statement === file.statements[directives.length])
        directives.push(statement.expression.getText(file).slice(1, -1));
      continue;
    }
    isIndex = false;
    if (ts.isExportAssignment(statement)) names.add("default");
    const modifiers = ts.canHaveModifiers(statement)
      ? (ts.getModifiers(statement) ?? [])
      : [];
    if (!modifiers.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) {
      continue;
    }
    if (modifiers.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword)) {
      names.add("default");
    } else if (ts.isVariableStatement(statement)) {
      for (const { name } of statement.declarationList.declarations) {
        for (const bound of boundNames(ts, name)) names.add(bound);
      }
    } else if (
      ts.isFunctionDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isEnumDeclaration(statement) ||
      ts.isModuleDeclaration(statement)
    ) {
      if (statement.name) names.add(statement.name.text);
    }
  }
  return {
    ...{ names, reExports, isIndex: isIndex && reExports.length > 0 },
    ...(directives.length > 0 && { directives }),
  };
}

/**
 * Finds the import of the component that a story's meta names. `name` is null
 * for `import * as Card`. Returns null when the meta has no `component`, or when
 * the story declares it itself.
 */
export function storyComponentImport(
  content: string,
  fileName: string,
): { specifier: string; name: string | null } | null {
  const ts = loadTs();
  const file = parseSource(ts, content, fileName);
  const property = findMetaObject(ts, file)?.properties.findLast(
    (entry) =>
      entry.name !== undefined &&
      (ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name)) &&
      entry.name.text === "component",
  );
  if (!property) return null;
  let value: Expression | undefined = ts.isPropertyAssignment(property)
    ? resolveValue(ts, file, property.initializer)
    : ts.isShorthandPropertyAssignment(property)
      ? resolveValue(ts, file, property.name)
      : undefined;
  // `Card.Root` belongs to the import of `Card`.
  while (value && ts.isPropertyAccessExpression(value)) {
    value = value.expression;
  }
  if (!value || !ts.isIdentifier(value)) return null;
  const local = value.text;
  for (const statement of file.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteralLike(statement.moduleSpecifier)
    ) {
      continue;
    }
    const specifier = statement.moduleSpecifier.text;
    const { name, namedBindings } = statement.importClause ?? {};
    if (name?.text === local) return { specifier, name: "default" };
    if (!namedBindings) continue;
    if (ts.isNamespaceImport(namedBindings)) {
      if (namedBindings.name.text === local) return { specifier, name: null };
      continue;
    }
    const found = namedBindings.elements.find(
      (element) => element.name.text === local,
    );
    if (found) {
      return { specifier, name: (found.propertyName ?? found.name).text };
    }
  }
  return null;
}

/** Returns the syntax errors of a TypeScript file. Types are not checked. */
export function syntaxErrors(content: string, fileName: string): string[] {
  const ts = loadTs();
  const { diagnostics = [] } = ts.transpileModule(content, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: {
      jsx: ts.JsxEmit.Preserve,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ESNext,
    },
  });
  return diagnostics.map(({ file, start, messageText }) => {
    const message = ts.flattenDiagnosticMessageText(messageText, " ");
    if (!file || start === undefined) return message;
    return `line ${file.getLineAndCharacterOfPosition(start).line + 1}: ${message}`;
  });
}

export function hasSyntaxErrors(content: string, fileName: string): boolean {
  // The parser already has the errors, and `transpileModule` is slow. Its types
  // leave out this list.
  const found: unknown = Reflect.get(
    parseSource(loadTs(), content, fileName),
    "parseDiagnostics",
  );
  return Array.isArray(found)
    ? found.length > 0
    : syntaxErrors(content, fileName).length > 0;
}

/** Several readers look at one file, one after another. */
let lastParsed: { content: string; fileName: string; file: SourceFile } | null =
  null;

export function parseSource(
  ts: Ts,
  content: string,
  fileName: string,
): SourceFile {
  if (lastParsed?.content === content && lastParsed.fileName === fileName)
    return lastParsed.file;
  const file = ts.createSourceFile(
    fileName,
    content,
    ts.ScriptTarget.Latest,
    true,
    // A `.ts` file may hold `<T>value`, which does not parse as TSX.
    /\.[cm]?ts$/.test(fileName) ? ts.ScriptKind.TS : ts.ScriptKind.TSX,
  );
  lastParsed = { content, fileName, file };
  return file;
}

// Import paths

export { findImportedFile, withoutScriptExtension };

export function toPosixPath(path: string): string {
  return path.replaceAll("\\", "/");
}

/** Relative import path, such as `./button` or `../ui/button`. */
export function relativeSpecifier(fromFolder: string, target: string): string {
  const path = toPosixPath(relative(fromFolder, target));
  return path.startsWith("../") ? path : `./${path}`;
}

export interface ProjectImports {
  /**
   * Absolute path that a specifier in `fromFolder` points to, without adding
   * an extension. Null for an npm package.
   */
  resolve(specifier: string, fromFolder: string): string | null;
  /** Import path for a name in the `ui` or `hooks` folder. */
  specifier(folder: "ui" | "hooks", name: string, fromFolder: string): string;
}

/**
 * Resolves import paths through tsconfig.json and components.json. Null stands
 * for an app without components.json. Without `host` it looks for files on the
 * disk.
 */
export function createProjectImports(
  paths: ResolvedProjectPaths,
  components: Pick<ComponentsConfig, "aliases" | "resolved"> | null,
  host?: FileHost,
): ProjectImports {
  const aliases = components?.aliases ?? {};
  const resolved = components?.resolved;
  const folders = (
    [
      [aliases.ui, paths.ui],
      [aliases.hooks, paths.hooks],
      [aliases.components, paths.components],
    ] as const
  ).filter((entry): entry is [string, string] => entry[0] !== undefined);
  const cache = new Map<string, string[]>();
  const findAliases = createAliasFinder(paths.appDir, host);

  const findTargets = (specifier: string): string[] => {
    const targets = findAliases(specifier);
    if (targets.length > 0) return targets;
    const match = folders.find(([alias]) => specifier.startsWith(`${alias}/`));
    return match ? [join(match[1], specifier.slice(match[0].length + 1))] : [];
  };

  return {
    resolve(specifier, fromFolder) {
      if (/^\.{1,2}(\/|$)/.test(specifier)) {
        return resolve(fromFolder, specifier);
      }
      let targets = cache.get(specifier);
      if (targets === undefined) {
        targets = findTargets(specifier);
        cache.set(specifier, targets);
      }
      // A new file can change which target wins, so the choice is not cached.
      return chooseAliasTarget(targets, host);
    },
    specifier(folder, name, fromFolder) {
      const alias = aliases[folder];
      const target = resolved?.[folder] ?? null;
      // An alias that points to another folder would break the import.
      return alias &&
        (target === null || resolve(paths.appDir, target) === paths[folder])
        ? `${alias}/${name}`
        : relativeSpecifier(fromFolder, join(paths[folder], name));
    },
  };
}
