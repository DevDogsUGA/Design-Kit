/** The pages of the app, from the files of its router. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type * as TsMorph from "ts-morph";
import type { DesignKitConfig } from "../core/config";
import { loadTs, parseSource } from "../core/stories";
import type { SitePage } from "./site";

type Node = TsMorph.ts.Node;
type Ts = typeof TsMorph.ts;

export interface PageFiles extends Pick<
  SitePage,
  "route" | "ignoresCase" | "name" | "file" | "path"
> {
  /** The page's file, then the layouts around it, from the inner one outward. */
  files: string[];
}

type Config = Pick<DesignKitConfig, "framework" | "paths" | "review">;

/** Sorted by route. Beside each other, the one that the router prefers is first. */
export function readPages(appDir: string, config: Config): PageFiles[] {
  const folder = config.paths.routes.replace(/^\.\//, "").replace(/\/+$/, "");
  const files = listFiles(appDir, folder);
  const ts = loadTs();
  const read = (file: string) =>
    parseSource(ts, readFileSync(join(appDir, file), "utf8"), file);
  const found =
    config.framework === "vite"
      ? readFileRoutes(ts, files, read)
      : readAppFolder(ts, files, folder, read);
  return found
    .map(({ route, files }) => ({
      route,
      // TanStack Router does, and vinext does not.
      ...(config.framework === "vite" && { ignoresCase: true }),
      name: nameOf(route),
      file: files[0],
      path: config.review?.pages?.[route] ?? pathWithoutParameters(route),
      files,
    }))
    .sort((a, b) => compareRoutes(a.route, b.route));
}

interface Found {
  route: string;
  files: [string, ...string[]];
}

function listFiles(appDir: string, folder: string): string[] {
  try {
    return readdirSync(join(appDir, folder), {
      recursive: true,
      withFileTypes: true,
    })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) =>
        path.slice(join(appDir).length).replaceAll("\\", "/").slice(1),
      )
      .sort();
  } catch {
    // The app has no such folder yet.
    return [];
  }
}

// ---- Routes

const segmentsOf = (route: string) => route.split("/").filter(Boolean);

/** TanStack Router writes `$id`, `{$id}.txt` and `$`. vinext writes `[id]`. */
const isParameter = (segment: string) => /\$|^\[.*\]$/.test(segment);
/** `{-$lang}` in TanStack Router, and `[[...path]]` in vinext. */
const isOptional = (segment: string) =>
  /^\{-\$.*\}$|^\[\[.*\]\]$/.test(segment);

