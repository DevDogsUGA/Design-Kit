/** Finds imports that no builder can follow, because the code computes them. */
import { nodesIn } from "../core/bindings";
import { SCRIPT_FILE } from "../core/imports";
import { loadTs, parseSource } from "../core/stories";

/** Without one of these texts, a file has no such code. */
const CAN_HAVE = /\brequire\b|\bimport\s*(\(|\/\*)/;
/** For Vue, Svelte, Astro and MDX files, where a comment counts too. */
const IN_OTHER_FILES =
  /\brequire\.context\b|\b(import|require)\s*\((?!\s*(["'])[^"']*\2\s*\))/;

/**
 * True for `require.context`, and for an `import()` or a `require()` with a
 * computed path. Vite follows some of those too, such as a template that starts
 * with a folder. This does not say which ones, so all of them count.
 */
export function hasUnfollowedImports(text: string, fileName: string): boolean {
  if (!CAN_HAVE.test(text)) return false;
  if (!SCRIPT_FILE.test(fileName)) return IN_OTHER_FILES.test(text);
  const ts = loadTs();
  for (const node of nodesIn(ts, parseSource(ts, text, fileName))) {
    if (!ts.isCallExpression(node)) continue;
    const { expression: callee, arguments: given } = node;
    const isLoader =
      callee.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(callee) && callee.text === "require");
    if (isLoader && given[0] && !ts.isStringLiteralLike(given[0])) return true;
    if (!ts.isPropertyAccessExpression(callee)) continue;
    const { expression: owner, name } = callee;
    if (
      name.text === "context" &&
      ts.isIdentifier(owner) &&
      owner.text === "require"
    )
      return true;
  }
  return false;
}
