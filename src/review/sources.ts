/** The app's files behind each item: what it uses, and a hash of each file. */
import { basename, dirname, join } from "node:path";
import type { DesignKitConfig } from "../core/config";
import { withoutQuery } from "../core/imports";
import { sha256 } from "../core/transaction";
import { createItemTheme, type PassedImport } from "./item-theme";
import type { ReviewItem } from "./items";
import { createPackageScanner } from "./package-names";
import { createPackageFinder } from "./packages";
import type { MissingFile } from "./repository";
import {
  createSourceFiles,
  type SourceFiles,
  STORY_SUFFIX,
} from "./source-files";
import { createThemeSheetReader } from "./theme-sheets";
import type { TracedTheme } from "./theme-trace";

export interface ItemSources {
  /** As in `ApprovalFile.files`. */
  files: Record<string, string>;
  /**
   * The same by the rules of 0.5.0-rc.2, so that an approval from then still
   * counts. It covers at least what `files` does. Left out when both are equal.
   */
  earlier?: Record<string, string>;
  /** Ids of the nearest other items whose files this one imports. */
  uses: string[];
  /**
   * Files of other packages in the repository that are not there. Until someone
   * builds them, `files` is not complete, and nobody can approve the item. Left
   * out when nothing is missing.
   */
  missing?: MissingFile[];
}

export type SourceItem = Pick<ReviewItem, "id" | "kind" | "file">;

export interface SourceReader {
  /** By item id. Unchanged files come from a cache. */
  read: (items: readonly SourceItem[]) => Promise<Record<string, ItemSources>>;
}

/** The items that a page of the site shows. */
export interface PageSources {
  /** The item whose component the page is. */
  item: string | null;
  /** Every other item that it imports, also through one of them. */
  uses: string[];
}

export interface PageSourceReader {
  /** Each page is its file and the layouts around it, relative to the app. */
  readPages: (
    items: readonly SourceItem[],
    pages: readonly (readonly string[])[],
  ) => Promise<PageSources[]>;
}

/** What the imports of one file lead to. */
interface Reached {
  files: string[];
  /**
   * How each name goes through an index file: the name there, the name in the
   * next file, and that file. A package.json that chooses files has a line for
   * each import that it decides.
   */
  links: [through: string, line: string][];
  missing: MissingFile[];
  /** What an index file passes on from a place that no approval covers. */
  passed: PassedImport[];
  /** True when the file reads the text of a theme file, as with `?raw`. */
  showsTheme: boolean;
}

/**
 * Follows imports from each item's story through the app, and into other
 * packages of the same Git repository. It stops at packages in node_modules, at
 * files of the app that Git ignores, and at `.storybook`, whose preview file
 * belongs to no component. The preview loads the theme for every item, so each
 * one also gets the parts of the theme that it depends on.
 */