/** Both routers prefer a fixed name, and take a catch-all route last. */
function rankOf(segment: string): number {
  if (!isParameter(segment)) return 0;
  if (/^\[\[\.{3}/.test(segment)) return 5;
  if (/^\{?\$\}?$|^\[\.{3}/.test(segment)) return 4;
  if (isOptional(segment)) return 3;
  // Fixed text around the parameter, such as `{$id}.txt`.
  return /^\$|^\[|^\{\$[^}]*\}$/.test(segment) ? 2 : 1;
}

function pathWithoutParameters(route: string): string | null {
  const segments = segmentsOf(route).filter((segment) => !isOptional(segment));
  if (segments.some(isParameter)) return null;
  return `/${segments.map(encodeURIComponent).join("/")}`;
}

function nameOf(route: string): string {
  const last = segmentsOf(route).at(-1);
  if (last === undefined) return "Home";
  if (isParameter(last)) return last;
  const words = last.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function compareRoutes(a: string, b: string): number {
  const [first, second] = [segmentsOf(a), segmentsOf(b)];
  for (const [index, segment] of first.entries()) {
    const other = second[index];
    if (other === undefined) return 1;
    if (segment === other) continue;
    const order = rankOf(segment) - rankOf(other);
    return order || segment.localeCompare(other, "en");
  }
  return first.length - second.length;
}

// ---- TanStack Router

/**
 * Its plugin writes the id of each route into the file, so nothing here has to
 * know how the names of files and folders make an id.
 */
function readFileRoutes(
  ts: Ts,
  files: readonly string[],
  read: (file: string) => Node,
): Found[] {
  const root = files.filter((file) => /\/__root\.[jt]sx?$/.test(file));
  const byId = new Map<string, RouteFile[]>();
  for (const file of files) {
    // The router ignores a name that starts with "-".
    if (!/\.[jt]sx?$/.test(file) || file.includes("/-")) continue;
    const route = readRouteFile(ts, read(file), file);
    if (route) byId.set(route.id, [...(byId.get(route.id) ?? []), route]);
  }
  const pages = new Map<string, Found & { id: string }>();
  // The index page of a folder sorts after the layout, and replaces it.
  for (const id of [...byId.keys()].sort()) {
    // The first file is the one that shows the page.
    const own = (byId.get(id) ?? []).sort(
      (a, b) =>
        Number(b.hasComponent) - Number(a.hasComponent) ||
        Number(a.isLazy) - Number(b.isLazy),
    );
    const [first, ...others] = own.map(({ file }) => file);
    const last = id.split("/").at(-1) ?? "";
    if (!first || isPathless(last)) continue;
    const route = `/${segmentsOf(id)
      .filter((segment) => !isPathless(segment))
      .map((segment) => segment.replace(/(?<=.)_$/, ""))
      .join("/")}`;
    if (!isPage(own)) {
      // An index that redirects leaves its layout without a page of its own.
      if (last === "" && pages.get(route)?.id === id.slice(0, -1))
        pages.delete(route);
      continue;
    }
    const layouts = [...byId.keys()]
      .filter((other) => other !== id && isInside(id, other))
      .sort((a, b) => b.length - a.length)
      .flatMap((other) => (byId.get(other) ?? []).map(({ file }) => file));
    pages.set(route, {
      id,
      route,
      files: [first, ...others, ...layouts, ...root],
    });
  }
  return [...pages.values()];
}

/** `_layout` and `(group)` are not in the address. */
const isPathless = (segment: string) => /^_|^\(.*\)$/.test(segment);
const isInside = (id: string, layout: string) =>
  !layout.endsWith("/") && id.startsWith(`${layout}/`);

interface RouteFile {
  id: string;
  file: string;
  isLazy: boolean;
  hasComponent: boolean;
  hasServer: boolean;
  /** Certain also counts when the route has a component. */
  redirects: "always" | "sometimes" | "never";
}

function isPage(files: readonly RouteFile[]): boolean {
  if (files.some(({ redirects }) => redirects === "always")) return false;
  if (files.some(({ hasComponent }) => hasComponent)) return true;
  return !files.some(
    ({ hasServer, redirects }) => hasServer || redirects === "sometimes",
  );
}

function readRouteFile(ts: Ts, source: Node, file: string): RouteFile | null {
  let found: RouteFile | null = null;
  walk(ts, source, (node) => {
    // createFileRoute("/events/$id")({ component: Page })
    if (found || !ts.isCallExpression(node)) return;
    const { expression } = node;
    const [id] = node.arguments;
    if (!ts.isIdentifier(expression) || !id || !ts.isStringLiteralLike(id))
      return;
    const isLazy = expression.text === "createLazyFileRoute";
    if (!isLazy && expression.text !== "createFileRoute") return;
    const call = node.parent;
    const options =
      ts.isCallExpression(call) && call.expression === node
        ? call.arguments[0]
        : undefined;
    const base = { id: id.text, file, isLazy };
    if (!options || !ts.isObjectLiteralExpression(options)) {
      found = {
        ...base,
        ...{ hasComponent: true, hasServer: false, redirects: "never" },
      };
      return;
    }
    const option = (name: string) =>
      options.properties.find(
        (property) =>
          property.name !== undefined &&
          (ts.isIdentifier(property.name) ||
            ts.isStringLiteral(property.name)) &&
          property.name.text === name,
      );
    const loaders = [option("beforeLoad"), option("loader")].filter(
      (value) => value !== undefined,
    );
    found = {
      ...base,
      hasComponent: option("component") !== undefined,
      hasServer: option("server") !== undefined,
      redirects: loaders.some((loader) => alwaysRedirects(ts, loader))
        ? "always"
        : loaders.some((loader) => mentionsRedirect(ts, loader))
          ? "sometimes"
          : "never",
    };
  });
  return found;
}

// ---- vinext

const PAGE_FILE = /^page\.([jt]sx?|mdx?)$/;
const LAYOUT_FILE = /^(layout|template)\.([jt]sx?|mdx?)$/;
/** `(.)photo` shows another route inside this one. */
const INTERCEPTS = /^\(\.{1,3}\)/;

function readAppFolder(
  ts: Ts,
  files: readonly string[],
  folder: string,
  read: (file: string) => Node,
): Found[] {
  const inFolder = (path: string, pattern: RegExp) =>
    files.filter(
      (file) =>
        file.startsWith(`${path}/`) &&
        pattern.test(file.slice(path.length + 1)),
    );
  return files.flatMap((file): Found[] => {
    const parts = file.slice(folder.length + 1).split("/");
    const name = parts.pop() ?? "";
    if (!PAGE_FILE.test(name)) return [];
    // A private folder, a slot of a layout, or a page inside another page.
    if (parts.some((part) => /^[_@]/.test(part) || INTERCEPTS.test(part)))
      return [];
    if (isRedirectPage(ts, read(file))) return [];
    const layouts = [parts.length, ...parts.keys()]
      .sort((a, b) => b - a)
      .flatMap((depth) =>
        inFolder([folder, ...parts.slice(0, depth)].join("/"), LAYOUT_FILE),
      );
    const route = `/${parts.filter((part) => !/^\(.*\)$/.test(part)).join("/")}`;
    return [{ route, files: [file, ...layouts] }];
  });
}

function isRedirectPage(ts: Ts, source: Node): boolean {
  let page: Node | null = null;
  const named = new Map<string, Node>();
  ts.forEachChild(source, (node) => {
    if (ts.isFunctionDeclaration(node)) {
      if (node.name) named.set(node.name.text, node);
      const flags = ts.getCombinedModifierFlags(node);
      if (flags & ts.ModifierFlags.Default) page = node;
    }
    if (ts.isVariableStatement(node))
      for (const { name, initializer } of node.declarationList.declarations)
        if (ts.isIdentifier(name) && initializer)
          named.set(name.text, initializer);
    if (ts.isExportAssignment(node))
      page = ts.isIdentifier(node.expression)
        ? (named.get(node.expression.text) ?? null)
        : node.expression;
  });
  return page !== null && alwaysRedirects(ts, page);
}

// ---- Redirects

const REDIRECTS = ["redirect", "permanentRedirect"];

function isRedirectCall(ts: Ts, node: Node | undefined): boolean {
  return (
    node !== undefined &&
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    REDIRECTS.includes(node.expression.text)
  );
}

function mentionsRedirect(ts: Ts, node: Node): boolean {
  let isFound = false;
  walk(ts, node, (inner) => {
    isFound ||= isRedirectCall(ts, inner);
  });
  return isFound;
}

/** True when the function has nothing to show and no other way to end. */
function alwaysRedirects(ts: Ts, node: Node): boolean {
  const run = ts.isPropertyAssignment(node) ? node.initializer : node;
  if (
    !ts.isArrowFunction(run) &&
    !ts.isFunctionExpression(run) &&
    !ts.isFunctionDeclaration(run) &&
    !ts.isMethodDeclaration(run)
  )
    return false;
  const { body } = run;
  if (!body) return false;
  if (!ts.isBlock(body)) return isRedirectCall(ts, body);
  const end = body.statements.findIndex(
    (statement) =>
      (ts.isExpressionStatement(statement) ||
        ts.isThrowStatement(statement) ||
        ts.isReturnStatement(statement)) &&
      isRedirectCall(ts, statement.expression),
  );
  if (end === -1) return false;
  let canReturn = false;
  for (const statement of body.statements.slice(0, end))
    walk(ts, statement, (inner) => {
      canReturn ||= ts.isReturnStatement(inner);
    });
  return !canReturn;
}

function walk(ts: Ts, node: Node, visit: (node: Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(ts, child, visit));
}
