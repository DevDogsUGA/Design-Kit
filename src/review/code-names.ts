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

export interface SetNames {
  /** For an element of the page. */
  onElement: ReadonlySet<string>;
  /**
   * What the file can set on `html` or `body`, or lets other code set. Every
   * component is inside those, so such a name says nothing about one of them.
   */
  onPage: ReadonlySet<string>;
  /**
   * The classes of `onPage` that are no guess. Many a component only stops `body`
   * from scrolling, and its own classes are not on the page.
   */
  onPageForSure: ReadonlySet<string>;
}

/** `document.body`, `document.querySelector("html")` and the like. */
const ONE_PAGE_ELEMENT =
  /\bdocumentElement\b|document\s*\??\.\s*body\b|\b(?:querySelector(?:All)?|getElementsByTagName)(?:<[^>]*>)?\(\s*["'`](?:html|body|:root)["'`]\s*\)/i;
const PAGE_ELEMENT = new RegExp(
  `${ONE_PAGE_ELEMENT.source}|\\bbody\\b[^{}]*\\}\\s*=\\s*\\w*document\\b`,
  "i",
);
const IS_PAGE_ELEMENT = new RegExp(
  `(?:${ONE_PAGE_ELEMENT.source})(?:[\\s)!]|\\[0\\]|as\\s[\\w.]+)*$`,
  "i",
);
const PAGE_TAG = /^(?:html|body)$/i;

/**
 * The names in the strings of a script, and its `data-*` attributes. A word in a
 * comment, in the text of a page or in the path of an import sets nothing.
 */
export function settableNames(content: string, fileName: string): SetNames {
  const ts = loadTs();
  const onElement = new Set<string>();
  const onPage = new Set<string>();
  const onPageForSure = new Set<string>();
  /** The element often has another name, as in `root.classList.add("brand")`. */
  const usesPageElement = PAGE_ELEMENT.test(content);
  const file = parseSource(ts, content, fileName);
  const classesOnPage = usesPageElement ? readPageClasses(ts, file) : () => [];
  let isSure = false;
  /** True after `root.classList.add(theme)`, which can add any name of the file. */
  let isAnySure = false;
  let found = usesPageElement ? onPage : onElement;
  const within = (names: Set<string>, visitAll: () => void) => {
    const before = found;
    found = names;
    visitAll();
    found = before;
  };
  const put = (name: string, names = found, isScript = false) => {
    names.add(name);
    if (names === onPage && (isSure || isScript)) onPageForSure.add(name);
  };
  /** A piece of a longer name is not the name. */
  const add = (
    node: TsMorph.ts.StringLiteralLike | TsMorph.ts.TemplateLiteralLikeNode,
    isJoined: { before: boolean; after: boolean },
  ) => {
    let whole = node.text;
    if (isJoined.before) whole = whole.replace(FIRST_NAME, "");
    if (isJoined.after) whole = whole.replace(LAST_NAME, "");
    // A script in a string, or `attribute="data-theme"` for a theme package.
    const isScript = PAGE_ELEMENT.test(whole);
    const isKey = ts.isPropertyAssignment(node.parent)
      ? node.parent.name === node
      : false;
    // The code has the element, as in `ref.current.setAttribute("data-kind", a)`.
    const isLocal = isKey || isAttributeCall(ts, node.parent);
    for (const [name] of whole.matchAll(SET_NAME)) {
      const isData = name.startsWith("data-") && !isLocal;
      put(name, isScript || isData ? onPage : found, isScript);
    }
  };
  /** `hero` in `clsx({ hero: isWide })`. */
  const addKeys = (node: Node) => {
    if (!ts.isObjectLiteralExpression(node)) return;
    for (const { name } of node.properties)
      if (name && ts.isIdentifier(name)) put(name.text);
  };
  const visit = (node: Node): void => {
    if (ts.isTypeNode(node) || isModulePath(ts, node)) return;
    if (ts.isJsxAttributes(node)) {
      // `<ThemeProvider attribute="class" themes={["ocean"]}>` of a theme package.
      const tag = node.parent.tagName.getText();
      const isTheme =
        /theme/i.test(tag) &&
        node.properties.some((attribute) =>
          /^attribute=\{?["']class["']\}?$/.test(attribute.getText()),
        );
      const isPage = isTheme || PAGE_TAG.test(tag);
      within(isPage ? onPage : onElement, () => {
        for (const attribute of node.properties) {
          isSure =
            isTheme ||
            (isPage &&
              ts.isJsxAttribute(attribute) &&
              /^class(?:Name)?$/.test(attribute.name.getText()));
          visit(attribute);
        }
        isSure = false;
      });
      return;
    }
    for (const value of isSure ? [] : classesOnPage(node)) {
      isAnySure ||= !isPlainText(ts, value);
      isSure = true;
      within(onPage, () => visit(value));
      isSure = false;
    }
    // A handler or a `ref` in an attribute can also set `documentElement`.
    if (usesPageElement && found !== onPage && ts.isFunctionLike(node)) {
      within(onPage, () => ts.forEachChild(node, visit));
      return;
    }
    if (ts.isStringLiteralLike(node)) add(node, sidesOf(ts, node));
    else if (ts.isTemplateHead(node)) add(node, { before: false, after: true });
    else if (ts.isTemplateMiddle(node))
      add(node, { before: true, after: true });
    else if (ts.isTemplateTail(node)) add(node, { before: true, after: false });
    else if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name)) {
      if (node.name.text.startsWith("data-")) put(node.name.text);
    } else if (ts.isCallExpression(node) && isClassHelper(ts, node.expression))
      for (const argument of node.arguments) addKeys(argument);
    else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      ts.isPropertyAccessExpression(node.left.expression) &&
      node.left.expression.name.text === "dataset"
    )
      put(
        `data-${node.left.name.text.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`,
      );
    ts.forEachChild(node, visit);
  };
  visit(file);
  return {
    onElement,
    onPage,
    onPageForSure: isAnySure ? onPage : onPageForSure,
  };
}

/**
 * Gives the values in `document.body.classList.add(a, b)`, `className = a` and
 * `setAttribute("class", a)`, also when `body` has another name there. A name is
 * the page in a whole function when any code of the function makes it that. To
 * tell blocks and loops apart could only lose an edit.
 */
function readPageClasses(
  ts: Ts,
  file: TsMorph.ts.SourceFile,
): (node: Node) => readonly Node[] {
  /** For each function that declares names, and for the file. */
  const declared = new Map<Node, Map<string, boolean>>();
  const declare = (scope: Node, name: string, isPageElement: boolean) => {
    const names = declared.get(scope) ?? new Map<string, boolean>();
    declared.set(scope, names.set(name, isPageElement || !!names.get(name)));
  };
  const functionOf = (node: Node): Node => {
    let scope = node.parent;
    while (!ts.isFunctionLike(scope) && !ts.isSourceFile(scope))
      scope = scope.parent;
    return scope;
  };
  const scopeOf = (name: TsMorph.ts.Identifier): Node => {
    let scope = functionOf(name);
    while (!ts.isSourceFile(scope) && !declared.get(scope)?.has(name.text))
      scope = functionOf(scope);
    return scope;
  };
  const isPage = (node: Node): boolean =>
    ts.isIdentifier(node)
      ? !!declared.get(scopeOf(node))?.get(node.text)
      : IS_PAGE_ELEMENT.test(node.getText());
  const learn = (node: Node): void => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      const { name, initializer } = node;
      const scope = functionOf(node);
      if (ts.isIdentifier(name))
        declare(scope, name.text, !!initializer && isPage(initializer));
      else {
        const isDocument =
          !!initializer && /\bdocument$/i.test(initializer.getText());
        for (const element of name.elements)
          if (ts.isBindingElement(element) && ts.isIdentifier(element.name))
            declare(
              scope,
              element.name.text,
              isDocument &&
                /^(?:documentElement|body)$/.test(
                  (element.propertyName ?? element.name).getText(),
                ),
            );
      }
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left) &&
      isPage(node.right)
    )
      declare(scopeOf(node.left), node.left.text, true);
    ts.forEachChild(node, learn);
  };
  learn(file);
  return (node) => {
    if (
      ts.isBinaryExpression(node) &&
      ts.isPropertyAccessExpression(node.left) &&
      /^\+?=$/.test(node.operatorToken.getText())
    ) {
      const { name, expression } = node.left;
      const target =
        name.text === "className"
          ? expression
          : name.text === "value" &&
              ts.isPropertyAccessExpression(expression) &&
              expression.name.text === "classList"
            ? expression.expression
            : null;
      return target && isPage(target) ? [node.right] : [];
    }
    if (
      !ts.isCallExpression(node) ||
      !ts.isPropertyAccessExpression(node.expression)
    )
      return [];
    const { expression: target, name } = node.expression;
    const [first, ...rest] = node.arguments;
    if (name.text === "setAttribute")
      return first &&
        ts.isStringLiteralLike(first) &&
        first.text === "class" &&
        isPage(target)
        ? rest
        : [];
    if (
      !first ||
      !ts.isPropertyAccessExpression(target) ||
      target.name.text !== "classList" ||
      !isPage(target.expression)
    )
      return [];
    if (name.text === "add") return node.arguments;
    if (name.text === "replace") return rest;
    return name.text === "toggle" ? [first] : [];
  };
}

/** True for `"a"` and `isDark ? "a" : "b"`, where every value is in the code. */
const isPlainText = (ts: Ts, node: Node): boolean =>
  ts.isParenthesizedExpression(node)
    ? isPlainText(ts, node.expression)
    : ts.isConditionalExpression(node)
      ? isPlainText(ts, node.whenTrue) && isPlainText(ts, node.whenFalse)
      : ts.isStringLiteralLike(node);

/** `a.setAttribute(…)`, `a.getAttribute(…)` and the like. */
const isAttributeCall = (ts: Ts, node: Node): boolean =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  /^(?:get|set|has|remove|toggle)Attribute$/.test(node.expression.name.text);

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
