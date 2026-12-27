/** Joins what an item's files name with the parts of the theme. */
import { COLOR_SCHEMES } from "../core/config";
import { STYLE_FILE, withoutQuery } from "../core/imports";
import { STATUS_TAGS } from "../core/status-tags";
import { canJoin, type CodeNames, listPieces } from "./code-names";
import type { FoundNames, PackageScanner } from "./package-names";
import type { OpenFiles, OtherFiles } from "./source-files";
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

/**
 * TanStack Router puts this class on a link to the open page, and
 * `package-names.ts` does not read the router. So a word such as `activeOptions`
 * is enough for it.
 */
const SET_BY_UNREAD_PACKAGES: readonly string[] = ["active"];
/** With these, code can render any tag. The words of a package are lower case. */
const SETS_HTML = ["dangerouslySetInnerHTML", "innerHTML"].flatMap((name) => [
  name,
  name.toLowerCase(),
]);
/** Storybook loads these in Node and in its own page, and not with a story. */
const NO_PREVIEW_FILE = /[\\/]\.storybook[\\/](main|manager)\.[^\\/]+$/;

const NOTHING_IN_CODE: CodeNames = { whole: new Set(), pieces: new Set() };
const NO_THEME: TracedTheme = { hashes: new Map(), files: [] };

export interface ItemTrace {
  theme: TracedTheme;
  /** As in `ThemeTracer.traceEarlier`. The same object when nothing differs. */
  earlier: TracedTheme;
}

/** `export { names } from "text"` in the index file `from`. */
export interface PassedImport {
  text: string;
  from: string;
  /** Left out for all of them. */
  names?: readonly string[];
}

export interface ItemTheme {
  /** The parts that these files of an item depend on. */
  trace: (files: Iterable<string>) => ItemTrace;
  all: () => ItemTrace;
}

