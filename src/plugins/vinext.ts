/** vinext, which has the app folder of Next.js. */
import { listPackages } from "../core/paths";
import {
  alwaysRedirects,
  type Node,
  openRouteFiles,
  type Ts,
} from "./route-files";
import type { FoundPage, FrameworkPlugin } from "./types";

export const vinextPlugin: FrameworkPlugin = {
  name: "vinext",
  detect: (appDir) => "vinext" in listPackages(appDir),
  routes: "src/app",
  rsc: true,
  pages: {
    ignoresCase: false,
    read(appDir, folder) {
      const { ts, files, read } = openRouteFiles(appDir, folder);
      return readAppFolder(ts, files, folder, read);
    },
  },
  check({ file, text }) {
    if (/\bcreateStorybook(Main|ViteConfig)\b/.test(text)) return null;
    return {
      id: "storybook.vinext-filter",
      severity: "error",
      message:
        "Storybook cannot build with the vinext plugins. Use createStorybookMain or createStorybookViteConfig from @devdogsuga/design-kit/storybook.",
      file: file ?? ".storybook/main.ts",
    };
  },
};

const PAGE_FILE = /^page\.([jt]sx?|mdx?)$/;
const LAYOUT_FILE = /^(layout|template)\.([jt]sx?|mdx?)$/;
/** `(.)photo` shows another route inside this one. */
const INTERCEPTS = /^\(\.{1,3}\)/;

function readAppFolder(
  ts: Ts,
  files: readonly string[],
  folder: string,
  read: (file: string) => Node,
): FoundPage[] {
  const inFolder = (path: string, pattern: RegExp) =>
    files.filter(
      (file) =>
        file.startsWith(`${path}/`) &&
        pattern.test(file.slice(path.length + 1)),
    );
  return files.flatMap((file): FoundPage[] => {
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
