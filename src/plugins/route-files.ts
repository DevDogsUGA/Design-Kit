/** What the plugins share to read the files of a router. */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type * as TsMorph from "ts-morph";
import { loadTs, parseSource } from "../core/stories";

export type Node = TsMorph.ts.Node;
export type Ts = typeof TsMorph.ts;

export interface RouteFiles {
  ts: Ts;
  /** Relative to the app, with forward slashes, sorted. */
  files: string[];
  read: (file: string) => Node;
}

export function openRouteFiles(appDir: string, folder: string): RouteFiles {
  const ts = loadTs();
  return {
    ts,
    files: listFiles(appDir, folder),
    read: (file) =>
      parseSource(ts, readFileSync(join(appDir, file), "utf8"), file),
  };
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

const REDIRECTS = ["redirect", "permanentRedirect"];

function isRedirectCall(ts: Ts, node: Node | undefined): boolean {
  return (
    node !== undefined &&
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    REDIRECTS.includes(node.expression.text)
  );
}

export function mentionsRedirect(ts: Ts, node: Node): boolean {
  let isFound = false;
  walk(ts, node, (inner) => {
    isFound ||= isRedirectCall(ts, inner);
  });
  return isFound;
}

/** True when the function has nothing to show and no other way to end. */
export function alwaysRedirects(ts: Ts, node: Node): boolean {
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

export function walk(ts: Ts, node: Node, visit: (node: Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(ts, child, visit));
}