export function createItemTheme({
  theme,
  files,
  components,
  pages,
  setup,
  passedTo,
  scanner,
}: {
  theme: ThemeSheets;
  files: OpenFiles;
  /**
   * The files of every component. A page of documentation can name each class of
   * the theme, so its files are not here.
   */
  components: ReadonlySet<string>;
  /**
   * The app's other source files, such as its pages. A class that one of them
   * names counts only for a component that can name it too. So a file that only
   * lists classes must not be here, or an edit of a class that a component puts
   * together would go unseen. That leaves out documentation and what only it
   * imports, tests, and generated files.
   */
  pages: Pick<OtherFiles, "isNamedIn"> & { files: ReadonlySet<string> };
  /** The files of `.storybook`, which wrap every story. */
  setup: ReadonlySet<string>;
  /**
   * What index files pass on to a file from packages, and from files that no
   * approval covers. An index file itself is no file of the item.
   */
  passedTo: (file: string) => readonly PassedImport[];
  scanner: PackageScanner;
}): ItemTheme {
  if (theme.sheets.length === 0) {
    const nothing = { theme: NO_THEME, earlier: NO_THEME };
    return { trace: () => nothing, all: () => nothing };
  }

  const loaded = theme.packages.map(scanner.read);
  const tracer = createThemeTracer({
    sheets: theme.sheets,
    known: (name) => !ALWAYS_NAMED.includes(name) && isNamed(name),
    elsewhere: (name) =>
      !ALWAYS_NAMED.includes(name) &&
      !SET_BY_UNREAD_PACKAGES.includes(name) &&
      pages.isNamedIn(name, pages.files),
    knownAttribute: (name) =>
      [...components].some((file) =>
        files.load(file)?.inCode.whole.has(name),
      ) || pages.isNamedIn(name, pages.files),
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
  const wantedPieces = listPieces([...tracer.names, ...tracer.attributes]);
  /** What the file has of the names in the theme, whole and in pieces. */
  const namesOf = cached((file) => {
    const source = files.load(file);
    const { whole, pieces } = source?.inCode ?? NOTHING_IN_CODE;
    return {
      // `known` finds a class in a comment too, so it counts here as well.
      names: [...tracer.names].filter((name) => source?.names.has(name)),
      attributes: [...tracer.attributes].filter((name) => whole.has(name)),
      pieces: [...pieces].filter((piece) => wantedPieces.has(piece)),
      hasDataset: pieces.has("dataset"),
    };
  });
  const packagesOf = cached((file) =>
    (files.load(file)?.imports ?? []).flatMap(
      ({ text, names, isSearched }): FoundNames[] =>
        !isSearched && files.resolve(text, file).kind === "package"
          ? [
              scanner.read({
                path: withoutQuery(text),
                from: file,
                isStyle: STYLE_FILE.test(file),
                ...(names && { names }),
              }),
            ]
          : [],
    ),
  );

  const passedPackagesOf = cached((file) =>
    passedTo(file).flatMap(({ text, from, names }): FoundNames[] =>
      files.resolve(text, from).kind === "package"
        ? [
            scanner.read({
              path: withoutQuery(text),
              from,
              isStyle: false,
              ...(names && { names }),
            }),
          ]
        : [],
    ),
  );
  /** Where the imports of a file lead, also through index files. */
  const targetsOf = cached((file) => [
    ...(files.load(file)?.imports ?? []).map(({ text }) =>
      files.resolve(text, file),
    ),
    ...passedTo(file).map(({ text, from }) => files.resolve(text, from)),
  ]);
  const ignoredBy = cached((file) =>
    targetsOf(file).flatMap((target) =>
      target.kind === "ignored" ? [target.file] : [],
    ),
  );
  /** True when code of the item can name something that nobody here has read. */
  const isUnread = cached((file) => {
    if (NO_PREVIEW_FILE.test(file) || STYLE_FILE.test(file)) return false;
    return (
      files.load(file)?.hasOpenImports ||
      targetsOf(file).some(
        (target) => target.kind === "none" && target.isUnread,
      ) ||
      // Such a file is read only when it is all there is to read.
      ignoredBy(file).some((ignored) => {
        const source = files.load(ignored);
        return !source || source.hasOpenImports || source.imports.length > 0;
      })
    );
  });

  return {
    trace(own) {
      const words = new Set(ALWAYS_NAMED);
      const whole = new Set(ALWAYS_NAMED);
      const attributes = new Set<string>();
      const pieces = new Set<string>();
      let hasDataset = false;
      const packages = new Set<FoundNames>();
      const passedPackages = new Set<FoundNames>();
      for (const file of [...own, ...setup]) {
        for (const word of wordsIn(file)) words.add(word);
        const found = namesOf(file);
        for (const name of found.names) whole.add(name);
        for (const name of found.attributes) attributes.add(name);
        for (const piece of found.pieces) pieces.add(piece);
        hasDataset ||= found.hasDataset;
        for (const entry of packagesOf(file)) packages.add(entry);
        for (const entry of passedPackagesOf(file)) passedPackages.add(entry);
      }
      const ignored = new Set([...own, ...setup].flatMap(ignoredBy));
      const wholeInIgnored = new Set<string>();
      const allPieces = new Set(pieces);
      for (const file of ignored) {
        const found = namesOf(file);
        for (const name of found.names) wholeInIgnored.add(name);
        for (const name of found.attributes) attributes.add(name);
        for (const piece of found.pieces) allPieces.add(piece);
        hasDataset ||= found.hasDataset;
      }
      const texts = [
        ...[...own, ...setup, ...ignored].map(
          (file) => files.load(file)?.names ?? new Set<string>(),
        ),
        ...[...packages, ...passedPackages].flatMap(
          (entry) => entry.words ?? [],
        ),
      ];
      const names = {
        words,
        packages: [...packages],
        passedPackages: [...passedPackages],
        canName: (name: string) =>
          whole.has(name) ||
          canJoin(name, pieces) ||
          (SET_BY_UNREAD_PACKAGES.includes(name) && words.has(name)),
        canNameWithIgnored: (name: string) =>
          wholeInIgnored.has(name) || canJoin(name, allPieces),
        canSet: (name: string) =>
          attributes.has(name) ||
          canJoin(name, allPieces) ||
          // `dataset.kind` sets `data-kind`.
          (hasDataset && canJoin(name.slice("data-".length), allPieces)),
        canRender: cached((tag) => {
          const wanted = [
            ...[tag, ...SETS_HTML],
            // `h${level}`
            ...(/^h\d$/.test(tag) ? ["h"] : []),
          ];
          return texts.some((text) => wanted.some((name) => text.has(name)));
        }),
      };
      const earlier = tracer.traceEarlier(names);
      return {
        theme: [...own, ...setup].some(isUnread)
          ? earlier
          : tracer.trace(names),
        earlier,
      };
    },
    all() {
      const all = tracer.all();
      return { theme: all, earlier: all };
    },
  };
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
