/**
 * Reads which files Vite has compiled into a style sheet. Some of them stand in
 * no sheet, because a setting such as `additionalData` or `loadPaths` adds them.
 */
import type { Plugin, ViteDevServer } from "vite";

type Graph = ViteDevServer["environments"][string]["moduleGraph"];

export interface SheetGraph {
  /** Gives the graph to `filesIn`. It changes no code and no answer of Vite. */
  plugin: Plugin;
  /**
   * The files behind the sheets at a path, which has forward slashes. Empty until
   * Vite has compiled one of them.
   */
  filesIn: (path: string) => string[];
}

export function createSheetGraph(): SheetGraph {
  let graph: Graph | null = null;
  return {
    plugin: {
      name: "design-kit:sheet-graph",
      configureServer({ environments }) {
        graph = environments.client?.moduleGraph ?? null;
      },
    },
    filesIn: (path) =>
      [...(graph?.getModulesByFile(path) ?? [])].flatMap((entry) =>
        [...entry.importedModules].flatMap(({ file }) => file ?? []),
      ),
  };
}
