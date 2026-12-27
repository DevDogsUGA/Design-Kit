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

/**
 * Code that changes the class or an attribute of any element, or that has `html`
 * or `body` and may give it to other code.
 */
const CHANGES_PAGE = new RegExp(
  [
    /\bclassList\b|\b(?:add|toggle)Class\b|["'`]className["'`]\s*\]/,
    /\.\s*className\s*(?:\+|\|\||\?\?|&&)?=(?!=)/,
    /\b(?:set|toggle)Attribute(?:NS|Node)?\b|\bdataset\s*,/,
    /\bdataset\s*(?:\??\.\s*\w+|\[[^\]]{0,100}\])\s*(?:\+|\|\||\?\?|&&)?=(?!=)/,
    /\bdocumentElement\b|[dD]oc(?:ument)?(?:\([^()]{0,100}\))?\s*[?!]?\.\s*body\b/,
    /\b(?:querySelector(?:All)?|getElementsByTagName)(?:<[^>]{0,200}>)?\(\s*["'`](?:html|body|:root)\b/,
    /\b(?:html|body)(?:Attributes|Attrs|Props)\b/,
  ]
    .map(({ source }) => source)
    .join("|"),
);
const PAGE_TAG = /^(?:html|body)$/i;
const PAGE_PROPERTY = /^(?:documentElement|body)$/;
/** Also `body:not(.dark)`, and not `body > p`. */
const PAGE_QUERY = /^(?:html|body|:root)(?![\w-])[^\s>+~]*$/i;
const FINDS_ELEMENT =
  /^(?:querySelector(?:All)?|getElementsByTagName|closest)$/;
/** `=`, and what sets a value only sometimes. */
const SETS = /^(?:\+|\|\||\?\?|&&)?=$/;

/**
 * The names in the strings of a script, and its `data-*` attributes. A word in a
 * comment, in the text of a page or in the path of an import sets nothing.
 */
export function settableNames(content: string, fileName: string): SetNames {
  const ts = loadTs();
  const onElement = new Set<string>();
  const onPage = new Set<string>();
  const onPageForSure = new Set<string>();
  const file = parseSource(ts, content, fileName);
  const classesOnPage = /\b(?:documentElement|body|html|root)\b/i.test(content)
    ? readPageClasses(ts, file)
    : () => [];
  /**
   * Code can reach `body` in too many ways to list. So any code that changes an
   * element may change the page, and only the names in markup are for sure not.
   */
  const usesPageElement = CHANGES_PAGE.test(content);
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
  const put = (name: string, names = found) => {
    names.add(name);
    if (names === onPage && isSure) onPageForSure.add(name);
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
    const isScript = CHANGES_PAGE.test(whole);
    const isLocal =
      isAttributeRead(ts, node.parent) ||
      (ts.isPropertyAssignment(node.parent) && node.parent.name === node);
    for (const [name] of whole.matchAll(SET_NAME)) {
      const isData = name.startsWith("data-") && !isLocal;
      put(name, isScript || isData ? onPage : found);
    }
    if (isScript)
      for (const name of settableNames(whole, "script.js").onPageForSure)
        onPageForSure.add(name);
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
        // The import can give the provider another name.
        /theme/i.test(content) &&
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
    // A handler or a `ref` in an attribute is code too.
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
      SETS.test(node.operatorToken.getText()) &&
      (ts.isPropertyAccessExpression(node.left) ||
        ts.isElementAccessExpression(node.left)) &&
      ts.isPropertyAccessExpression(node.left.expression) &&
      node.left.expression.name.text === "dataset"
    ) {
      const { left } = node;
      const key = ts.isPropertyAccessExpression(left)
        ? left.name
        : left.argumentExpression;
      if (ts.isIdentifier(key) || ts.isStringLiteralLike(key))
        put(
          `data-${key.text.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`,
        );
    }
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
 * `setAttribute("class", a)`, also when `body` has another name there. When any
 * code of the file gives a name to `body`, the name stands for it in the whole
 * file. To tell functions and blocks apart could only lose an edit.
 *
 * It does not find every way to `body`. It is only for a class that a component
 * names too, where 0.5.0-rc.2 opened no other component at all.
 */
function readPageClasses(
  ts: Ts,
  file: TsMorph.ts.SourceFile,
): (node: Node) => readonly Node[] {
  const elements = new Set<string>();
  const classLists = new Set<string>();
  /** True when one of the values that the code can give passes. */
  const some = (node: Node, test: (value: Node) => boolean): boolean => {
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isNonNullExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isElementAccessExpression(node)
    )
      return some(node.expression, test);
    if (ts.isConditionalExpression(node))
      return some(node.whenTrue, test) || some(node.whenFalse, test);
    if (ts.isBinaryExpression(node))
      return some(node.left, test) || some(node.right, test);
    return test(node);
  };
  /** Any `body` counts, because only one of a document has classes. */
  const isPage = (node: Node): boolean =>
    some(node, (value) => {
      if (ts.isIdentifier(value)) return elements.has(value.text);
      if (ts.isPropertyAccessExpression(value))
        return (
          PAGE_PROPERTY.test(value.name.text) ||
          (value.name.text === "current" && isPage(value.expression))
        );
      if (!ts.isCallExpression(value)) return false;
      const { expression, arguments: values } = value;
      return (
        ts.isPropertyAccessExpression(expression) &&
        FINDS_ELEMENT.test(expression.name.text) &&
        !!values[0] &&
        ts.isStringLiteralLike(values[0]) &&
        PAGE_QUERY.test(values[0].text.trim())
      );
    });
  const isClassList = (node: Node): boolean =>
    some(node, (value) =>
      ts.isIdentifier(value)
        ? classLists.has(value.text)
        : ts.isPropertyAccessExpression(value) &&
          value.name.text === "classList" &&
          isPage(value.expression),
    );
  const learnName = (name: string, value: Node) => {
    if (isPage(value)) elements.add(name);
    if (isClassList(value)) classLists.add(name);
  };
  /** The names in `{ body: root } = document` and `{ classList } = body`. */
  const learnPattern = (pattern: Node, isOfPage: boolean): void => {
    if (ts.isArrayBindingPattern(pattern) && isOfPage)
      for (const element of pattern.elements)
        if (ts.isBindingElement(element)) elements.add(element.name.getText());
    if (!ts.isObjectBindingPattern(pattern)) return;
    for (const { propertyName, name } of pattern.elements) {
      const from = (propertyName ?? name).getText();
      const isElement = PAGE_PROPERTY.test(from);
      if (!ts.isIdentifier(name)) learnPattern(name, isElement);
      else if (isElement) elements.add(name.text);
      else if (isOfPage && from === "classList") classLists.add(name.text);
    }
  };
  const learn = (node: Node): void => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      const { name, initializer } = node;
      if (!ts.isIdentifier(name))
        learnPattern(name, !!initializer && isPage(initializer));
      else if (initializer) learnName(name.text, initializer);
    } else if (
      ts.isBinaryExpression(node) &&
      ts.isIdentifier(node.left) &&
      SETS.test(node.operatorToken.getText())
    )
      learnName(node.left.text, node.right);
    else if (
      ts.isJsxAttribute(node) &&
      node.name.getText() === "ref" &&
      PAGE_TAG.test(node.parent.parent.tagName.getText()) &&
      node.initializer &&
      ts.isJsxExpression(node.initializer) &&
      node.initializer.expression
    )
      elements.add(node.initializer.expression.getText());
    ts.forEachChild(node, learn);
  };
  // One name can come from another that the file sets further down.
  for (let count = -1; count < elements.size + classLists.size;) {
    count = elements.size + classLists.size;
    learn(file);
  }
  return (node) => {
    if (
      ts.isBinaryExpression(node) &&
      ts.isPropertyAccessExpression(node.left) &&
      SETS.test(node.operatorToken.getText())
    ) {
      const { name, expression } = node.left;
      const isClass =
        (name.text === "className" && isPage(expression)) ||
        (name.text === "value" && isClassList(expression));
      return isClass ? [node.right] : [];
    }
    if (!ts.isCallExpression(node)) return [];
    // `classList[isOn ? "add" : "remove"]("a")`.
    if (ts.isElementAccessExpression(node.expression))
      return isClassList(node.expression.expression) ? node.arguments : [];
    if (!ts.isPropertyAccessExpression(node.expression)) return [];
    const { expression: target, name } = node.expression;
    const [first, ...rest] = node.arguments;
    if (name.text === "setAttribute")
      return first &&
        ts.isStringLiteralLike(first) &&
        first.text === "class" &&
        isPage(target)
        ? rest
        : [];
    if (!first || !isClassList(target)) return [];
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

/** `a.getAttribute(…)` and the like. */
const isAttributeRead = (ts: Ts, node: Node): boolean =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  /^(?:get|has|remove)Attribute$/.test(node.expression.name.text);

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
