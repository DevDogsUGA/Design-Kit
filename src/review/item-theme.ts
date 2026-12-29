/** Joins what an item's files name with the parts of the theme. */
import { COLOR_SCHEMES } from "../core/config";
import { loaderOf, withoutQuery } from "../core/imports";
import { STATUS_TAGS } from "../core/status-tags";
import type { FoundNames, PackageScanner } from "./package-names";
import type { OpenFiles } from "./source-files";
import { wordsOf } from "./theme-names";
import type { ThemeSheets } from "./theme-sheets";
import { createThemeTracer, type TracedTheme } from "./theme-trace";

/** Words that count although no file of the item has them. */
const ALWAYS_NAMED: readonly string[] = [
  // The studio and Storybook set the class of a color scheme.
  ...COLOR_SCHEMES,
  // A promotion changes the status of a story, and must change no hash.
  ...STATUS_TAGS,
  "tags",
];

const NO_THEME: TracedTheme = { hashes: new Map(), files: [] };

export interface ItemTheme {
  /** The parts that these files of an item depend on. */
  trace: (files: Iterable<string>) => TracedTheme;
  all: () => TracedTheme;
}

export function createItemTheme({
  theme,
  built,
  files,
  components,
  setup,
  scanner,
}: {
  theme: ThemeSheets;
  /** The source of the built files that the theme loads. */
  built: ReadonlySet<string>;
  files: OpenFiles;
  /**
   * The files of every component. A page of documentation can name each class of
   * the theme, so its files are not here.
   */
  components: ReadonlySet<string>;
  /** The files of `.storybook`, which wrap every story. */
  setup: ReadonlySet<string>;
  scanner: PackageScanner;
}): ItemTheme {
  if (theme.sheets.length === 0)
    return { trace: () => NO_THEME, all: () => NO_THEME };

  const packagesOf = cached((file) =>
    (files.load(file)?.imports ?? []).flatMap((entry): FoundNames[] =>
      (entry.isSearched
        ? []
        : files.resolveAll(entry.text, file, false, entry)
      ).flatMap((target) =>
        target.kind === "package"
          ? [
              scanner.read({
                // The package behind an alias, as the settings name it.
                path: target.chosen?.path ?? withoutQuery(entry.text),
                from: target.chosen?.by ?? file,
                loader: entry.loader ?? loaderOf(file),
                ...(entry.names && { names: entry.names }),
              }),
            ]
          : [],
      ),
    ),
  );
  const loaded = [
    ...theme.packages.map(scanner.read),
    ...(built.size > 0 ? [namesOf(built, files)] : []),
    ...[...built].flatMap(packagesOf),
  ];
  const tracer = createThemeTracer({
    sheets: theme.sheets,
    known: (name) => !ALWAYS_NAMED.includes(name) && isNamed(name),
    global: {
      tokens: [
        ...loaded.flatMap(({ tokens }) => [...tokens]),
        ...(theme.isPackageSearched ? ["--*"] : []),
      ],
      calls: loaded.flatMap(({ calls }) => calls),
      names: new Set(loaded.flatMap(({ names }) => [...names])),
    },
  });

  function isNamed(name: string): boolean {
    for (const file of components) {
      const names = files.load(file)?.names ?? new Set<string>();
      const isHere = name.endsWith("-")
        ? [...names].some((entry) => entry.startsWith(name))
        : names.has(name);
      if (isHere) return true;
    }
    return false;
  }

  const wordsOfName = cached((name) =>
    wordsOf(name).filter((word) => tracer.vocabulary.has(word)),
  );
  const wordsIn = cached((file) => [
    ...new Set([...(files.load(file)?.names ?? [])].flatMap(wordsOfName)),
  ]);

  return {
    trace(own) {
      const words = new Set(ALWAYS_NAMED);
      const packages = new Set<FoundNames>();
      for (const file of [...own, ...setup]) {
        for (const word of wordsIn(file)) words.add(word);
        for (const entry of packagesOf(file)) packages.add(entry);
      }
      return tracer.trace({ words, packages: [...packages] });
    },
    all: tracer.all,
  };
}

/**
 * What a built style sheet can take from the theme. Nobody can read that sheet,
 * so each full name of a token in the source of its package counts.
 */
function namesOf(paths: ReadonlySet<string>, files: OpenFiles): FoundNames {
  const names = new Set(
    [...paths].flatMap((file) => [...(files.load(file)?.names ?? [])]),
  );
  const tokens = [...names].filter((name) => name.startsWith("--"));
  return { tokens: new Set(tokens), classes: new Set(), calls: [], names };
}

function cached<T>(read: (key: string) => T): (key: string) => T {
  const known = new Map<string, T>();
  return (key) => {
    let found = known.get(key);
    if (found === undefined) {
      found = read(key);
      known.set(key, found);
    }
    return found;
  };
}