export function createSourceReader({
  appDir,
  config,
}: {
  appDir: string;
  config: DesignKitConfig;
}): SourceReader & PageSourceReader {
  const finder = createPackageFinder();
  const scanner = createPackageScanner(finder);
  const sourceFiles = createSourceFiles({ appDir, config }, finder);
  const { paths, keyOf, pathInHash } = sourceFiles;
  const themeSheets = createThemeSheetReader(sourceFiles);
  let scanned = finder.version();
  let last: {
    state: string;
    result: Record<string, ItemSources>;
  } | null = null;

  return {
    async read(items) {
      const entries = items.map(({ file }) => join(paths.appDir, file));
      const opened = await sourceFiles.open(entries, { withPages: true });
      const state = [
        ...items.map(({ id, kind, file }) => `${id} ${kind} ${file}`),
        opened.state,
      ].join("\n");
      if (last?.state === state) return last.result;
      if (scanned !== finder.version()) {
        scanner.clear();
        scanned = finder.version();
      }
      const result = describeItems(items, entries, opened);
      last = { state, result };
      return result;
    },
    async readPages(items, pages) {
      const inApp = (file: string) => join(paths.appDir, file);
      const entries = items.map(({ file }) => inApp(file));
      const files = pages.map((page) => page.map(inApp));
      const opened = await sourceFiles.open([...entries, ...files.flat()]);
      let found: PageSources[] = [];
      describeItems(items, entries, opened, (reach, owners) => {
        found = files.map((page) => {
          const [item = null] = owners(page[0] ?? "") ?? [];
          const ids = [...reach(page)].flatMap((file) => [
            ...(owners(file) ?? []),
          ]);
          const uses = new Set(ids.filter((id) => id !== item));
          return { item, uses: [...uses].sort() };
        });
      });
      return found;
    },
  };

  function describeItems(
    items: readonly SourceItem[],
    entries: readonly string[],
    { files, storybook, pages }: Awaited<ReturnType<SourceFiles["open"]>>,
    /** Asks only about pages, so no item is described. */
    forPages?: (
      reach: (starts: Iterable<string>) => Set<string>,
      owners: (file: string) => Set<string> | undefined,
    ) => void,
  ): Record<string, ItemSources> {
    const { load } = files;
    const theme = themeSheets.read(paths.theme, files);
    const themeFiles = new Set(theme.sheets.map(({ file }) => file));
    const targets = new Map<string, Reached>();
    const owners = findOwners();

    /** The file behind an import, or null for anything else. */
    function resolve(specifier: string, from: string): string | null {
      const target = files.resolve(specifier, from);
      return target.kind === "file" ? target.file : null;
    }

    function findOwners() {
      const byFile = new Map<string, Set<string>>();
      const byStem = new Map<string, Set<string>>();
      const add = (map: typeof byFile, key: string, id: string) =>
        map.set(key, (map.get(key) ?? new Set()).add(id));
      const claims: { id: string; story: string }[] = [];
      items.forEach(({ id, kind }, index) => {
        const story = entries[index]!;
        add(byFile, story, id);
        if (kind === "docs") return;
        add(byStem, story.replace(STORY_SUFFIX, ""), id);
        claims.push({ id, story });
      });

      /** `card.css` belongs to the story `card.stories.tsx` beside it. */
      const neighbors = (file: string): Set<string> | undefined => {
        const parts = basename(file).split(".");
        for (let count = parts.length - 1; count > 0; count -= 1) {
          const stem = join(dirname(file), parts.slice(0, count).join("."));
          const ids = byStem.get(stem);
          if (ids) return ids;
        }
        return undefined;
      };
      const ownersOf = (file: string) => byFile.get(file) ?? neighbors(file);
      // A story may be in another folder than its component. The story beside
      // the component wins over it.
      const claimed = claims.flatMap(({ id, story }) => {
        const component = load(story)?.component;
        const target = component && resolve(component.specifier, story);
        if (!target) return [];
        const names = component.name === null ? undefined : [component.name];
        return behind(target, names, ownersOf)
          .files.filter((file) => !ownersOf(file))
          .map((file) => ({ id, file }));
      });
      for (const { id, file } of claimed) add(byFile, file, id);
      return ownersOf;
    }

    /**
     * The files that hold `names` of a module. An index file leads to the
     * files that it exports from, so an import of one component from it does
     * not reach the others.
     */
    function behind(
      start: string,
      names: readonly string[] | undefined,
      ownersOf: (file: string) => Set<string> | undefined,
    ): Pick<Reached, "files" | "links" | "missing" | "passed"> {
      const found = new Set<string>();
      const links: Reached["links"] = [];
      const missing: MissingFile[] = [];
      const passed: PassedImport[] = [];
      const seen = new Set<string>();
      const visit = (file: string, wanted?: readonly string[]) => {
        const { isIndex = false, reExports = [] } = load(file)?.exports ?? {};
        if (!isIndex || ownersOf(file)) {
          found.add(file);
          return;
        }
        for (const name of wanted ?? [null]) {
          const key = `${file}\n${name ?? ""}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const holders = name === null ? reExports : holdersOf(name);
          // A name that is gone needs a line too.
          if (holders.length === 0) links.push([file, `${name}`]);
          for (const { specifier, name: exported, source } of holders) {
            const target = files.resolve(specifier, file);
            // `export *` passes the name on.
            const next = exported === null ? name : source;
            const query = specifier.slice(withoutQuery(specifier).length);
            links.push([
              file,
              `${name ?? exported} ${next} ${target.kind === "file" ? pathInHash(target.file) + query : specifier}`,
            ]);
            if (target.kind === "missing") missing.push(target.missing);
            const sources = next === null ? undefined : [next];
            if (target.kind === "file") visit(target.file, sources);
            else
              passed.push({
                text: specifier,
                from: file,
                ...(sources && { names: sources }),
              });
          }
        }

        function holdersOf(name: string) {
          const named = reExports.find((entry) => entry.name === name);
          if (named) return [named];
          const stars = reExports.filter((entry) => entry.name === null);
          const holders = stars.filter(({ specifier }) => {
            const target = resolve(specifier, file);
            return target !== null && hasExport(target, name);
          });
          return holders.length > 0 ? holders : stars;
        }
      };
      visit(start, names);
      return { files: [...found], links, missing, passed };
    }

    function hasExport(
      file: string,
      name: string,
      seen = new Set<string>(),
    ): boolean {
      if (seen.has(file)) return false;
      seen.add(file);
      const source = load(file);
      if (!source) return false;
      if (source.exports.names.has(name)) return true;
      return source.exports.reExports.some((entry) => {
        if (entry.name !== null) return false;
        const target = resolve(entry.specifier, file);
        return target !== null && hasExport(target, name, seen);
      });
    }

    function importsOf(file: string): Reached {
      let found = targets.get(file);
      if (found) return found;
      found = {
        files: [],
        links: [],
        missing: [],
        passed: [],
        showsTheme: false,
      };
      const reached = new Set<string>();
      const imports = load(file)?.imports ?? [];
      for (const [place, { text, names, isSearched }] of imports.entries()) {
        if (isSearched) continue;
        const target = files.resolve(text, file);
        if (target.kind === "missing") found.missing.push(target.missing);
        if (target.kind !== "file") continue;
        // A promotion can change the text of the import, but not its place.
        if (target.manifest)
          found.links.push([
            target.manifest,
            `${pathInHash(file)} ${place} ${pathInHash(target.file)}`,
          ]);
        // The tracer covers the files of the theme.
        if (themeFiles.has(target.file)) {
          found.showsTheme ||= withoutQuery(text) !== text;
          continue;
        }
        const next = behind(target.file, names, owners);
        for (const entry of next.files) reached.add(entry);
        found.links.push(...next.links);
        found.missing.push(...next.missing);
        found.passed.push(...next.passed);
      }
      found.files = [...reached];
      targets.set(file, found);
      return found;
    }

    /** Every file that the start files lead to. */
    function reach(starts: Iterable<string>): Set<string> {
      const reached = new Set(starts);
      // A set also visits what the loop adds.
      for (const file of reached)
        for (const target of importsOf(file).files) reached.add(target);
      return reached;
    }

    if (forPages) {
      forPages(reach, owners);
      return {};
    }
    const reached = entries.map((entry) => reach([entry]));
    const setup = reach(storybook);
    const components = new Set<string>();
    const documentation = new Set(reach(pages.docs));
    for (const [index, own] of reached.entries()) {
      const target = items[index]!.kind === "docs" ? documentation : components;
      for (const file of own) target.add(file);
    }
    const itemTheme = createItemTheme({
      theme,
      files,
      components,
      pages: {
        files: new Set(
          pages.scripts.filter(
            (file) => !components.has(file) && !documentation.has(file),
          ),
        ),
        isNamedIn: pages.isNamedIn,
        isOnPage: (name, isSure) =>
          pages.isOnPageIn(name, pages.scripts, isSure),
      },
      setup,
      passedTo: (file) => importsOf(file).passed,
      scanner,
    });
    const always = [
      ...theme.missing,
      ...[...setup].flatMap((file) => importsOf(file).missing),
    ];

    return Object.fromEntries(
      items.map(({ id, kind }, index): [string, ItemSources] => {
        const entry = entries[index]!;
        const own = reached[index]!;
        const showsTheme =
          kind === "docs" ||
          [...own].some((file) => importsOf(file).showsTheme);
        const { theme: traced, earlier } = showsTheme
          ? itemTheme.all()
          : itemTheme.trace(own);
        const withTheme = (files: readonly string[]) =>
          new Set([...own, ...reach(files)]);
        const all = withTheme(traced.files);

        const uses = new Set<string>();
        const mine = new Set([entry]);
        for (const file of mine) {
          for (const target of importsOf(file).files) {
            const ids = owners(target);
            if (!ids || ids.has(id)) mine.add(target);
            else for (const other of ids) uses.add(other);
          }
        }
        const missing = distinct([
          ...always,
          ...[...all].flatMap((file) => importsOf(file).missing),
        ]);
        return [
          id,
          {
            files: hashes(all, traced),
            ...(earlier !== traced && {
              earlier: hashes(withTheme(earlier.files), earlier),
            }),
            uses: [...uses].sort(),
            ...(missing.length > 0 && { missing }),
          },
        ];
      }),
    );

    function hashes(
      all: Iterable<string>,
      traced: TracedTheme,
    ): Record<string, string> {
      const found = new Map<string, string>();
      const lines = new Map<string, Set<string>>();
      for (const file of all) {
        const source = load(file);
        if (source) found.set(file, source.hash);
        for (const [through, line] of importsOf(file).links) {
          const known = lines.get(through);
          if (known) known.add(line);
          else lines.set(through, new Set([line]));
        }
      }
      for (const [through, used] of lines) {
        // An item can also import the package.json itself.
        const own = found.get(through) ?? [];
        found.set(through, sha256([...used].sort().concat(own).join("\n")));
      }
      for (const [file, hash] of traced.hashes) found.set(file, hash);
      return Object.fromEntries(
        [...found]
          .map(([file, hash]) => [keyOf(file), hash] as const)
          .sort(([a], [b]) => (a < b ? -1 : 1)),
      );
    }
  }
}

function distinct(files: readonly MissingFile[]): MissingFile[] {
  return [...new Map(files.map((entry) => [entry.file, entry])).values()].sort(
    (a, b) => (a.file < b.file ? -1 : 1),
  );
}
