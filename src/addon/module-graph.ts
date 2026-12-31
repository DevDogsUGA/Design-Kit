/**
 * Asks the module graph of Vite what no text says for sure: which files are in a
 * compiled style sheet, because a setting such as `additionalData` or `loadPaths`
 * can add some, and who imports a script, after every alias, plugin and glob.
 */
import type { Plugin, ViteDevServer } from "vite";

type Graph = ViteDevServer["environments"][string]["moduleGraph"];

/** Each path has forward slashes. */
export interface ModuleGraph {
  /** Gives the graph to the functions. It changes no code and no answer of Vite. */
  plugin: Plugin;
  /**
   * The files behind the sheets at a path. Empty until Vite has compiled one of
   * them.
   */
  filesIn: (path: string) => string[];
  /**
   * The files whose modules import the one at this path. Null when the builder
   * is not Vite. An import that Vite does not follow is not in it.
   */
  importersOf: (path: string) => string[] | null;
}

export function createModuleGraph(): ModuleGraph {
  let graph: Graph | null = null;
  const entriesAt = (path: string) => [
    ...(graph?.getModulesByFile(path) ?? []),
  ];
  return {
    plugin: {
      name: "design-kit:module-graph",
      configureServer({ environments }) {
        graph = environments.client?.moduleGraph ?? null;
      },
    },
    filesIn: (path) =>
      entriesAt(path).flatMap((entry) =>
        [...entry.importedModules].flatMap(({ file }) => file ?? []),
      ),
    importersOf(path) {
      if (!graph) return null;
      const all = entriesAt(path).flatMap((entry) =>
        // A module of a plugin has no file, and its address names none.
        [...entry.importers].map(({ file, url }) => file ?? url),
      );
      return [...new Set(all)];
    },
  };
}
