/** Finds the style sheets that make up the theme, and splits each one. */
import { STYLE_FILE, withoutQuery } from "../core/imports";
import type { PackageImport } from "./package-names";
import type { MissingFile } from "./repository";
import {
  type OpenFiles,
  type Problem,
  replaceSpecifiers,
  type SourceFiles,
  type Target,
} from "./source-files";
import { splitTheme, type ThemePart } from "./theme-parts";
import type { ThemeSheet } from "./theme-trace";

export interface ThemeSheets {
  sheets: ThemeSheet[];
  /** Packages in node_modules that the theme loads. */
  packages: PackageImport[];
  missing: MissingFile[];
  /** Packages whose built files the theme loads. Only in a commit. */
  built: Extract<Target, { kind: "built" }>[];
  problems: Problem[];
  /**
   * True when Tailwind searches a package for classes. A class there can read
   * any token without its full name.
   */
  isPackageSearched: boolean;
}

export interface ThemeSheetReader {
  /** Without a sheet when no approval covers the theme. */
  read: (theme: string, files: OpenFiles) => ThemeSheets;
}

export function createThemeSheetReader({
  pathInHash,
}: Pick<SourceFiles, "pathInHash">): ThemeSheetReader {
  const cache = new Map<string, { text: string; parts: ThemePart[] }>();

  function split(file: string, text: string): ThemePart[] {
    let known = cache.get(file);
    if (known?.text !== text) {
      known = { text, parts: splitTheme(text) };
      cache.set(file, known);
    }
    return known.parts;
  }

  return {
    read(theme, { load, resolveAll, resolvePath }) {
      const result: ThemeSheets = {
        sheets: [],
        packages: [],
        missing: [],
        built: [],
        problems: [],
        isPackageSearched: false,
      };
      const note = (target: Target) => {
        if (target.kind === "built") result.built.push(target);
        if ("problem" in target && target.problem)
          result.problems.push(target.problem);
      };
      const start = resolvePath(theme);
      note(start);
      const queue = new Set(start.kind === "file" ? [start.file] : []);
      for (const file of queue) {
        const { css, imports = [] } = load(file) ?? {};
        if (typeof css !== "string") continue;
        const targets = new Map<string, string[]>();
        /**
         * The path of a file as an approval has it. A promotion that changes
         * the path in the theme then changes no hash.
         */
        const text = replaceSpecifiers(css, imports, (specifier) => {
          const { text: path, isSearched } = specifier;
          const all = resolveAll(path, file);
          if (isSearched) result.isPackageSearched ||= isInPackage(path);
          for (const target of isSearched ? [] : all) {
            note(target);
            if (target.kind === "missing") result.missing.push(target.missing);
            else if (target.kind === "package")
              result.packages.push({
                path: target.chosen?.path ?? withoutQuery(path),
                from: target.chosen?.by ?? file,
                loader: "css",
              });
          }
          const found = all.flatMap((target) =>
            target.kind === "file" ? [target.file] : [],
          );
          // Settings can give an alias another package, and the sheet stays.
          const chosen = all.flatMap((target) =>
            "chosen" in target && target.chosen ? [target.chosen.path] : [],
          );
          if (found.length + chosen.length === 0) return path;
          const query = path.slice(withoutQuery(path).length);
          const names = [...found.map(pathInHash), ...chosen];
          const key = quotable(names.join("|")) + query;
          if (!isSearched) targets.set(key, found);
          return key;
        });
        const parts = split(file, text);
        const filesOf = (part: ThemePart) =>
          part.paths.flatMap((path) => targets.get(path) ?? []);
        result.sheets.push({ file, parts, filesOf });
        for (const part of parts) {
          if (!part.isImport) continue;
          for (const target of filesOf(part))
            if (STYLE_FILE.test(target)) queue.add(target);
        }
      }
      return result;
    },
  };
}

const isInPackage = (path: string) => /(^|\/)node_modules(\/|$)/.test(path);

/** `url()` may have no quotes around the path. */
const quotable = (path: string): string =>
  encodeURI(path).replace(
    /['()]/g,
    (character) => `%${character.charCodeAt(0).toString(16)}`,
  );
