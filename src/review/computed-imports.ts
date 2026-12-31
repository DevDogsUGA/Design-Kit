/** Finds code that loads files whose paths it does not write as a text. */
import { nodesIn } from "../core/bindings";
import { SCRIPT_FILE } from "../core/imports";
import { loadTs, parseSource } from "../core/stories";

/** Without one of these texts, a file has no such code. */
const CAN_HAVE = /\bglob(Eager)?\b|\brequire\b|\bimport\s*(\(|\/\*)/;
/** For Vue, Svelte, Astro and MDX files, where a comment counts too. */
const IN_OTHER_FILES =
  /\b(import\.meta|Astro)\.glob|\brequire\.context\b|\b(import|require)\s*\((?!\s*(["'])[^"']*\3\s*\))/;

/**
 * True for `import.meta.glob`, `require.context`, and an `import()` or a
 * `require()` with a computed path. The reader of imports leaves them out.
 */
export function hasComputedImports(text: string, fileName: string): boolean {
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
    if (/^glob(Eager)?$/.test(name.text) && ts.isMetaProperty(owner))
      return true;
    if (
      name.text === "context" &&
      ts.isIdentifier(owner) &&
      owner.text === "require"
    )
      return true;
  }
  return false;
}
