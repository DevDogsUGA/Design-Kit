/**
 * Asks the module graph of Vite what no text says for sure: which files are in a
 * compiled style sheet, because a setting such as `additionalData` or `loadPaths`
 * can add some, and who imports a script, after every alias, plugin and glob.
 * The finished code of a module also says which names it takes.
 */
import type { Plugin, ViteDevServer } from "vite";
import { isRecord } from "../review/values";
import { cleanAddress } from "./preview-files";

type Graph = ViteDevServer["environments"][string]["moduleGraph"];
type Module = NonNullable<ReturnType<Graph["getModuleById"]>>;
/** By clean address. Null when the module can use every name. */
type Uses = Map<string, Set<string> | null>;

export interface Importers {
  /** Each path has forward slashes. */
  files: string[];
  /**
   * By importer, the names that it takes. An importer that can use every name, or
   * whose code nobody can read, is not in it.
   */
  names: Record<string, string[]>;
}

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
  importersOf: (path: string) => Importers | null;
}

export function createModuleGraph(): ModuleGraph {
  let graph: Graph | null = null;
  let parse: ((code: string) => unknown) | null = null;
  let base = "/";
  /**
   * The last finished code of each module. Vite drops the code when a file behind
   * the module changes, and the pages still have it then.
   */
  const read = new WeakMap<Module, { code: string; uses: Uses | null }>();
  const entriesAt = (path: string) => [
    ...(graph?.getModulesByFile(path) ?? []),
  ];

  function usesOf(module: Module): Uses | null {
    const code = module.transformResult?.code;
    const known = read.get(module);
    if (code === undefined || known?.code === code) return known?.uses ?? null;
    let uses: Uses | null = null;
    try {
      uses = parse && readUses(parse(code), base);
    } catch {
      // Then nobody knows its names, and each file behind it counts.
    }
    read.set(module, { code, uses });
    return uses;
  }

  return {
    plugin: {
      name: "design-kit:module-graph",
      configResolved(config) {
        base = config.base;
      },
      configureServer({ environments }) {
        graph = environments.client?.moduleGraph ?? null;
      },
      buildStart() {
        parse = (code) => this.parse(code);
      },
    },
    filesIn: (path) =>
      entriesAt(path).flatMap((entry) =>
        [...entry.importedModules].flatMap(({ file }) => file ?? []),
      ),
    importersOf(path) {
      if (!graph) return null;
      const found = new Map<string, Set<string> | null>();
      for (const entry of entriesAt(path))
        for (const importer of entry.importers) {
          // A module of a plugin has no file, and its address names none.
          const file = importer.file ?? importer.url;
          const names = usesOf(importer)?.get(cleanAddress(entry.url)) ?? null;
          found.set(file, together(found.get(file), names));
        }
      return {
        files: [...found.keys()],
        names: Object.fromEntries(
          [...found].flatMap(([file, names]) =>
            names ? [[file, [...names]]] : [],
          ),
        ),
      };
    },
  };
}

/** Null is every name. `before` is missing for the first list. */
const together = (
  before: Set<string> | null | undefined,
  names: Set<string> | null,
): Set<string> | null =>
  before === null || names === null
    ? null
    : new Set([...(before ?? []), ...names]);

const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];

/** What the finished code of a module takes from each address. */
function readUses(program: unknown, base: string): Uses {
  const uses: Uses = new Map();
  const add = (source: unknown, names: Set<string> | null) => {
    if (!isRecord(source) || typeof source.value !== "string") return;
    const { value } = source;
    const address = cleanAddress(
      base.startsWith("/") && value.startsWith(base)
        ? `/${value.slice(base.length)}`
        : value,
    );
    uses.set(address, together(uses.get(address), names));
  };
  const nameOf = (node: unknown): string | null => {
    if (!isRecord(node)) return null;
    const name = node.type === "Literal" ? node.value : node.name;
    return typeof name === "string" ? name : null;
  };
  /** Null for `* as all`, and for a form that this does not know. */
  const nameIn = (specifier: unknown): string | null => {
    if (!isRecord(specifier)) return null;
    switch (specifier.type) {
      case "ImportDefaultSpecifier":
        return "default";
      case "ImportSpecifier":
        return nameOf(specifier.imported);
      case "ExportSpecifier":
        return nameOf(specifier.local);
      default:
        return null;
    }
  };
  const open: unknown[] = [program];
  for (let node = open.pop(); node !== undefined; node = open.pop()) {
    if (Array.isArray(node)) {
      open.push(...node.filter(Boolean));
      continue;
    }
    if (!isRecord(node)) continue;
    switch (node.type) {
      case "ImportDeclaration":
      case "ExportNamedDeclaration": {
        const names = listOf(node.specifiers).map(nameIn);
        const known = names.filter((name) => name !== null);
        add(node.source, known.length < names.length ? null : new Set(known));
        break;
      }
      case "ExportAllDeclaration":
      case "ImportExpression":
        add(node.source, null);
        break;
      default:
    }
    for (const value of Object.values(node))
      if (typeof value === "object" && value !== null) open.push(value);
  }
  return uses;
}
