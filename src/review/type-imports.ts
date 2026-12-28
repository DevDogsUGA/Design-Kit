/**
 * Says whether a build keeps the import of a type. `import type` never stays.
 * `import { type T } from "./a"` stays as `import "./a"` with the setting
 * `verbatimModuleSyntax`, and then the file runs.
 */
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type FileHost, readConfigFile } from "../core/paths";
import { loadTs } from "../core/stories";
import { isInside } from "./commit-files";

export interface TypeSettings {
  /** True when `import { type T }` and `export { type T } from` stay. */
  keepsInline: boolean;
  /**
   * True for `emitDecoratorMetadata`. A build then writes the types of a class
   * with decorators into the code, also those from `import type`.
   */
  writesMetadata: boolean;
}

/** Without tsconfig.json. */
const DEFAULTS: TypeSettings = { keepsInline: false, writesMetadata: false };
/** When nobody can read it, every file that could run counts. */
const UNKNOWN: TypeSettings = { keepsInline: true, writesMetadata: true };

/**
 * TypeScript's codes for a settings file that it cannot find or read, and for a
 * circle of `extends`. Its codes below 2000 are syntax errors. An option that it
 * does not know is no reason to doubt the others.
 */
const UNREAD = new Set([5012, 5083, 6053, 18000]);

/**
 * Returns the settings for a file. As in Vite, they come from the nearest
 * tsconfig.json, and `top` is the last folder with one. Without `host` it reads
 * from the disk.
 */
export function createTypeSettings(
  top: string,
  host?: FileHost,
): (file: string) => TypeSettings {
  const known = new Map<string, TypeSettings>();
  const isFile = host?.isFile ?? existsSync;

  return (file) => find(dirname(file));

  function find(folder: string): TypeSettings {
    let settings = known.get(folder);
    if (!settings) {
      const config = join(folder, "tsconfig.json");
      const parent = dirname(folder);
      settings = isFile(config)
        ? read(config, folder, new Set())
        : folder === top || folder === parent
          ? DEFAULTS
          : find(parent);
      known.set(folder, settings);
    }
    return settings;
  }

  /** Reads one file, and the projects that it references. */
  function read(
    config: string,
    folder: string,
    seen: Set<string>,
  ): TypeSettings {
    if (seen.has(config)) return DEFAULTS;
    seen.add(config);
    if (!isFile(config)) return UNKNOWN;
    const ts = loadTs();
    const sys = {
      ...ts.sys,
      ...(host && {
        fileExists: host.isFile,
        directoryExists: host.isFolder,
        readFile: host.readText,
        realpath: host.realPath,
      }),
      // Only compilerOptions matter here, so skip the search for source files.
      readDirectory: () => [],
    };
    const { config: json, error } = readConfigFile(ts, config, sys.readFile);
    const { options, errors, projectReferences } =
      ts.parseJsonConfigFileContent(
        json ?? {},
        sys,
        dirname(config),
        undefined,
        config,
      );
    if (error || errors.some(({ code }) => code < 2000 || UNREAD.has(code)))
      return UNKNOWN;
    const all = [
      {
        keepsInline:
          options.verbatimModuleSyntax === true ||
          // Older than `verbatimModuleSyntax`. 0 is "remove".
          !!options["importsNotUsedAsValues"],
        writesMetadata: options.emitDecoratorMetadata === true,
      },
      // The setting can be in any project for this folder, such as
      // tsconfig.app.json. A project of another folder has other files.
      ...(projectReferences ?? [])
        .map((entry) => resolve(ts.resolveProjectReferencePath(entry)))
        .filter(
          (path) =>
            isInside(folder, dirname(path)) || isInside(dirname(path), folder),
        )
        .map((path) => read(path, folder, seen)),
    ];
    return {
      keepsInline: all.some((entry) => entry.keepsInline),
      writesMetadata: all.some((entry) => entry.writesMetadata),
    };
  }
}
